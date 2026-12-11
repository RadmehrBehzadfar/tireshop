# Deployment

Two deployments from the same code:

- **The demo**: a fully working copy of the shop on seeded fake data, for showing the client.
  It runs on a real database, so every visitor sees the same shop. It sends no real email:
  everything lands at `/demo/inbox`.
- **The real shop**: the same app with the shop's real settings, its own database and its
  own domain. It refuses to start until every required setting is in place
  (`src/lib/platform/boot.ts`), and the owner sees anything outstanding on `/admin/integrations`.

Commands below are for Windows PowerShell, run from the project folder.

---

## Part 1 — The demo

### What you need
- The GitHub repository (already connected to Vercel).
- A Vercel account on the **Pro** plan. Two reasons: Vercel's free Hobby plan is for
  non-commercial use only, and it rejects any project with background jobs that run more
  often than once a day. This one has two jobs that run every minute (sending queued email,
  retrying Kaissa orders). A free trial of Pro works for showing the demo.
- A free Supabase account.

### Step 1 — Create the demo database (Supabase, about 5 minutes)
1. supabase.com → **New project**. Name: `tireshop-demo`. Region: **Canada (Central)**.
   Choose a database password with letters and digits only (other characters must be
   percent-encoded in the connection strings). Keep it.
2. When it is ready, press **Connect** at the top of the project page.
3. Copy the **Transaction pooler** connection string (port **6543**). Replace
   `[YOUR-PASSWORD]` with your password. This is `DATABASE_URL`.
4. Copy the **Session pooler** connection string (port **5432**), and replace the password
   the same way. This is `DATABASE_URL_DIRECT`. Do not use the "Direct connection" string:
   it is IPv6-only, and Vercel's build machines cannot reach it.
5. Project Settings → **Data API** → turn it **off**. The app talks to the database directly
   and never through Supabase's public API.

### Step 2 — Configure the Vercel project
Vercel → the project → **Settings**:

1. **Build and Deployment** → Build Command: nothing to do. `vercel.json` sets it to
   `npm run build`, which wins over the dashboard, so the old override
   `npm run db:reset && npm run build` no longer runs (it would fail on purpose: db:reset
   refuses to run on hosted infrastructure). Clear the override anyway, to avoid confusion.
2. **Environment Variables**, for the **Production** environment:

| Name | Value |
|---|---|
| `DEMO_MODE` | `shared` |
| `DATABASE_URL` | the Transaction pooler string (port 6543) |
| `DATABASE_URL_DIRECT` | the Session pooler string (port 5432) |
| `DEMO_ADMIN_PASSWORD` | a password of your choice, at least 8 characters (not `demo1234`). The demo's owner and staff sign in with it. |
| `SITE_ORIGIN` | the demo's address, e.g. `https://tireshop-demo.vercel.app` (no trailing slash) |
| `APP_ENCRYPTION_KEY` | a random key (see below) |
| `CRON_SECRET` | another random key (see below) |

Make each random key with:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Nothing else is needed for the demo. In a demo, Kaissa is switched off whatever its
settings say, and no real email is sent.

### Step 3 — Deploy
Push the code to the branch Vercel deploys (master), or press **Redeploy** in Vercel.
The build log shows:

```
build: migrating (DATABASE_URL_DIRECT)
build: DEMO_MODE=shared, seeding the demo database if it is empty
demo seed: done in … ms
```

The first deploy fills the database with the demo shop. Later deploys leave it alone, so
orders people place in the demo survive redeploys.

### Step 4 — Use it
| | Sign in | Password |
|---|---|---|
| Customer | `amara.osei@example.ca` | `demo1234` |
| Owner | `owner@bandbtire.ca` | your `DEMO_ADMIN_PASSWORD` |
| Staff | `staff@bandbtire.ca` | your `DEMO_ADMIN_PASSWORD` |

- The demo waives two-step sign-in for these seeded accounts and says so in the back office.
- **Mail**: `/demo/inbox` shows every email the demo sends: sign-up links, password resets,
  order confirmations and staff invites. Anyone can read any address there, so use made-up
  addresses such as `you@example.com`.
- Search engines are never allowed to index a demo.

### Starting the demo over
After a round of test orders, wipe and re-seed it from your own computer:

```powershell
$env:DEMO_MODE = "shared"
$env:DATABASE_URL = "<the Transaction pooler string>"
$env:DATABASE_URL_DIRECT = "<the Session pooler string>"
$env:DEMO_ADMIN_PASSWORD = "<the same password as on Vercel>"
npm run db:demo-reset -- --confirm=wipe-the-demo
```

It refuses to run without the confirmation flag, on Vercel, or against any database the
demo seed did not create.

### Safety built in
- A deployment with `DEMO_MODE=shared` refuses to start unless its database was created by
  the demo seed, which stamps it. A demo setting copied onto the real shop by mistake
  therefore stops the site instead of exposing customers' email at `/demo/inbox`.
- **Never set `DEMO_MODE` on the real shop.**

---

## Part 2 — The real shop

### Stage A — What the owner must decide or provide
Nothing below can be guessed. Each item is a setting or a document, not a code change.

1. **The domain, and a name check.** The site, logo and demo now say **BandB**. Register
   the domain (the demo's placeholder address, `bandbtire.ca`, was unregistered on
   2026-12-10), and have the name checked before signage is printed: several tire
   businesses trade as "B & B Tire" in North America (Ontario business-name search and
   the CIPO trademark database).
2. **The shop's particulars**, shown on every page, receipt and email:
   legal name, operating name, street, city, postal code, a real phone number, the
   customer-facing email address (on the new domain), and the GST/HST registration number.
3. **A privacy officer**: a named person (name and title) and the address privacy
   requests go to. Canadian privacy law (PIPEDA) requires one.
4. **The legal documents**, reviewed by a lawyer: `content/legal/terms.md`,
   `content/legal/storage-terms.md` and `content/legal/privacy.md`. They are drafts with
   `[[LAWYER:]]` and `[[OWNER:]]` boxes to fill. Each must end with `status: final`, an
   `effective:` date and a new `version:`. The site will not start while any is a draft.
   Every order records which version of the terms the customer accepted.
5. **How the shop sells**: through **Kaissa** (needs the storefront key from Kaissa:
   `KAISSA_STOREFRONT_URL` and `KAISSA_STOREFRONT_KEY`), or **standalone** (the website
   keeps its own stock and prices, edited in the back office).
6. **Payment**: launch with **pay in store** (reserve online, pay at the counter). This is
   built. Card payment online needs a processor account (Stripe or similar) and is a
   separate piece of work.
7. **An email provider** for real mail: Postmark (simplest) or Amazon SES in ca-central-1
   (keeps data in Canada). Send from the new domain, with the provider's SPF, DKIM and
   DMARC records added in DNS.
8. **The shop's alert address** (`SHOP_NOTIFY_EMAIL`), on a domain the shop owns: order
   problems, appointment requests and integration alerts go here.
9. Optional: an error tracker (Sentry), an uptime monitor, and whether the chat assistant
   should ever use Google Gemini (off by default; see `src/lib/chat/README.md`).

### Stage B — Accounts (owned by the business, not by the developer)
- **Vercel Pro**, ideally a team owned by the business.
- **Supabase**, a **separate** project for the real shop (never the demo's), region
  Canada (Central). Use the Pro plan for daily backups; consider point-in-time recovery.
- Turn on two-factor sign-in for the Vercel, Supabase and GitHub accounts.

### Stage C — The production database
Same as Part 1, Step 1, in the new Supabase project: copy both connection strings, and turn
the Data API off.

### Stage D — The Vercel project for the real shop
Create a new Vercel project from the same repository (or a copy of it under the business's
GitHub account). Build Command: default. Environment variables (Production):

**Site and database**
| Name | Value |
|---|---|
| `SITE_ORIGIN` | `https://www.<new-domain>` |
| `DATABASE_URL` | Transaction pooler string (6543) |
| `DATABASE_URL_DIRECT` | Session pooler string (5432) |
| `SALES_MODE` | `kaissa` or `standalone` |
| `PAYMENT_MODE` | `pay_in_store` |
| `ORDER_REFERENCE_PREFIX` | two letters from the new name, e.g. `NW` (order numbers look like `NW-7K2M9Q`) |

**Kaissa** (only with `SALES_MODE=kaissa`): `KAISSA_STOREFRONT_URL`, `KAISSA_STOREFRONT_KEY`.

**The shop's particulars**: `NEXT_PUBLIC_SHOP_LEGAL_NAME`, `NEXT_PUBLIC_SHOP_OPERATING_NAME`,
`NEXT_PUBLIC_SHOP_STREET`, `NEXT_PUBLIC_SHOP_CITY`, `NEXT_PUBLIC_SHOP_POSTAL_CODE`,
`NEXT_PUBLIC_SHOP_PHONE`, `NEXT_PUBLIC_SHOP_EMAIL`, `NEXT_PUBLIC_SHOP_HST_NUMBER`,
`NEXT_PUBLIC_SHOP_PRIVACY_OFFICER`, `NEXT_PUBLIC_SHOP_PRIVACY_EMAIL`. These are built into
the pages, so changing one needs a redeploy.

**Email**: `EMAIL_PROVIDER` (`postmark` or `ses`), `EMAIL_FROM`
(e.g. `Shop Name <orders@mail.<new-domain>>`), `EMAIL_REPLY_TO`, and either
`POSTMARK_SERVER_TOKEN` or `SES_REGION` + `SES_ACCESS_KEY_ID` + `SES_SECRET_ACCESS_KEY`.
Plus `SHOP_NOTIFY_EMAIL`.

**Secrets** (make each with the `node -e` command in Part 1):
`APP_ENCRYPTION_KEY`, `CRON_SECRET`, `HEALTH_TOKEN`. Keep an offline copy of
`APP_ENCRYPTION_KEY`: changing it later forces staff to re-enrol their authenticators and
breaks unsubscribe links already sent.

**Optional**: `SENTRY_DSN`; `CSP_REPORT_ONLY=1` for the first week (then remove it).

Never set `DEMO_MODE` or `DEMO_ADMIN_PASSWORD` here. Every setting is described in
`.env.example`.

### Stage E — First deploy and the owner's account
1. Deploy. The build migrates the database. Nothing is seeded: the real shop starts empty.
2. If the site shows an error, the deployment log's first line lists every missing setting.
3. Create the owner's login from your computer:

```powershell
$env:DATABASE_URL = "<production Session pooler string>"
npm run db:create-owner -- --email owner@<new-domain> --name "Owner Name"
```

4. The owner signs in, sets up two-step sign-in with an authenticator app (Google
   Authenticator, 1Password, etc.) and stores the recovery codes somewhere safe.
5. Back office → **Integrations**: should show no problems. **Staff**: invite each staff
   member by email. Consider a second owner as a spare key.
6. In standalone mode, load the catalogue: prices and stock in **Catalogue**.
7. Place a real test order (pay in store), mark it paid, refund it, and check the
   confirmation email arrives.

### Stage F — The domain
Vercel → project → **Domains**: add the domain and follow its DNS instructions. Then set
`SITE_ORIGIN` to it and redeploy. When the site is live under its final name, set
`SITE_INDEXABLE=1` so search engines may index it.

### Stage G — Running it
- **Monitoring**: point an uptime monitor at `https://<domain>/api/health`. For the deep check,
  call `/api/health/deep` with the header `Authorization: Bearer <HEALTH_TOKEN>`; it reports
  the database, migrations, email backlog, scheduled jobs and configuration.
- **Scheduled jobs** run from `vercel.json`. **Today every job runs once a day**, because the
  demo is on Vercel's free Hobby plan, which refuses any job that runs more often. Before the
  real shop goes live on Pro, restore the cadence the shop needs: copy the three schedules
  in `PRO_CADENCE` (`src/lib/jobs/schedule.ts`) into `JOBS` there and into `vercel.json`,
  with their `lateAfterMs`, and update `schedule.test.mjs`. That is email delivery and
  Kaissa retries every minute, and Kaissa status every 10 minutes. Without it a web order
  Kaissa has not confirmed waits up to a day to be resent.
- **GitHub**: make the `ci / verify` check required on the main branch, and turn on
  "wait for checks" in Vercel, so a failing build is never deployed.
- **Backups**: Supabase daily backups (Pro), or point-in-time recovery.
