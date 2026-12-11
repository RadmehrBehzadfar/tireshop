# Personal data inventory

What personal information the website holds, where, why, and for how long. Derived from `src/db/schema.ts` and the code that writes each table (as of the Postgres port, September 2026). This is the engineering record behind the privacy policy (`content/legal/privacy.md`). When a column, table or processor is added, update this file in the same change.

**Retention column:** "job" means the scheduled retention job deletes or blanks the data at that age (the jobs unit owns the schedule; the periods are the owner's launch decisions). "Kept" means nothing deletes it; the period must be stated in the privacy policy by the lawyer.

**Export column:** whether `/account/data` (`src/lib/account/export.ts`) gives the customer a copy. **Closure column:** what closing an account (`src/lib/account/closure.ts`) does to it.

## Where it lives

The production database is Supabase Postgres, region `ca-central-1` (Canada). The site is hosted on Vercel. Every table has row-level security enabled with no policies, so it is unreachable through Supabase's public API; only the app's server connection reads it.

## Tables

| Table | Personal fields | Why | Retention | Export | Closure |
|---|---|---|---|---|---|
| `users` | email, name, phone, city, staff `notes`, `marketing_opt_in`, `last_login_at`, `email_verified_at`; password hash and salt; TOTP secret (encrypted) and recovery-code hashes for staff | The account; contacting the customer about their orders; signing in | Kept while the account exists | Yes, staff notes included (as "shop notes about you"); never the password hash, TOTP secret or recovery codes | Row kept (orders hang off it); every personal field replaced with a tombstone |
| `sessions` | `ip`, `user_agent`, token **hash** | Keeping a person signed in; showing them their devices | Until expiry (30 days customers, 12 h staff), sign-out or revoke | Yes (devices) | Deleted |
| `auth_tokens` | `target_email`, `requested_ip`, token **hash** | Password reset, email verification, staff invite, email change | Job: 7 days after used or expired | Yes (that links were requested) | Deleted |
| `addresses` | full address, phone | Saved for the customer's convenience | Until the customer deletes it | Yes | Deleted |
| `vehicles` | year, make, model, trim, size, **licence plate**, nickname | Fitment; the car the work is for | Until the customer deletes it | Yes | Deleted |
| `carts` | `user_id`, `vehicle_id`, cookie token, coupon codes typed | Keeping a cart between visits | Job: abandoned carts after 90 days | No | Marked abandoned |
| `orders` | name, email, phone, customer `notes`, staff note, terms version accepted, guest access token **hash** | The sale; tax records | Kept (business records; the lawyer and accountant state the period, generally six years) | Yes | Name, email, phone and customer notes erased; `personal_data_erased_at` stamped; lines, money and dates kept |
| `order_lines`, `order_discounts` | what was bought (no direct identifiers) | The sale | Kept | Yes (with the order) | Kept |
| `appointments` | `customer_note` (often the vehicle and the fault), `tech_note` | Booking and doing the work | Kept | Yes | Customer note erased |
| `storage_contracts` | bay, tire description, size, tread depths, `notes` | Holding the customer's property | Kept | Yes | Closure is refused while a set is stored |
| `promotion_redemptions`, `coupons.restricted_to_user_id` | user id | Enforcing per-customer promotion limits | Kept | Yes (promotions used) | Kept, by id |
| `payments`, `refunds` | no card data; amounts, references, refund reason text | Money records | Kept | With the order | Kept |
| `kaissa_orders.request_body` | name, email, phone as sent to Kaissa | Proof of exactly what was handed to the POS | Kept today (owned by the Kaissa unit's retention rules) | No | Not erased by closure (the shop is told to clean up Kaissa by hand) |
| `chat_conversations`, `chat_messages` | whatever visitors type (names, plates, phone numbers); card-like digit runs are replaced before saving | Answering questions; tracing a bad answer | Job: 90 days | Yes | Deleted |
| `email_outbox` | recipient address, subject, body (auth mail bodies are never stored) | Delivery queue and record of what was sent | Job: bodies blanked 90 days after sending; the row (that an email went) is kept | Yes (what, when, whether it went; not bodies) | Body and recipient erased; unsent mail cancelled |
| `consent_events` | email, IP, user agent, the wording shown, staff member who recorded it | CASL proof of consent and of every withdrawal | Kept (the lawyer states the period after withdrawal) | Yes | Kept, but the address is replaced by the account's tombstone and the IP and browser are cleared, so these rows can no longer be found by the real address. To keep an opt-out working after that, closure should call `recordErasureSuppression(formerEmail, tx)`, which adds one reminder-withdrawal row keyed on a keyed HMAC of the address (`erased:<hex>`, no account, no IP); `mayContact` checks it. Rotating `APP_ENCRYPTION_KEY` orphans those rows. Not called by closure yet: see the gaps below |
| `audit_log` | staff actor email and role; `before`/`after` snapshots of changed fields (which can include customer notes); IP | Who changed what (writes) and who viewed which customer, order or outbox record (`action = 'view'`, entity `view:<name>`, ids only) | Kept. View rows may be purged after at least 24 months (`purgeStaffAccessLog`) | n/a | Kept |
| `inventory_movements` | staff user id | Stock ledger | Kept | n/a | Kept |
| `rate_limits` | keys containing an IP address or account id | Throttling sign-in, registration and resets | Job: when the window expires | No | n/a |
| `job_runs`, `kaissa_sync_runs`, `kaissa_listings`, catalogue tables | none | Operations | n/a | n/a | n/a |

## Outside the database

| Place | What | Retention |
|---|---|---|
| `fh_session` cookie | random session token (the database holds only its hash) | 30 days sliding (12 h staff); ends at sign-out |
| `fh_cart` cookie | random cart token | 180 days |
| Server logs (Vercel) | request metadata. App log lines carry ids and references only, never personal fields (`src/lib/platform/log.ts`); request paths are not logged by the error hook because some carry tokens | Vercel's log retention |
| Error reporting (Sentry, if `SENTRY_DSN` is set) | error type and safe fields only (`safeError`) | Sentry's retention |
| Email provider (Postmark or Amazon SES) | recipient, subject, body of every email sent | The provider's retention; set it to the minimum available |
| Kaissa POS | each web order with name, email and phone | The shop's POS records |
| Google Gemini | nothing while `CHAT_PROVIDER` is not `gemini`. If enabled, chat messages are sent to Google | Google's terms for the paid tier |
| Unsubscribe links | the recipient's address, **encrypted** inside the link (AES-256-GCM, key derived from `APP_ENCRYPTION_KEY`), so it is not readable in request logs | For as long as the email exists |

## Processors to name in the privacy policy

Vercel (hosting), Supabase (database, `ca-central-1`), the email provider actually configured, Kaissa (POS), Sentry (if enabled), Google (only if Gemini is ever enabled; the boot check refuses Gemini until `CHAT_PRIVACY_NOTICE=1`). No card processor at launch: payment is taken at the counter.

## Gaps known at the time of writing

- The staff read log (`recordStaffAccess` in `src/lib/compliance/access-log.ts`) records only once the admin customer, order and outbox pages call it. At the time of writing none does, so no staff view is logged.
- Account closure (`src/lib/account/closure.ts`) does not yet call `recordErasureSuppression()`. Until it does, a closed account's address has no opt-out on record once it is erased, and `mayContact(address, 'service_reminders')` answers yes. Low impact today: the reminder job selects on `users.marketing_opt_in`, closure clears it, and closure is refused while tires are in storage.
- Unsubscribes made as a guest (no account linked) keep the plain address after the account at that address is closed, because closure re-keys by account id only.
- The storage-reminder email (`src/lib/jobs/storage-reminders.ts`) does not yet carry its unsubscribe link or `List-Unsubscribe` headers, and the outbox does not yet run `commercialEmailProblems()` before sending. Until it does, the only working opt-out route is the account checkbox, which clears `users.marketing_opt_in` (the job selects on it). A staff-recorded opt-out exists as a server action (`recordStaffOptOutAction`) but no admin page offers it yet.
- `kaissa_orders.request_body` keeps the name and email indefinitely and is not erased at closure.
- `audit_log.before/after` can carry customer note text that closure does not erase.
