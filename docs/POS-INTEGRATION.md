# POS integration (historical)

> **Removed.** The inbound `/api/pos/v1` API described below was deleted from the code
> during the move to Postgres: Kaissa never calls the website, so the routes were unused and
> only a risk. This document is kept as a record of the design. The live integration is
> `docs/KAISSA_STOREFRONT_INTEGRATION.md` and `src/lib/kaissa/**`.

Fahrenheit Tire — point-of-sale boundary, API `v1`.

> ## Read this first: the shop's POS is Kaissa, and this API is not part of it
>
> The client's till system is **Kaissa**, and Kaissa's storefront API is
> **pull-only**: the website calls Kaissa, and **Kaissa never calls the
> website**. The live integration is specified in
> [`docs/KAISSA_STOREFRONT_INTEGRATION.md`](./KAISSA_STOREFRONT_INTEGRATION.md)
> and implemented under `src/lib/kaissa/**`. It uses **none** of the routes in
> this document.
>
> What this document describes is the older **inbound push** surface —
> `/api/pos/v1/**` and `src/lib/pos/**` — written before the POS was named, for
> a till system that would push to us. It is still here because it is a
> complete, tested boundary and a future POS may well want it.
>
> **It is switched off by default.** Every route answers a bare `404` until
> `POS_API_KEY` is explicitly set to a value of the operator's own; webhooks
> additionally need `POS_WEBHOOK_SECRET`. The two development default
> credentials this repository once published (`dev-pos-key-change-me`,
> `dev-webhook-secret-change-me`) **no longer open anything, in any
> environment** — setting one is the same as setting nothing, and
> `/admin/integrations` reports it as a fault. The examples below that use
> those values are historical; substitute your own key.
>
> Nothing here touches the Kaissa integration, the storefront, or checkout.
> Leaving it off is the correct configuration for this shop.

This document describes **what is in the code today**, endpoint by endpoint and
field by field. It is written for whoever connects a push-capable till system.
Where something is an assumption rather than an agreed contract, it says so in
place rather than in a footnote.

**On the open question this was written around:** when it was written the
client had not named their POS, so everything below is built against a
canonical data model of our own rather than any vendor's API — naming the
vendor was meant to cost one adapter file rather than a rewrite. The vendor is
now known to be Kaissa, and Kaissa needed no adapter at all, because it pulls.
The [field authority table](#10-field-authority) remains our proposal for who
owns what in a push integration. Nothing in the code enforces the client's
opinion, only ours.

---

## 1. Shape of the integration

Two directions, deliberately built differently.

```
   OUTBOUND (we changed something)                INBOUND (they changed something)
   ────────────────────────────────               ────────────────────────────────
   checkout / admin edit / stock move             POS  ──REST──▶  POST /api/pos/v1/{...}
            │                                           │                │
            │ same transaction                          │                ▼
            ▼                                           └──webhook──▶  POST /api/pos/v1/webhooks
       pos_outbox  (canonical DTO, not a row)                            │
            │                                                            ▼
            │ drain()  ← cron / admin button, never a timer      src/lib/pos/ingest.ts
            ▼                                                            │
       PosAdapter.push()                                                 ▼
            │                                                     database + audit_log
            ▼                                                       + pos_sync_log
      pos_sync_log  +  external_ref written back
```

Outbound is a queue because a customer's checkout must not fail, wait, or
half-succeed because a till in the back is rebooting. Inbound is synchronous
because the POS is entitled to know whether we took the sale.

| File | What lives there |
| --- | --- |
| `src/lib/pos/types.ts` | Canonical DTOs and zod schemas. The wire contract. |
| `src/lib/pos/mapping.ts` | The only module that speaks both vocabularies. Pure. |
| `src/lib/pos/repository.ts` | Reads: cursor pagination, `find{Product,User,Order}`. |
| `src/lib/pos/ingest.ts` | Inbound writes. Both doors share it. |
| `src/lib/pos/outbox.ts` | Enqueue, drain, retry, backfill, reporting. |
| `src/lib/pos/adapter.ts` | The adapter registry and `POS_ADAPTER` resolution. |
| `src/lib/pos/http.ts` | Auth, error envelope, cursors, HMAC verification. |
| `src/lib/pos/idempotency.ts` | `Idempotency-Key` and webhook replay memory. |
| `src/app/api/pos/v1/**` | Six thin route handlers. |

---

## 2. Configuration

From `.env.example`:

```dotenv
# Unset. Setting it is what switches this API on.
POS_API_KEY=
POS_WEBHOOK_SECRET=
POS_ADAPTER=null
```

| Variable | Meaning |
| --- | --- |
| `POS_API_KEY` | Bearer key for every `/api/pos/v1/*` route except the webhook. **Unset = the whole surface answers 404.** |
| `POS_API_KEY_SCOPES` | Comma-separated scopes, or `*`. Unset means every scope **except** `catalog:cost`. |
| `POS_WEBHOOK_SECRET` | HMAC-SHA256 shared secret for inbound webhooks. Unset = `POST /webhooks` answers 404. |
| `POS_ADAPTER` | Registry id of the adapter that drains the outbox. Defaults to `null`. |

**Off by default, and 404 rather than 401.** With `POS_API_KEY` unset — the
shipped state — every route under `/api/pos/v1` answers a bare `404 Not Found`:
no request id, no `WWW-Authenticate`, no error envelope, and the same answer
for `PUT`, `PATCH`, `DELETE` and `OPTIONS`. A closed API should not advertise
that it exists or invite anyone to start guessing keys at it. This holds in
every `NODE_ENV`; there is no environment in which the surface opens itself.

**The retired development defaults.** `dev-pos-key-change-me` and
`dev-webhook-secret-change-me` were printed in this repository, so they are
public. They are now treated exactly as if the variable were unset — in
development as well as production. If one is explicitly set, the API stays
closed and `/admin/integrations` says so:
`POS_API_KEY is this repository's old development default, which is published and opens nothing.`
Neither value is exported from `src/lib/pos/http.ts` any more.

**Switching it on** takes one variable: `POS_API_KEY=<a key you generated>`.
With it set the routes behave as documented below — `401` for a wrong key,
`403` for a missing scope, `405` with `Allow` for a method a route does not
implement. Add `POS_WEBHOOK_SECRET` to open the webhook as well.

**Adapter resolution.** An unrecognised `POS_ADAPTER` does not throw. It falls
back to the null adapter and reports the problem on `GET /health` and on
`/admin/integrations` — taking the storefront down over a typo in an environment
variable, for a system that is not connected yet, would be the wrong trade.

**The null adapter** (`POS_ADAPTER=null`, today's setting) accepts every event,
writes it to `pos_sync_log`, and delivers it nowhere. It returns `skipped`, not
`ok`, on purpose: `ok` would let the drain stamp an `external_ref` and mark the
entity `synced`, which would be a lie to unpick the day a real POS arrives.
`skipped` drains the row and leaves every entity `local`, so the first backfill
after go-live still sends everything.

---

## 3. Conventions

These hold on every endpoint. They are not negotiable per-route.

**Money is an integer number of cents, CAD.** Every monetary field ends in
`Cents`. There are no floats and no decimal strings anywhere in the contract.
`24995` is $249.95.

**Timestamps.** Outbound: ISO-8601 UTC with offset, e.g. `2026-09-09T13:00:00.000Z`.
Inbound: an ISO-8601 string *or* unix **milliseconds**; both are normalised.
Epoch **seconds** are refused — a bare 10-digit number is ambiguous and we will
not guess. (The one exception is the webhook `X-Pos-Timestamp` header, which is
unix seconds by convention; values above `1e11` there are read as milliseconds.)

**Both identities, always.** Every record carries `id` (ours) and `externalRef`
(yours). Either may be null: `id` is null for a record you know and we do not,
`externalRef` is null until you have acknowledged it.

**`version`.** Outbound, `version` is the record's `updated_at` in unix
milliseconds. Inbound, send your own integer revision as `version` if you keep
one; otherwise send `updatedAt` and we use its millisecond value. We compare it
with `>` and interpret it no further. A payload whose version is `<=` the
highest we have already accepted for that record is reported `stale` and does
nothing — out-of-order webhook delivery is normal and must not reinstate
yesterday's price.

**`costCents` never travels by accident.** Landed cost, `unitCostCents` on
levels, movements and order lines, is **omitted from the response entirely**
unless the key carries `catalog:cost`, which is not in the default scope set.
Absent and `null` mean different things: absent means you are not allowed to see
it, `null` means we do not know it.

**Errors.** Every non-2xx from `/api/pos/v1` is this envelope:

```json
{
  "error": {
    "code": "invalid_request",
    "message": "The request body failed validation.",
    "details": [{ "path": "lines.0.qty", "message": "Too small: expected number to be >=1" }],
    "requestId": "0f1c1c2e-..."
  }
}
```

| `code` | HTTP | When |
| --- | --- | --- |
| `unauthorized` | 401 | Missing or wrong bearer key. Carries `WWW-Authenticate`. |
| `invalid_signature` | 401 | Webhook HMAC failed, or its timestamp is missing/stale. |
| `forbidden_scope` | 403 | Key authenticated but lacks a required scope. |
| `not_found` | 404 | Reserved; no route returns it today. |
| `conflict` | 409 | Reserved for a future single-record conflict. |
| `idempotency_key_reuse` | 409 | Same key, different body. |
| `request_in_progress` | 409 | First request with this key is still running. Retry. |
| `payload_too_large` | 413 | Body over 1 MiB. |
| `unsupported_media_type` | 415 | `Content-Type` present and not JSON. |
| `totals_mismatch` | 422 | Reserved; order rejections report inside the 200/422 body. |
| `invalid_request` | 400 | Validation, bad JSON, bad cursor, bad `Idempotency-Key`. |
| `idempotency_key_required` | 400 | Required header absent on `/orders` or `/inventory`. |
| `pos_not_configured` | 503 | Reserved. An unset key now answers 404 instead, before any envelope is built. |
| `internal_error` | 500 | Unexpected. Safe to retry. |

Every response, success or failure, carries `x-request-id` and
`cache-control: no-store`. Successful bodies repeat the id as `requestId`. Quote
it when reporting a problem.

**Pagination** is keyset, not offset: `(updated_at, id)` strictly greater than
the cursor. Offset pagination over a table being written to during the walk
skips and repeats rows, which for an incremental pull means silently missing a
price change.

```json
{
  "data": [ ... ],
  "page": { "limit": 50, "count": 50, "hasMore": true, "nextCursor": "eyJ1IjoxNzU..." },
  "requestId": "..."
}
```

`limit` defaults to 50, maximum 200. `nextCursor` is opaque base64url — pass it
back verbatim as `?cursor=`; a cursor we did not issue is a `400`.
`?updatedSince=` (ISO or unix ms) returns records changed **strictly after**
that instant, which is what an incremental pull loop should use.

**Batch bodies** are accepted bare or wrapped, because vendors disagree:

```jsonc
[ { ... }, { ... } ]                 // bare array
{ "products": [ { ... } ] }          // wrapped: products | adjustments | orders | customers
```

Batch ceilings: 200 records for products, inventory and customers; **50 for
orders**, whose bodies are an order of magnitude larger. Request bodies cap at
1 MiB.

**Per-record results, not all-or-nothing.** A batch push returns one result per
input record plus a `summary`, and a bad record does not roll back its
neighbours. Read `results`, not just the status code.

---

## 4. Authentication

```
Authorization: Bearer <POS_API_KEY>
```

Bearer keys are compared with `crypto.timingSafeEqual` over SHA-256 digests, so
neither the value nor the length of the real key leaks through response timing.
The comparison runs even when no header was sent, so a missing key and a wrong
key cost the same.

The webhook endpoint does **not** take a bearer key — it authenticates by
signature. A POS delivering a webhook has our shared secret, not our API key,
and giving it one would hand a write-capable credential to every retry queue
between here and the till.

### Scopes

| Scope | Grants |
| --- | --- |
| `catalog:read` | `GET /products` |
| `catalog:write` | `POST /products` |
| `catalog:cost` | Adds `costCents` / `unitCostCents` to every response that has one. **Not in the default set.** |
| `inventory:read` | `GET /inventory` |
| `inventory:write` | `POST /inventory` |
| `orders:read` | `GET /orders` |
| `orders:write` | `POST /orders` |
| `customers:read` | `GET /customers` |
| `customers:write` | `POST /customers` |
| `sync:drain` | `POST /health?drain=1` |

`POS_API_KEY_SCOPES` is a comma-separated list; unknown entries are dropped
silently; `*` means all ten. Unset means all ten **except** `catalog:cost`.

There is one key. Per-integration keys, rotation and revocation are not built —
see [§13](#13-known-gaps).

---

## 5. Endpoints

Base path `/api/pos/v1`. All handlers are `runtime = "nodejs"`, `dynamic = "force-dynamic"`.

### `GET /health` — scope: none (key still required)

Returns the whole operational picture: adapter identity and capabilities, its
own health probe, key and webhook configuration, outbox depth, idempotency
counts and the last sync instant.

```jsonc
{
  "service": "fahrenheit-tire",
  "api": "v1",
  "time": "2026-09-10T14:02:11.004Z",
  "ok": true,
  "database": { "ready": true },
  "adapter": {
    "id": "null",
    "label": "Null adapter — records only, delivers nothing",
    "requestedId": "null",
    "registered": ["null"],
    "capabilities": {
      "push": ["product", "customer", "order", "inventory_movement"],
      "pull": [], "webhooks": false, "returnsExternalRef": false
    },
    "health": { "ok": true, "status": "not_configured", "message": "...", "checkedAt": "...", "latencyMs": 0 }
  },
  "auth":     { "keyConfigured": true, "usingDevDefault": true, "scopes": ["catalog:read", "..."] },
  "webhooks": { "secretConfigured": true, "usingDevDefault": true, "toleranceSeconds": 300,
                "signedPayload": "<x-pos-timestamp>.<raw body>", "algorithm": "HMAC-SHA256" },
  "outbox":   { "depth": { "pending": 0, "claimed": 0, "sent": 41, "failed": 0, "dead": 0, "total": 41 },
                "readyNow": 0, "oldestPendingAt": null, "lastSentAt": "...", "lastError": null, "maxAttempts": 5 },
  "idempotency": { "live": 3, "inFlight": 0 },
  "lastSyncAt": "2026-09-10T13:59:02.117Z",
  "problems": [],
  "requestId": "..."
}
```

**`ok` is false and the status is `503` whenever `problems` is non-empty** —
including for an unknown `POS_ADAPTER`, not only for an unreachable POS. Point
an uptime monitor at it knowing that. With the surface switched off there is
nothing to monitor: the route answers 404.

### `POST /health?drain=1` — scope: `sync:drain`

Runs the outbox drain and returns the same snapshot with a `drained` report
attached. Without `?drain=1` (or `{"drain": true}` in the body) it returns the
snapshot with `"drained": null` and a hint.

```bash
curl -sX POST 'http://localhost:3000/api/pos/v1/health?drain=1&limit=50' \
  -H "Authorization: Bearer $POS_API_KEY"
```

Body (all optional): `{ "drain": true, "limit": 1..200, "workerId": "cron-1" }`.
`limit` defaults to 25.

Nothing in this project runs on a timer. In production this endpoint is what a
cron entry hits every minute — one line of infrastructure rather than a process
to supervise. The queue is never drained as a side effect of somebody loading a
page.

### `GET /products` — scope: `catalog:read`

Filters: `kind=tire|service`, `sku=<exact>`, `active=true|false`, plus the
standard `limit`, `cursor`, `updatedSince`.

Returns `PosProduct[]`. See [§6](#6-canonical-dtos).

### `POST /products` — scope: `catalog:write`

Body: one or more `PosProductUpsert`. `Idempotency-Key` is **honoured but not
required** — an upsert is naturally idempotent.

Identify the product by at least one of `id`, `externalRef`, `sku`, matched in
that order. Fields the POS does not own (`slug`, `blurb`, `features`,
`featured`, `treadPattern`) are **dropped, not rejected**, so an integrator
echoing a whole record back does not get a 400 for being tidy.

```jsonc
{
  "results": [
    { "externalRef": "SKU-441", "sku": "TRC-S2-2354018", "productId": 12,
      "status": "updated", "changed": ["priceCents"] }
  ],
  "summary": { "received": 1, "updated": 1, "unchanged": 0, "unmatched": 0, "stale": 0 },
  "requestId": "..."
}
```

| `status` | Meaning |
| --- | --- |
| `updated` | At least one authoritative field changed. `changed` names them. |
| `unchanged` | Matched, nothing moved. The record is still stamped `synced`. |
| `unmatched` | No product matches. **Nothing is created.** |
| `stale` | A newer version of this record has already been accepted. |

A product the POS knows and we do not is `unmatched`, never invented: creating
one here would mean fabricating a slug, a category, a tread programme and a
blurb, all website-owned merchandising that a till does not have. Add it in the
admin catalogue and the next push links it by SKU.

### `GET /inventory` — scope: `inventory:read`

Filters: `sku=<exact>`, `includeServices=1`, plus the standard three.
**Services are excluded by default** — they are sold without stock.

Returns `PosInventoryLevel[]`.

### `POST /inventory` — scope: `inventory:write` — **`Idempotency-Key` required**

Body: one or more `PosInventoryAdjustment`. Each carries **exactly one** of:

- `delta` — a movement you already reasoned about ("we sold two"): `-2`. Zero is refused.
- `onHand` — a physical count ("the shelf holds nine"): `9`.

An `onHand` becomes a `count` movement of `onHand - current`. We never write the
stock column from a POS number directly: that would silently discard any web
sale that happened between your count and your push.

Every change is appended to `inventory_movements` with a running balance, and
`products.stock` is only ever set to that balance. Two adjustments to the same
SKU inside one batch stack correctly. A resulting **negative balance is written,
not clamped**, and comes back as a `warning` — negative stock means the shop
sold something it did not know it had, and hiding that behind a zero turns a
signal into a silence.

```jsonc
{
  "results": [
    { "sku": "TRC-S2-2354018", "productId": 12, "status": "applied",
      "movementId": 907, "delta": -4, "balanceAfter": 18 }
  ],
  "summary": { "received": 1, "applied": 1, "unchanged": 0, "unmatched": 0, "negative": 0 },
  "requestId": "..."
}
```

`unchanged` means an `onHand` that already matched the ledger; no movement was
written. Inbound movements are stamped `sync_state = 'synced'` so they are never
pushed back at you.

Canonical `reason` values and their internal equivalents:

| Wire | Internal | | Wire | Internal |
| --- | --- | --- | --- | --- |
| `receipt` | `receive` | | `damage` | `damage` |
| `sale` | `sale` | | `transfer` | `transfer` |
| `return` | `return` | | `count` | `count` |
| `adjustment` | `adjustment` | | `reserve` / `release` | `reserve` / `release` |

### `GET /customers` — scope: `customers:read`

Filters: `role=customer|staff|owner|all`, `email=<exact>`, plus the standard
three. **Staff and owner logins are excluded by default** — a POS syncing
"customers" has no business pulling the shop's own accounts.

### `POST /customers` — scope: `customers:write`

Body: one or more `PosCustomerUpsert`. `Idempotency-Key` honoured, not required.
Identify by `id`, `externalRef` or `email`, in that order. Emails are lowercased
and trimmed on both sides of the comparison.

Unlike products, **a customer that does not match is created** — the counter is
where walk-ins are born. A new record needs both `email` and `name`, or it comes
back `rejected`. A customer created this way gets an unusable random password
and must set their own; `password_hash` and `password_salt` are not in the patch
type at all. Nothing that could authenticate anyone crosses this boundary in
either direction.

`marketingOptIn` is **never accepted from a POS**. Consent was given on this
site, under this site's wording; a till cannot grant it on a customer's behalf.
It can be revoked here by a human, never imported.

`summary`: `received`, `created`, `updated`, `unchanged`, `stale`, `rejected`.

### `GET /orders` — scope: `orders:read`

Filters: `reference=<exact>`, `channel=web|pos|all`, `placedSince=<ISO|ms>`,
`status=<...>`, plus the standard three. Returns `PosOrder[]` with lines and
discounts hydrated.

> ⚠ **`status` takes the *internal* vocabulary, not the canonical one.** The
> filter accepts `pending | paid | scheduled | in_service | fulfilled | cancelled | refunded`,
> while every order in the response body reports the canonical
> `open | paid | scheduled | in_progress | completed | cancelled | refunded`.
> So `?status=open` matches nothing and `?status=pending` is what you want. This
> is an inconsistency in the current code, not a design decision — see
> [§13](#13-known-gaps).

`channel` is derived, not stored: `pos` means `external_ref is not null`, `web`
means it is null.

### `POST /orders` — scope: `orders:write` — **`Idempotency-Key` required**

Body: one or more `PosOrderUpsert`, max 50. `externalRef` and `status` are the
only mandatory fields, so a status transition stays a two-field body.

Two paths, chosen by whether we already know the order (matched on `externalRef`,
then `reference`):

**Existing order — a status transition.** Money is never recomputed from a pull.

- If you send `totals` and they differ from ours *anywhere*, the order is marked
  `sync_state = 'conflict'`, an audit row records both sides, and **nothing is
  changed**. A silent overwrite of an invoice a customer has already been
  emailed is not a sync, it is a discrepancy nobody sees.
- Otherwise `status`, `notes` and the three timestamps are applied.
  `paidAt` / `fulfilledAt` / `cancelledAt` are only written **when currently
  null** — a lifecycle instant is recorded once. Omitted stamps are inferred
  from the status (`paid`/`completed` → `paidAt`, `completed` → `fulfilledAt`,
  `cancelled`/`refunded` → `cancelledAt`).

**Unknown order — a counter sale.** Re-validated against the stricter
`PosOrderCreateSchema`, which additionally demands `customer`, `totals`, `lines`
and `placedAt`. Then the totals must reconcile:

```
Σ lines.lineSubtotalCents (or qty × unitPriceCents)  ==  totals.subtotalCents
Σ discounts.amountCents                              ==  totals.discountTotalCents   (if any sent)
subtotal − discount + eco + tax                      ==  totals.totalCents
installationCents                                    <=  subtotalCents
```

`installationCents` is a **breakout of the subtotal, not an addend** — the
install line is already one of the order lines. Adding it again is exactly the
class of bug this check exists to catch. A payload that does not reconcile is
`rejected` and **nothing is stored**; the problems come back per field. Use
`ecoFeeForLines()` from `src/lib/pos/ingest.ts` if you want our arithmetic.

A counter sale is given the reference `FT-POS-nnnn` (web orders are
`FT-<year>-nnnn`, so an order's origin is legible on a printed invoice without a
lookup), is linked to an existing customer by `externalRef` or `email` where one
matches, and **does not move stock**. The till already decremented its own
inventory when it rang the sale; on-hand arrives separately through
`POST /inventory` or an `inventory.updated` webhook. Decrementing here as well
would take eight tires off the shelf for a sale of four.

| `status` | Meaning |
| --- | --- |
| `created` | New counter sale stored, with lines and discounts. |
| `updated` | Existing order moved. `changed` names the fields. |
| `unchanged` | Matched, nothing to do. |
| `conflict` | Totals disagree. Nothing changed; a human resolves it. |
| `stale` | A newer version of this order has already been accepted. |
| `rejected` | Failed create-validation or the totals do not reconcile. `problems[]` says where. |

The response is `200` for any mixed batch. It is **`422`** only when *every*
record was `rejected` — a batch where nothing landed is a failed request, not a
200 with sad news buried in the body.

`summary`: `received`, `created`, `updated`, `unchanged`, `stale`, `conflicts`, `rejected`.

### `POST /webhooks` — no bearer key; HMAC signature

See [§8](#8-webhooks).

---

## 6. Canonical DTOs

These are **deliberately not our database shape**. Our column names, our unix-ms
timestamps, our `products` table holding tires and services together are
implementation detail that must not leak across the boundary — or the POS ends
up wired to our schema and the schema stops being ours to change.

Every outbound record starts with the same five fields:

```ts
{ id: number | null, externalRef: string | null, version: number,
  updatedAt: string /* ISO */, syncState: "local" | "pending" | "synced" | "conflict" | "error" }
```

### `PosProduct`

```jsonc
{
  "id": 12, "externalRef": "SKU-441", "version": 1757512800000,
  "updatedAt": "2026-09-10T13:20:00.000Z", "syncState": "synced",

  "sku": "TRC-S2-2354018",
  "kind": "tire",                       // tire | service
  "name": "Torch Sub-Zero 2 235/40R18",
  "category": "winter",                 // tire category, or service kind
  "brandSlug": "torch", "brandName": "Torch",
  "status": "active",                   // active | archived

  "pricing": {
    "currency": "CAD",
    "priceCents": 21995,
    "compareAtCents": 24995,
    "costCents": 13120,                 // only with catalog:cost
    "taxable": true,
    "ecoFeeCents": 585,                 // per unit; 0 on services
    "unit": "per tire"
  },
  "inventory": { "locationCode": "MARKHAM-01", "onHand": 22, "tracked": true },
  "attributes": {                       // null on a service
    "width": 235, "aspect": 40, "rim": 18, "sizeCode": "235/40R18",
    "loadIndex": "95", "speedRating": "V",
    "severeSnow": true, "mudSnow": false, "runFlat": false,
    "warrantyKm": 80000,
    "utqg": { "treadwear": 400, "traction": "A", "temperature": "A" },
    "vehicleTypes": ["sedan", "coupe"]
  },
  "content": {                          // website-owned; read-only to the POS
    "slug": "torch-sub-zero-2-235-40r18", "blurb": "...",
    "features": ["..."], "featured": false, "treadPattern": "winter"
  }
}
```

`PosProductUpsert` (inbound) is a narrow subset — `id?`, `externalRef?`, `sku?`,
`name?`, `status?`, `priceCents?`, `compareAtCents?`, `costCents?`, `unit?`,
`updatedAt?`, `version?` — and requires at least one of `id`, `externalRef`,
`sku`. `content` and `attributes` are not in the type at all.

Two derived fields worth knowing about: `pricing.taxable` is **hard-coded `true`**
for every product today (everything this shop sells attracts HST), and
`pricing.ecoFeeCents` is `585` on a tire and `0` on a service — both are
statutory facts, not catalogue data, and neither is accepted from a push.

### `PosInventoryLevel` / `PosInventoryMovement`

A level is an absolute reading; `id` is the **product** id, because a level is a
property of a product at a location, not a record in its own right.

```jsonc
{ "id": 12, "externalRef": "SKU-441", "version": 1757512800000, "updatedAt": "...",
  "syncState": "synced", "sku": "TRC-S2-2354018", "locationCode": "MARKHAM-01",
  "onHand": 22, "reserved": 0, "available": 22,
  "unitCostCents": 13120,               // only with catalog:cost
  "lastMovementAt": "2026-09-08T18:02:00.000Z" }
```

`reserved` is always `0` today. The field exists so a POS that reserves stock for
a booked install can send it without us changing the contract. Likewise
`locationCode` defaults to `MARKHAM-01`: there is one physical location, and the
field exists so a second bay, a van or a warehouse can be added without a schema
change on either side.

A movement is the append-only ledger row we push out: `productId`,
`productExternalRef`, `sku`, `locationCode`, `delta`, `reason`, `balanceAfter`,
`reference`, `note`, `orderReference`, `occurredAt`, and `unitCostCents` under
the cost scope.

### `PosCustomer`

```jsonc
{ "id": 7, "externalRef": "CUST-0031", "version": 1757512800000, "updatedAt": "...",
  "syncState": "synced",
  "email": "dana@example.ca", "name": "Dana Whitfield", "phone": "+1 905 555 0142",
  "city": "Markham", "customerType": "retail",     // retail | trade
  "marketingOptIn": false, "createdVia": "web" }   // web | pos
```

`PosCustomerUpsert` accepts `id?`, `externalRef?`, `email?`, `name?`, `phone?`,
`city?`, `customerType?`, `updatedAt?`, `version?`, and requires one of `id`,
`externalRef`, `email`. **`marketingOptIn` is not accepted**, and no credential
field exists in either direction.

`createdVia` is **derived, not stored**: it reads `pos` when the record has an
`externalRef` and `web` when it does not. A web customer the POS later
acknowledges will therefore start reporting `pos`. Treat it as "the POS knows
about this person", not as a record of who typed the name first.

### `PosOrder`

```jsonc
{
  "id": 142, "externalRef": "TILL-99031", "version": 1757512800000,
  "updatedAt": "...", "syncState": "synced",

  "reference": "FT-2026-0142",
  "channel": "web",                     // web | pos  (derived from externalRef)
  "status": "paid",                     // open|paid|scheduled|in_progress|completed|cancelled|refunded
  "fulfilment": "install",              // install | pickup | ship | storage
  "currency": "CAD",

  "customer": { "id": 7, "externalRef": "CUST-0031", "email": "...", "name": "...", "phone": "..." },
  "vehicle":  { "year": 2019, "make": "Subaru", "model": "Outback", "trim": "Touring",
                "sizeCode": "225/60R18", "plate": null },

  "totals": { "subtotalCents": 93960, "discountTotalCents": 8000, "ecoFeeCents": 2340,
              "installationCents": 13980, "taxCents": 11470, "totalCents": 99770 },

  "lines": [
    { "id": 501, "productId": 12, "productExternalRef": "SKU-441",
      "sku": "TRC-S2-2354018", "name": "...", "kind": "tire", "category": "winter",
      "brandSlug": "torch", "qty": 4, "unitPriceCents": 19995,
      "lineSubtotalCents": 79980, "lineDiscountCents": 0, "lineTotalCents": 79980,
      "ecoFeeCents": 2340,
      "attributes": { "sizeCode": "235/40R18", "loadIndex": "95", "speedRating": "V" },
      "unitCostCents": 13120 }            // only with catalog:cost
  ],
  "discounts": [
    { "id": 88, "code": null, "label": "Buy 4 tires, save $80", "amountCents": 8000,
      "scope": "order", "sku": null, "promotionId": 4, "source": "web" }
  ],
  "payment": { "method": "visa", "last4": "4242" },
  "notes": null,
  "placedAt": "2026-09-08T15:31:00.000Z",
  "paidAt": "2026-09-08T15:31:04.000Z", "fulfilledAt": null, "cancelledAt": null
}
```

Payments carry a brand and last four only. No PAN, no token, ever.

`ecoFeeCents` on a line is derived — tire lines only, `qty × 585`. Services never
carry it.

**Order status vocabulary.** Deliberately different words from our internal ones:
`pending` means nothing to a till, `open` does. Both maps are exhaustive, so
adding a status to either vocabulary is a compile error rather than a silent
pass-through.

| Internal | Canonical | | Internal | Canonical |
| --- | --- | --- | --- | --- |
| `pending` | `open` | | `fulfilled` | `completed` |
| `paid` | `paid` | | `cancelled` | `cancelled` |
| `scheduled` | `scheduled` | | `refunded` | `refunded` |
| `in_service` | `in_progress` | | | |

---

## 7. Idempotency

A till on a shop floor loses its network mid-request more often than any other
client we will ever have.

```
Idempotency-Key: 8-255 printable ASCII characters. A UUID is ideal.
```

| Endpoint | Key |
| --- | --- |
| `POST /orders` | **required** |
| `POST /inventory` | **required** |
| `POST /products` | optional |
| `POST /customers` | optional |
| `POST /health?drain=1` | not used |

The contract:

1. First request with a key runs; its response body and status are stored.
2. Same key **and the same body** replays the stored response byte for byte,
   with `Idempotency-Replayed: true`.
3. Same key, **different body** → `409 idempotency_key_reuse`. Silently returning
   the first answer for a second, different sale is the worst possible outcome.
4. Same key while the first request is still running → `409 request_in_progress`
   with `Retry-After: 2`.
5. Records live **24 hours**. A till that has been offline for a day is placing a
   new sale, not retrying an old one.

Every response to a keyed request carries `Idempotency-Key` and
`Idempotency-Replayed: true|false`.

**Only a 2xx is stored.** A 4xx releases the key: a 4xx means you sent something
wrong and your obvious next move is to fix the body and send it again — locking
you into `idempotency_key_reuse` for twenty-four hours for that would be hostile.
A thrown error releases the key too; an unexpected failure is not a decision.

The insert into the unique index on `(scope, key)` **is** the lock, so two
concurrent retries of the same request cannot both come back fresh. An
`in_flight` record older than **60 seconds** is treated as abandoned and taken
over, so one crash does not lock a key out for the whole TTL.

Keys are scoped per endpoint (`orders`, `inventory`, `products`, `customers`,
`webhook`), so the same UUID on two different endpoints is two different keys.

---

## 8. Webhooks

```
POST /api/pos/v1/webhooks
X-Pos-Signature: sha256=<hex>          (or:  t=<unix seconds>,v1=<hex>)
X-Pos-Timestamp: <unix seconds>
Content-Type: application/json
```

```
signature = HMAC-SHA256( POS_WEBHOOK_SECRET, "<timestamp>.<raw body>" )
```

The signed string is the timestamp, a literal `.`, then the **raw request body
byte for byte** — not a re-serialisation of the parsed object. Compare
lower-case hex. Both header forms are accepted because vendors are split between
them; in the `t=,v1=` form the `t` is used as the timestamp when no separate
`X-Pos-Timestamp` was sent.

**Replay window: 300 seconds** (`WEBHOOK_TOLERANCE_SECONDS`), applied to
`|now − timestamp|`, so a clock ahead of ours fails the same way as one behind.
A timestamp above `1e11` is read as milliseconds rather than seconds.

Two layers stop a replay:

1. The timestamp is *inside* the signed string, so a captured body cannot be
   moved forward past the window without breaking the signature.
2. The delivery `id` is remembered for **one hour**, so it cannot be replayed
   inside the window either. A duplicate delivery gets `200` with
   `{"handled": false, "reason": "duplicate_delivery"}` — acknowledging is
   correct, because the POS is retrying since it did not see our first 200.

Signatures are compared timing-safely, after digesting both hex strings, so a
wrong-length signature cannot be distinguished from a wrong-value one. Every
rejection is written to `pos_sync_log` with `entity = 'webhook'`.

### Envelope

```jsonc
{ "id": "evt_01J8Z...", "type": "inventory.updated",
  "occurredAt": "2026-09-10T14:00:00.000Z",     // optional
  "data": { ... } }
```

`data` may be one record, a bare array, or a wrapped object
(`{adjustments|products|orders|customers: [...]}`). All three are normalised.

| `type` | `data` | Handled by |
| --- | --- | --- |
| `ping` | ignored | Logs a signed ping, returns `200`. |
| `inventory.updated` | `PosInventoryAdjustment` | `applyInventoryAdjustments` |
| `product.updated` | `PosProductUpsert` | `applyProductUpserts` |
| `order.updated` | `PosOrderUpsert` | `applyOrderUpserts` |
| `customer.updated` | `PosCustomerUpsert` | `applyCustomerUpserts` |
| anything else | — | `202`, `{"handled": false, "reason": "unhandled_event_type"}` |

`type` is an open string, not an enum. An unrecognised event is acknowledged and
ignored, never rejected: a 4xx makes most POS systems retry a delivery that can
never succeed and eventually disable the endpoint. A `data` payload that fails
validation for a *recognised* type does get a `400` with per-field details — that
one is worth fixing.

Handler exceptions return `500`, which asks the POS to retry. Note the caveat in
[§13](#13-known-gaps) about redelivery after a 500.

### Signing a test delivery

`signWebhookPayload(raw, timestampSeconds, secret)` in `src/lib/pos/http.ts` is
the same function the verifier uses.

```bash
BODY='{"id":"evt_test_1","type":"ping"}'
TS=$(date +%s)
SIG=$(printf '%s.%s' "$TS" "$BODY" \
      | openssl dgst -sha256 -hmac "$POS_WEBHOOK_SECRET" -hex \
      | sed 's/^.* //')

curl -sX POST http://localhost:3000/api/pos/v1/webhooks \
  -H 'Content-Type: application/json' \
  -H "X-Pos-Timestamp: $TS" \
  -H "X-Pos-Signature: sha256=$SIG" \
  -d "$BODY"
```

---

## 9. The outbox

Every local change worth telling a POS about is written to `pos_outbox` in the
same breath as the change itself, and delivered later.

```
 pending ──claim──▶ claimed ──ok/skipped──▶ sent
    ▲                  │
    │                  ├── retryable error ──▶ failed ──(available_at)──┐
    └──────────────────┘                                                │
                       └── out of attempts / fatal / conflict ──▶ dead   │
    ◀──────────────────────── operator retry ────────────────────────────┘
```

**What is stored is the canonical DTO, not a database row.** A later edit cannot
rewrite a payload that is still in flight, and a drain does not have to re-read a
record that may since have been deleted.

**Collapsing.** Rows carry a `dedupe_key`, `entity:id:operation` by default. If
an undelivered row (`pending` or `failed`) already has that key, its payload is
*replaced* with the newer snapshot — three price edits before a drain are one
push, not three. A row that has already been `claimed` is left alone and a new
row is written, because the adapter may be mid-flight with the old payload.

**Claiming** is a single `UPDATE ... WHERE id IN (SELECT ... LIMIT n)`. SQLite
serialises the write, so a second concurrent drain sees the rows already claimed
and takes the next batch instead of double-pushing the same order. A claim older
than **5 minutes** is assumed to belong to a worker that died and is re-claimable.

**Retry ladder.** `MAX_DELIVERY_ATTEMPTS = 5`, deterministic backoff so an
operator can predict when a row comes back:

| Attempt just failed | Next attempt in |
| --- | --- |
| 1 | 30 s |
| 2 | 1 min |
| 3 | 2 min |
| 4 | 4 min |
| 5 | — dead-lettered |

Capped at one hour. Five attempts spans about an hour of wall time.

**Outcomes**, from `PosPushResult.outcome`:

| Outcome | Row | Entity |
| --- | --- | --- |
| `ok` | `sent` | `sync_state = 'synced'`, `synced_at` stamped, `external_ref` written back if returned |
| `skipped` | `sent` | untouched — stays `local`, so a later backfill still sends it |
| `conflict` | `dead` immediately | `sync_state = 'conflict'`. No amount of retrying resolves two sides both changing; a human chooses |
| `error`, `retryable !== false` | `failed`, re-armed at `available_at` | `sync_state = 'error'` |
| `error`, `retryable: false` | `dead` | `sync_state = 'error'` |
| adapter **throws** | treated as retryable `error` | `sync_state = 'error'` |
| entity no longer exists, or adapter does not push that entity | `dead` (non-retryable) | — |

One `pos_sync_log` row is written per delivery attempt — by the adapter if it set
`logged: true`, otherwise by the drain — so the log and the attempt counter never
disagree.

**Operator actions** (`/admin/integrations`):

- `retryOutboxRows(["failed", "dead"])` puts rows back at the front with
  `attempts = 0`. An operator pressing retry has usually just fixed whatever was
  wrong; making them press it five more times to work through a stale backoff
  ladder helps nobody.
- `enqueueFullBackfill()` queues every entity the POS has never acknowledged
  (`external_ref is null`), up to 500 per entity. **This is what you run the
  morning a real POS is connected**: the null adapter has been draining rows
  without delivering them, so everything is still `local`. Dedupe keys mean
  running it twice queues nothing twice. Pass `{ includeSynced: true }` to
  re-send everything.

**Enqueue never throws.** A failure to queue a POS notification must not fail the
checkout, the price edit or the stock count that triggered it; the failure goes
to `pos_sync_log` and the console instead.

---

## 10. Field authority

> **This table is our proposal, not an agreed contract.** It is what the code
> enforces today. Confirm every row with the client once they name their POS —
> in particular who owns `sku`, `name` and product `status`, which are the three
> most commonly disputed.

**Products**

| Field | Owner | Enforcement |
| --- | --- | --- |
| Whether the product exists | **Website** | An unknown SKU is `unmatched`; nothing is created |
| `sku` | POS | Written from a push |
| `name` | POS | Written from a push |
| `pricing.priceCents` | POS | Written from a push |
| `pricing.compareAtCents` | POS | Written from a push |
| `pricing.costCents` | POS | Written from a push; readable only with `catalog:cost` |
| `pricing.unit` | POS | Written from a push |
| `status` (active/archived) | POS | Written from a push |
| `externalRef` | POS | Written from a push |
| `pricing.ecoFeeCents`, `taxable` | **Website** | Statutory; derived per `kind`, not in the upsert type |
| `kind`, `category`, `brand` | **Website** | Not in the upsert type |
| `attributes.*` (size, load, speed, UTQG, …) | **Website** | Physical fact; not in the upsert type |
| `content.*` (slug, blurb, features, featured, treadPattern) | **Website** | Silently dropped from a push |
| `inventory.onHand` | POS | Only via the inventory ledger — never written directly |

**Inventory**

| Field | Owner | Enforcement |
| --- | --- | --- |
| On-hand quantity | POS | Applied as ledger movements; `stock` = running balance |
| The movement ledger | **Website** | Append-only, ours, never overwritten |
| `reserved` | neither | Always `0` today |
| `locationCode` | shared | Defaults to `MARKHAM-01` |
| `unitCostCents` on a movement | POS | `catalog:cost` to read |

**Customers**

| Field | Owner | Enforcement |
| --- | --- | --- |
| Whether the customer exists | **both** | The POS may create; the counter is where walk-ins are born |
| `email`, `name`, `phone`, `city` | POS | Written from a push |
| `customerType` (retail/trade) | POS | Written from a push |
| `externalRef` | POS | Written from a push |
| `marketingOptIn` | **Website** | Never accepted from a POS, in either direction |
| Credentials | **neither** | Not in any type; a POS-created account gets an unusable password |
| `role` (customer/staff/owner) | **Website** | POS-created accounts are always `customer` |

**Orders**

| Field | Owner | Enforcement |
| --- | --- | --- |
| Money on a **web** order | **Website**, permanently | A differing `totals` is a `conflict`; nothing is changed |
| Money on a **counter sale** | POS, at creation | Validated by `checkOrderTotals`, then frozen |
| `status` | **both** | Last writer wins, guarded by `version` |
| `paidAt` / `fulfilledAt` / `cancelledAt` | **both** | Written only when currently null |
| `notes` | **both** | Last writer wins |
| `reference` | **Website** | Minted here (`FT-POS-nnnn` for counter sales) unless you supply one |
| `externalRef` | POS | Mandatory on every inbound order |
| Lines and discounts | creating side | Never edited by the other side after creation |
| Stock effect of a counter sale | POS | Not applied here; arrives via `/inventory` |

---

## 11. Implementing a `PosAdapter`

One file plus one `registerPosAdapter` call. The interface is in
`src/lib/pos/types.ts`; everything optional is genuinely optional — an adapter
that only accepts orders is a valid adapter, as long as its `capabilities.push`
says so. An entity outside `capabilities.push` is dead-lettered on sight rather
than retried.

`src/lib/pos/adapters/acme.ts`:

```ts
import { registerPosAdapter } from "../adapter";
import type {
  PosAdapter, PosAdapterContext, PosCapabilities,
  PosHealthReport, PosOutboundEvent, PosPushResult,
} from "../types";

const CAPABILITIES: PosCapabilities = {
  push: ["product", "customer", "order", "inventory_movement"],
  pull: [],              // empty means the POS must use webhooks to tell us things
  webhooks: true,
  returnsExternalRef: true,
};

class AcmePosAdapter implements PosAdapter {
  readonly id = "acme";                       // matched against POS_ADAPTER
  readonly label = "Acme Retail POS";         // shown on /admin/integrations
  readonly capabilities = CAPABILITIES;

  private get base() { return process.env.ACME_POS_URL ?? ""; }
  private get token() { return process.env.ACME_POS_TOKEN ?? ""; }

  async health(): Promise<PosHealthReport> {
    const startedAt = Date.now();
    if (this.base === "" || this.token === "") {
      return {
        ok: false, status: "not_configured",
        message: "ACME_POS_URL or ACME_POS_TOKEN is unset.",
        checkedAt: new Date().toISOString(), latencyMs: 0,
      };
    }
    try {
      const response = await fetch(`${this.base}/ping`, {
        headers: { authorization: `Bearer ${this.token}` },
        signal: AbortSignal.timeout(5_000),
      });
      return {
        ok: response.ok,
        status: response.ok ? "ready" : "degraded",
        message: response.ok ? "Acme is answering." : `Acme returned ${response.status}.`,
        checkedAt: new Date().toISOString(),
        latencyMs: Date.now() - startedAt,
      };
    } catch (error) {
      return {
        ok: false, status: "unreachable",
        message: error instanceof Error ? error.message : String(error),
        checkedAt: new Date().toISOString(), latencyMs: Date.now() - startedAt,
      };
    }
  }

  /**
   * Deliver one local change. MUST NOT throw for an expected failure — return
   * an outcome instead, so the drain can decide between retry and dead-letter.
   */
  async push(event: PosOutboundEvent, context: PosAdapterContext): Promise<PosPushResult> {
    const startedAt = Date.now();
    const path = {
      product: "/v2/items",
      customer: "/v2/customers",
      order: "/v2/sales",
      inventory_movement: "/v2/stock-moves",
    }[event.entity];

    const response = await fetch(`${this.base}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json",
        // Same event, same key on every retry: attempt is NOT part of it.
        "idempotency-key": `ft-${event.entity}-${event.entityId}-${event.occurredAt}`,
      },
      body: JSON.stringify(toAcme(event)),   // your translation lives here
      signal: AbortSignal.timeout(15_000),
    });

    const durationMs = Date.now() - startedAt;

    // 409 from Acme means their copy moved too. That is not a retry, it is a
    // decision for a human: `conflict` parks the row and flags the entity.
    if (response.status === 409) {
      return { outcome: "conflict", message: "Acme reports a newer version of this record." };
    }

    // 4xx is our bug. Retrying it four more times just delays the alert.
    if (response.status >= 400 && response.status < 500) {
      return {
        outcome: "error",
        retryable: false,
        message: `Acme rejected ${event.entity} ${event.entityId}: ${response.status} ${await response.text()}`,
      };
    }

    if (!response.ok) {
      // 5xx and network trouble: retryable, and the drain's ladder handles it.
      return { outcome: "error", retryable: true, message: `Acme returned ${response.status}.` };
    }

    const body = (await response.json()) as { id?: string };

    // Optional: write your own log row and set `logged` so the drain does not
    // write a second one for the same attempt.
    context.recordSyncLog({
      direction: "push",
      entity: event.entity,
      entityId: event.entityId,
      externalRef: body.id ?? null,
      operation: event.operation,
      status: "ok",
      message: `Delivered on attempt ${context.attempt}.`,
      payload: event.data,
      durationMs,
      outboxId: context.outboxId,
      occurredAt: context.now,
    });

    // `externalRef` is written back onto the entity and its sync_state becomes
    // `synced`. Return it whenever the POS gives you one.
    return { outcome: "ok", externalRef: body.id ?? null, logged: true };
  }

  // Optional pulls. Omit them and `capabilities.pull` stays empty.
  // async pullProducts(query: PosPullQuery): Promise<PosPage<PosProduct>> { ... }
}

registerPosAdapter(new AcmePosAdapter());
```

Then import the module once so it registers (alongside the other adapter imports
in `src/lib/pos/adapter.ts`, or from a server-only entry point), and set
`POS_ADAPTER=acme`.

**Checklist for go-live**

1. Write the adapter; `GET /health` should show it resolved with no `problems`.
2. Rotate `POS_API_KEY` and `POS_WEBHOOK_SECRET` off the documented defaults.
3. Decide scopes. Grant `catalog:cost` only if the POS genuinely needs landed cost.
4. Point a cron at `POST /health?drain=1` — every minute is plenty.
5. Run `enqueueFullBackfill()` from `/admin/integrations` once, and watch the
   outbox depth fall.
6. Confirm the [field authority table](#10-field-authority) with the client, in
   writing.

---

## 12. Storage this integration owns

Two tables are created by the integration itself with `CREATE TABLE IF NOT EXISTS`
on first use, rather than living in `src/db/schema.ts`. That file and
`scripts/db-reset.mjs` are a hand-mirrored pair owned by another workstream;
these tables fold into it unchanged whenever that pair next moves. The DDL is
reproduced here so it can be lifted verbatim.

```sql
-- src/lib/pos/idempotency.ts
CREATE TABLE IF NOT EXISTS pos_idempotency (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL,               -- in_flight | completed
  response_status INTEGER,
  response_body TEXT,
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  expires_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS pos_idempotency_scope_key_unique ON pos_idempotency (scope, key);
CREATE INDEX IF NOT EXISTS pos_idempotency_expires_idx ON pos_idempotency (expires_at);

-- src/lib/pos/ingest.ts
CREATE TABLE IF NOT EXISTS pos_remote_version (
  entity TEXT NOT NULL,
  entity_id INTEGER NOT NULL,
  version INTEGER NOT NULL,
  external_ref TEXT,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (entity, entity_id)
);
```

`pos_outbox`, `pos_sync_log` and the `external_ref` / `sync_state` / `synced_at`
columns on `products`, `users`, `orders` and `inventory_movements` are in the
main schema already.

---

## 13. Known gaps

Found while writing this document against the code. None of them block the demo;
all of them are cheaper to fix before a real POS is on the other end than after.

1. **A webhook that throws is never redelivered.** `rememberWebhookDelivery()`
   records the delivery id *before* the handler runs. If the handler then throws,
   the route returns `500` and asks the POS to retry — but the retry matches the
   remembered id and is answered `200 duplicate_delivery`, so the event is
   dropped. The fix is to record the id only after the handler succeeds, or to
   forget it on the error path. `src/app/api/pos/v1/webhooks/route.ts`.

2. **`GET /orders?status=` takes internal statuses, not canonical ones.** The
   filter enum is `pending | in_service | fulfilled | …` while every response
   body reports `open | in_progress | completed | …`. An integrator round-tripping
   a status they just read gets an empty page and no error.
   `src/app/api/pos/v1/orders/route.ts` and `listPosOrders` in `repository.ts`.

3. **`claimBatch` re-reads its own batch by `claimed_at = nowMs`.** Two drains in
   the same process and the same millisecond share a `workerId` (`drain@<pid>`)
   and would each read the union of both batches, double-pushing those rows. The
   `UPDATE` itself is safe; only the read-back is ambiguous. Claiming a batch id
   or a per-call worker suffix would close it. `src/lib/pos/outbox.ts`.

4. **One key, no rotation.** `POS_API_KEY` is a single shared credential with no
   per-integration identity, no expiry and no revocation short of an env change
   and a restart. Acceptable for one POS; think again before a second.

5. **~~The dev-default key works in production if it is explicitly set.~~**
   Closed. The published defaults open nothing in any environment, and an
   unset key makes the whole surface answer 404 rather than authenticate.
   `.env.example` ships both variables empty.

6. **`installationCents` is a breakout, never an addend.** Stated here because it
   is the single most likely thing for an integrator to get wrong, and
   `checkOrderTotals` will reject the order rather than let it through.

7. **No pull loop exists.** `PosAdapter.pullProducts` and friends are declared
   and unimplemented by any adapter, and nothing calls them on a schedule.
   Inbound today is REST pushes and webhooks only.
