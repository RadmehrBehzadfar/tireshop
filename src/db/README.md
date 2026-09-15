# Database — schema, domain and integration contract

SQLite via `better-sqlite3`, queried through `drizzle-orm`. The file lives at
`data/fahrenheit.db` (override with `DATABASE_PATH`). It is a build artefact:
delete it, re-run the reset, get the same demo back.

```bash
node scripts/db-reset.mjs            # drop, recreate, seed  ← the normal path
node scripts/db-reset.mjs --no-seed  # schema only
node scripts/seed.mjs                # re-seed an empty schema
npx drizzle-kit studio               # browse the data
```

Import from `@/db`, never from `./client` or `./schema` directly:

```ts
import { db, products, orders } from "@/db";
import { eq, desc } from "drizzle-orm";

const winter = await db.select().from(products).where(eq(products.category, "winter"));
```

`src/db/client.ts` is server-only — it throws if a client component imports it.
`better-sqlite3` is already in Next's default `serverExternalPackages` list, so
no `next.config.ts` change is needed.

---

## The mirror rule

`src/db/schema.ts` and the DDL inside `scripts/db-reset.mjs` describe the same
23 tables. The reset script has to run on plain Node with no TypeScript build
step, so the DDL is hand-written rather than generated.

**Change one, change the other in the same commit.** Both files carry a warning
banner pointing at each other. To prove they still agree:

```bash
npx drizzle-kit generate   # then diff the emitted SQL against the hand DDL
```

`drizzle-kit push` must never be run against `data/fahrenheit.db`;
`db-reset.mjs` owns the shape of that file.

---

## Conventions

| Thing | Rule |
|---|---|
| Money | `INTEGER` cents, CAD, column always named `*_cents`. No floats anywhere in the money path. Format with `formatCents` from `@/lib/money`. |
| Time | `INTEGER` unix **milliseconds**. Every table has `created_at` and `updated_at`. |
| Booleans | `INTEGER` 0/1, exposed as real booleans through drizzle's `{ mode: "boolean" }`. |
| Lists | `TEXT` holding a JSON array; read with `parseJsonArray`, write with `toJsonArray` (both exported from `@/db`). Empty lists are stored as `NULL`. |
| Enums | SQLite has no enum type. Allowed values live as `as const` arrays in `schema.ts` (`ORDER_STATUSES`, `PROMOTION_TYPES`, …) with a matching TS union. Validate at the application edge. |
| Ids | `INTEGER PRIMARY KEY AUTOINCREMENT` everywhere. Human-facing references (`FT-2026-1273`, `STG-2026-0020`, `APT-2026-0400`) are separate unique `TEXT` columns. |

Ontario tax lives in `@/lib/money`: `HST_RATE = 0.13`,
`ECO_FEE_CENTS_PER_TIRE = 585` ($5.85 per tire, taxable). Percentages inside
promotion rules are stored as integer **basis points** (`percent_bps`, 1000 =
10%) so no percentage ever round-trips through a float.

---

## Tables

### Catalogue

- **`brands`** — `slug` is the natural key and matches `brands.json`'s `id`.
  `house` marks Fahrenheit's own programme.
- **`products`** — **tires and services in one table**, discriminated by
  `kind` (`tire` | `service`). Cart lines, order lines and inventory movements
  therefore have one uniform shape regardless of what is being sold.
  - Tire spec columns (`width`, `aspect`, `rim`, `size_code`, `load_index`,
    `speed_rating`, UTQG, `severe_snow`, `tread_pattern`, …) are `NULL` for
    services.
  - `category` is the tire category (`winter`, `all-season`, `all-weather`,
    `performance`, `all-terrain`, `highway-lt`) for tires and the service kind
    (`storage`, `install`, `labour`) for services.
  - `tread_pattern` (`winter` | `touring` | `allterrain`) is what
    `<TireViewer pattern=… />` renders.
  - `size_code` is the denormalised `"225/65R17"`, indexed, so fitment search
    is one equality test.
  - `stock` is a **cache** of the `inventory_movements` ledger, not the source
    of truth. See below.
- **`fitment_vehicles` / `fitment_sizes`** — year/make/model/trim to tire size.
  A staggered setup has two `fitment_sizes` rows (`position` = `front`/`rear`);
  everything else uses `all`.

### Identity

- **`users`** — `email` unique, `role` ∈ `customer` | `staff` | `owner`.
  `account_type` ∈ `retail` | `trade`; trade accounts are the B2B promotion
  audience.
- **`sessions`** — `token` unique, `expires_at`, `user_agent`, `ip`. Owned by
  the auth stream; the seed creates none.
- **`addresses`**, **`vehicles`** — a customer's saved addresses and cars.
  `vehicles.size_code` is the denormalised current fitment so the counter does
  not have to look it up again.

### Cart and orders

- **`carts` / `cart_lines`** — `carts.token` is the cookie value, so an
  anonymous cart survives until sign-in. `cart_lines` denormalises `sku`,
  `kind`, `category` and `brand_slug` so the pricing engine never needs a join
  to price a cart — it is exactly `CartLineInput`.
  `cart_lines` is unique on `(cart_id, sku)`.
- **`orders`** — see the money model below. `email`/`name`/`phone` are captured
  at checkout so an order still reads after the account is deleted.
- **`order_lines`** — a full historic snapshot (name, size, load/speed index,
  cost at time of sale). `product_id` is nullable and `ON DELETE SET NULL`, so
  retiring a product does not damage an old invoice.
- **`order_discounts`** — one row per discount that actually landed. Mirrors
  `AppliedDiscount` from the promotions engine field for field
  (`promotion_id`, `code`, `label`, `amount_cents`, `scope`, `sku`).

#### Order money model

```
subtotal_cents        sum of every line's line_subtotal_cents (tires AND services), pre-discount
discount_total_cents  sum of order_discounts.amount_cents
eco_fee_cents         585 x number of physical tires
installation_cents    ── BREAKOUT, NOT AN ADDEND ──
tax_cents             13% of (subtotal - discount + eco_fee)
total_cents           subtotal - discount + eco_fee + tax
```

`installation_cents` is a **display breakout** of the installation portion that
is already inside `subtotal_cents` — it exists so the invoice can show a
"Installation" row without re-summing lines. **Do not add it to the total.**
The invariant the seed enforces and the checkout must preserve is:

```
total_cents = subtotal_cents - discount_total_cents + eco_fee_cents + tax_cents
```

### Seasonal storage — the recurring product

**`storage_contracts`**: `bay` is the physical rack location (`"B-14-03"` =
block B, rack 14, shelf 03) and is rendered in `font-mono` like any other part
number. `season` says which set is *in the rack* right now. `tread_depths` is a
JSON array of per-tire measurements in 32nds taken at intake. `status` ∈
`awaiting_dropoff` | `active` | `ready_for_swap` | `completed` | `expired` |
`cancelled`.

> Two different things are called a bay: `storage_contracts.bay` is a `TEXT`
> rack code, `appointments.bay` is an `INTEGER` service bay 1–4. They are
> unrelated.

### Shop floor

**`appointments`**: `type` ∈ `install` | `changeover` | `storage_dropoff` |
`storage_pickup` | `repair` | `inspection`. `(bay, starts_at)` is **unique** —
the database, not the booking code, is what prevents double-booking a bay.

### Promotions

The client asked for "all the popular methods of discounting". Rather than a
pile of nullable columns, a promotion is a **header row plus typed rule rows**.

**`promotions.type`** is the discriminator:

| `type` | Mechanic |
|---|---|
| `percent_off` | N% off a product, brand, category, or the whole order |
| `amount_off` | Flat $X off a product, brand, category, or the whole order |
| `bogo` | Buy X get Y — second tire at N% off, buy 3 get the 4th free |
| `quantity_tier` | Buy 4 tires save $80, buy 6 save $150. The tire industry's core promo |
| `bundle` | A set price for a combination — 4 tires + install for $899 |
| `threshold_reward` | Spend over $X, unlock free installation or a free storage season |

**`promotion_rules.rule_type`** is the second discriminator and decides which
columns on that row are meaningful:

| `rule_type` | Columns it uses | Meaning |
|---|---|---|
| `target` | `scope`, `selector_kind`, `selector_value`, `comparator` | Which lines the promotion looks at. `scope` ∈ `order` \| `category` \| `brand` \| `product` \| `kind`. `selector_kind` ∈ `sku` \| `brand` \| `category` \| `kind` \| `any`. `comparator` `in` means `selector_value` is a JSON array. A promotion with no `target` row targets the whole order. |
| `condition` | `min_qty`, `max_qty`, `min_subtotal_cents`, `buy_qty` | What has to be true of the targeted lines before the benefit fires. |
| `benefit` | `benefit_kind`, `percent_bps`, `amount_cents`, `fixed_price_cents`, `get_qty`, `free_sku`, `apply_to`, `max_discount_cents` | What the shopper gets. `benefit_kind` ∈ `percent` \| `amount` \| `fixed_price` \| `free` \| `free_service`. `apply_to` ∈ `each` \| `cheapest` \| `most_expensive` \| `order`. |

`tier` groups rules into ladder rungs. Rules sharing a `tier` are one rung; the
**highest satisfied tier wins** and the others are skipped. `tier = 0` means
"not a ladder".

How each mechanic is expressed:

```
percent_off (brand)   target(scope=brand, selector=torch)
                      benefit(percent, percent_bps=1500, apply_to=each, max_discount_cents=20000)

amount_off (order)    target(scope=order, selector_kind=any)
                      condition(min_subtotal_cents=15000)
                      benefit(amount, amount_cents=2500, apply_to=order)

bogo                  target(scope=kind, selector=tire)
                      condition(buy_qty=1, min_qty=2)
                      benefit(percent, percent_bps=5000, get_qty=1, apply_to=cheapest)

buy 3 get 4th free    target(scope=category, selector=winter)
                      condition(buy_qty=3, min_qty=4)
                      benefit(free, get_qty=1, apply_to=cheapest)

quantity_tier         tier 1: target(kind=tire) + condition(min_qty=4, max_qty=5)
                              + benefit(amount, 8000, apply_to=order)
                      tier 2: target(kind=tire) + condition(min_qty=6)
                              + benefit(amount, 15000, apply_to=order)

bundle                target(scope=category, selector=winter, min_qty=4)
                      target(scope=product,  selector=SVC-MOUNT-BALANCE, min_qty=4)
                      condition(min_qty=4)
                      benefit(fixed_price, fixed_price_cents=89900, apply_to=order)

threshold_reward      target(scope=order, selector_kind=any)
                      condition(min_subtotal_cents=60000)
                      benefit(free_service, free_sku=SVC-MOUNT-BALANCE, get_qty=4)
```

**Evaluation order.** Sort candidate promotions by `priority` ascending (0
first), tie-broken by `id`. For each:

1. Skip unless `status = 'active'` and now is inside `[starts_at, ends_at]`
   (either bound may be `NULL` = open-ended).
2. Skip unless `audience` matches: `all`, `first_order` (customer has no prior
   order), `returning` (customer has one), `trade`
   (`users.account_type = 'trade'`).
3. If `requires_code = 1`, skip unless a matching active `coupons` row was
   supplied and its own window, `usage_limit`, `per_customer_limit` and
   `restricted_to_user_id` all pass.
4. Enforce the promotion's own `usage_limit` / `per_customer_limit` against
   `promotion_redemptions`.
5. Apply it, then: if `exclusive = 1`, stop — it suppresses everything below
   it. If `stackable = 0`, it may sit alongside promotions already applied but
   blocks every promotion after it.

**`coupons`** are separate from promotions so one promotion can run several
codes (a public one and a per-influencer one) with independent caps.
`restricted_to_user_id` makes a single-customer code, e.g. a service-recovery
gesture. Codes are stored **uppercase**; uppercase the input before lookup.

**`promotion_redemptions`** is the ledger that makes usage caps enforceable.
`promotions.usage_count` and `coupons.usage_count` are caches of it — when you
write a redemption, bump the counter in the same transaction.

### Inventory

**`inventory_movements` is the source of truth, `products.stock` is a cache.**
Stock changes are an append-only audit trail, never a mutable number:

- `delta` is signed and never zero. `reason` ∈ `receive` | `sale` | `return` |
  `adjustment` | `damage` | `transfer` | `count` | `reserve` | `release`.
- `balance_after` is the running balance, so the ledger is self-checking:
  `sum(delta) == products.stock` for every product, and no `balance_after`
  should ever be negative.
- Every write of a movement must update `products.stock` in the same
  transaction.

Services (`kind = 'service'`) are not stocked and carry no movements; their
`stock` stays 0. Check `kind` before showing an availability badge.

### Audit

**`audit_log`** — who changed what in admin. `actor_email` and `actor_role` are
frozen copies so the log still reads after the account is gone. `before` and
`after` hold JSON of the **changed fields only**, not the whole row.

---

## Authentication contract

The seed hashes demo passwords with `node:crypto` scrypt. The auth stream must
match these parameters exactly:

```js
const salt = crypto.randomBytes(16);                    // stored hex in users.password_salt
const hash = crypto.scryptSync(password, salt, 64);     // stored hex in users.password_hash
// scrypt options are Node's defaults: N = 16384, r = 8, p = 1
```

Verify by re-deriving with the stored salt and comparing the two 64-byte
buffers with `crypto.timingSafeEqual`. `password_salt` is 32 hex characters,
`password_hash` is 128.

Every demo account's password is **`demo1234`**.

---

## POS-readiness contract

No POS adapter exists yet. These are the tables it will be written against.

### Sync columns

Four tables are externally syncable and carry the same three columns:
`products`, `users`, `orders`, `inventory_movements`.

| Column | Meaning |
|---|---|
| `external_ref` | The POS system's own id for this row. `NULL` means the POS has never seen it. Indexed on every syncable table. |
| `synced_at` | Unix ms of the last successful exchange, either direction. |
| `sync_state` | `local` (never synced) → `pending` (queued) → `synced`. `conflict` means both sides changed since `synced_at` and a human must choose. `error` means the last attempt failed and is being retried. |

### Field ownership

Ownership is per-field, not per-row. When a pull disagrees with a local value,
the owning side wins and the other side is overwritten without a conflict.

| Entity | Authoritative in **this app** | Authoritative in the **POS** | Notes |
|---|---|---|---|
| `products` | `slug`, `blurb`, `features`, `tread_pattern`, `featured`, `active`, everything merchandising | `sku`, `price_cents`, `cost_cents`, `stock` | The POS is the till; it owns price and on-hand. A price pull writes `products.price_cents` and an `audit_log` row. |
| `users` | `password_hash`, `password_salt`, `role`, `marketing_opt_in`, `notes` | `email`, `name`, `phone`, `account_type` | The POS owns customer identity because the counter creates walk-ins there. Credentials never leave this app. |
| `orders` | Everything, until `external_ref` is set | `status` after handover, refunds | Web orders are created here and pushed. Once the POS acknowledges (`sync_state = 'synced'`), status transitions may arrive by pull. Money fields are **never** recomputed from a pull — a mismatch is a `conflict`. |
| `inventory_movements` | Movements this app generates (web sales, returns) | Movements the till generates (counter sales, receiving, counts) | Append-only on both sides. Never update a movement; post a compensating one. `products.stock` is recomputed from the merged ledger. |

Promotions, carts, storage contracts, appointments and the audit log are
**local only** and are never synced.

### `pos_outbox` — the queue

Append-only. A future adapter drains it; nothing else writes to it except the
code that records a change.

```
status:  pending → claimed → sent
                 ↘ failed (retry) ↘ dead (gave up)
```

- `payload` is a JSON snapshot of the row **as it was when queued**, so a later
  edit cannot rewrite history mid-flight.
- `available_at` is the backoff gate: a worker claims only rows whose
  `available_at` has passed. On failure, bump `attempts`, write `last_error`,
  and push `available_at` out.
- `claimed_at` / `claimed_by` let a single worker take a batch without a second
  worker duplicating it.
- `dedupe_key` is `entity:entity_id:operation`, so a worker can collapse
  repeated writes to the same row into one push.

### `pos_sync_log` — the record

Every attempt in either direction: `direction` (`push` | `pull`), `entity`,
`operation`, `status` (`ok` | `error` | `skipped` | `conflict`), `message`,
`duration_ms`, and `outbox_id` back to the queue row that caused it. This is
what the admin's integration page reads, and what you reconcile against when
the POS and the site disagree.

---

## Demo data

`node scripts/db-reset.mjs` produces the same database every time. Order dates
derive from a single `BASE_TS` constant at the top of `scripts/seed.mjs`
(2026-09-09 09:00 America/Toronto) and every random choice comes from a seeded
PRNG — nothing calls `Date.now()`. The one deliberate exception is the password
salt, which is genuinely random.

Roughly: 7 brands, 154 tires + 14 services, 88 fitment vehicles, 13 users
(1 owner, 2 staff, 10 customers, one of them a trade account), 40 orders across
the last six months with 8 customers holding 3–6 repeat orders, 12 storage
contracts, 15 appointments, 10 promotions covering every mechanic above with
live / scheduled / expired windows, 5 coupon codes, ~200 inventory movements,
and a populated POS outbox.

The catalogue JSON in `src/db/seed-data/` is written by the catalogue stream. If
a file is missing the seed falls back to a small inline dataset and prints a
loud warning, so the pipeline is provable on its own.

Coupon codes worth demoing: `TORCH15`, `PAIRUP`, `WELCOME25`, `SPRING20`
(expired), `MAKEITRIGHT` (restricted to one customer).

### Logins

Password `demo1234` for every account.

| Email | Role |
|---|---|
| `owner@fahrenheittire.ca` | owner |
| `staff@fahrenheittire.ca` | staff |
| `amara.osei@example.ca` | customer |

---

## Environment

| Variable | Default | Effect |
|---|---|---|
| `DATABASE_PATH` | `data/fahrenheit.db` | The SQLite file. May be relative; the reset script resolves it against the repo root, the app against `process.cwd()`. |
| `SEED_DATA_DIR` | `src/db/seed-data` | Where the seed reads the catalogue JSON. Point it at an empty directory to exercise the inline fallback. |

## npm scripts

`package.json` is owned by another stream. `db:reset` and `db:seed` are already
there. Two more are worth adding:

```json
"db:schema": "node scripts/db-reset.mjs --no-seed",
"db:studio": "drizzle-kit studio"
```

`data/*.db` is already git-ignored — the database is regenerated, never
committed.

---

## Kaissa storefront integration

Kaissa is the shop's POS. The website pulls from its storefront API and never
receives calls from it. `docs/KAISSA_STOREFRONT_INTEGRATION.md` is the spec and
wins wherever this section disagrees. Five tables back the integration. They
follow every convention above and the mirror rule, so `schema.ts` and
`db-reset.mjs` now describe **28 tables**, and `PRAGMA user_version` is **2**.

`src/db/index.ts` does not re-export these tables flat. Reach them through the
namespace:

```ts
import { eq } from "drizzle-orm";
import { db, schema } from "@/db";

const pending = db.select().from(schema.kaissaOrders)
  .where(eq(schema.kaissaOrders.state, "pending")).all();
```

### Upgrading a database built before these tables

```bash
node scripts/db-migrate.mjs            # npm run db:migrate: add what is missing, keep every row
node scripts/db-migrate.mjs --dry-run  # say what it would add, write nothing
```

The migration is additive only: `CREATE TABLE IF NOT EXISTS` and
`CREATE INDEX IF NOT EXISTS`, never a drop, delete or alter. Its DDL is not a
third copy: it applies `db-reset.mjs`'s DDL to an in-memory database and reads
the objects back from `sqlite_master`. Inside one `BEGIN IMMEDIATE` it counts
every table's rows, creates what is missing, counts again, and rolls back if
any count moved. A second run reports "up to date". If an existing table lacks
a column the schema expects, it names the table and column, alters nothing, and
exits non-zero. `db:reset` still builds all 28 tables from scratch.

### Tables

- **`kaissa_listings`**: the website's copy of the Kaissa catalogue, keyed by
  `sku`, the website SKU that orders go against. It is for browsing and search
  only, and nothing is sold from it. Add to cart and checkout re-read
  availability live. A full resync runs at least nightly, because
  `updated_since` misses price, stock and listing changes. `custom_sku` is
  display only. Shop staff type `name`, so it renders as text, never HTML.
  `price_cents` is converted from Kaissa's dollars on arrival and may be
  `NULL`. `available` is `NULL` when `stocked = 0`. The boolean defaults fail
  closed (`orderable = 0`, `stocked = 1`). `product_id` optionally links a
  local `products` row. `sync_run_id` is deliberately not a foreign key.
- **`kaissa_sync_runs`**: one row per catalogue sync (`catalog_full` or
  `catalog_incremental`). `status` goes `running`, then `ok` or `failed`, with
  page and product counters. On failure, `error_code`, `request_id` and
  `message` hold what Kaissa said, and never the key.
- **`kaissa_orders`**: the pending record from spec section 6.4, one per web
  order, unique on both `order_id` and `external_order_id`, and written before
  the payment is authorised. `request_body` is the exact JSON sent on the first
  attempt and resent unchanged on every retry. `external_order_id` (`web-` plus
  the order reference, at most 24 characters) is never regenerated. `attempts`,
  `next_attempt_at` and `first_attempt_at` drive the retry job. The `last_*`
  columns record the last failure. Once Kaissa holds the order,
  `kaissa_order_id`, `kaissa_order_number`, `kaissa_status`, `exceptions` (a
  JSON array) and `idempotent_replay` come from its response.
  `delay_notified_at` and `last_notified_status` keep the delay and
  cancelled/returned emails to one each. Kaissa owns `kaissa_status`, and the
  website only reads it back.

  ```
  pending ─┬→ sent       201, or 200 with idempotent_replay: payment captured
           ├→ refused    422 or 409: payment voided
           ├→ failed     400, 401, 413 or another 4xx: payment voided, developer alerted
           └→ abandoned  never confirmed: payment voided before the hold lapsed
  ```

  A `429`, a `5xx` or a network failure leaves the row `pending` with its
  authorisation held.
- **`payments`**: one row per authorisation, with **no card data, ever**. It
  holds the provider's opaque `reference`, `amount_cents` (the order's
  `channel_total`), `state` and timestamps. Only `paymentProvider()` from
  `@/lib/payments` writes it.

  ```
  authorised ─┬ capture() → captured   only before expires_at (authorised_at + 7 days)
              └ void()    → voided     before or after expires_at; void_reason kept
  ```

  `capture` is idempotent on `captured`. It throws `PaymentError` with code
  `VOIDED`, `EXPIRED`, `REFUNDED`, `FAILED` or `NOT_FOUND` otherwise. `void` is
  idempotent on `voided` and does nothing on `failed`, where nothing was held.
  It throws `CAPTURED` or `REFUNDED`. Each transition is one conditional
  `UPDATE`, so two workers racing on one payment cannot both win. A refusal
  writes `last_error` and leaves `state` alone. `refunded` and `failed` exist
  for a real provider; the simulated one never writes them.
  `payments.order_id` and `kaissa_orders.order_id` carry no `ON DELETE`
  action, so an order that holds a payment or reached Kaissa cannot be deleted
  by accident.
- **`email_outbox`**: the shop's email as rows. **Nothing is sent.** Staff read
  the rows in admin, and every row stays `queued`. Write with `queueEmail()`
  from `@/lib/email/outbox`. It stores plain text only: recipient and subject
  are forced onto one line, body line endings are normalised, and control
  characters are removed. `dedupe_key` is unique. A repeated key inserts
  nothing and returns `null`, so a notification such as
  `order_exception:<external_order_id>` is queued once, however often its code
  path runs. `NULL` keys never collide. The kinds are `order_exception`,
  `order_delayed`, `customer_order_delayed`, `order_refused`,
  `order_cancelled`, `order_returned`, `appointment_request`,
  `customer_cancel_request` and `integration_alert`.
