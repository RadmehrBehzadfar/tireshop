# Kaissa storefront integration

**Audience:** the coding agent working in this website repository.

**Goal:** connect this website to the shop's Kaissa system, so the website shows the same stock the
shop's till sells from and sends web orders into Kaissa.

**Source of truth:** this file was checked line by line against the Kaissa storefront API source
(API version `1.0.0`) on 2026-09-10. Kaissa's own `STOREFRONT_API.md` is wrong in several places.
Where the two disagree, this file is correct. Section 12 lists the differences.

---

## 0. For the human, before handing this to the agent

The agent cannot see the Kaissa repository. Put these values in the website's **server-side**
environment and never commit them.

| Variable | Value |
|---|---|
| `KAISSA_STOREFRONT_URL` | Local: `http://127.0.0.1:54321/functions/v1/storefront-api` · Production: `https://<customer-project-ref>.supabase.co/functions/v1/storefront-api` |
| `KAISSA_STOREFRONT_KEY` | The raw storefront key |
| `SHOP_TAX_RATE` | `0.13` (Ontario HST) |
| `SHOP_TAX_SHIPPING` | `true` or `false`. Confirm with the shop's accountant |
| `SHOP_BACKORDER_TEXT` | Badge text for tires the shop orders in, for example `Usually 2–3 business days` |
| `SHOP_NOTIFY_EMAIL` | Where order problems and appointment requests go |
| `SHOP_INSTALL_SERVICE_SKU` | Optional. The website SKU of the shop's mount-and-balance service, if it is listed |

**Local key.** In the Kaissa repo, follow `docs/BOB_DEMO_RUNBOOK.md` section 0: start the local
stack, serve `storefront-api`, and run the demo seeder. The seeder prints a key with all four scopes,
and it prints it only once. Use the demo mode the runbook describes, because Kaissa's `.env.local`
points at production.

**Production key.** The customer has their own Kaissa project. On that project, an admin issues the
key from **Operations → Channels → the channel's Website keys panel**. The panel pre-ticks only the
two read scopes, so tick all four: `catalog:read`, `inventory:read`, `orders:write` and
`orders:read`. The key is shown once. Deploy the function to that project with
`npx supabase functions deploy storefront-api --no-verify-jwt`. This integration calls Kaissa only
from the website's server, so `STOREFRONT_ALLOWED_ORIGINS` does not need to be set.

**The shop's side.** In Kaissa, the shop creates the web channel, chooses which store fills web
orders, sets the hold-back buffer, publishes each product with a website SKU and a web price, and
marks which tires can be ordered in from the distributor.

Put this file at `docs/KAISSA_STOREFRONT_INTEGRATION.md` in the website repo, and add one line to
the website's `CLAUDE.md` that points to it. Answer the questions in section 13 before the agent
starts, if you can.

---

## 1. What you are building

Kaissa runs the shop: the till, the stock and the staff. Its storefront API is a **pull** API. Kaissa
never pushes anything to the website. The website:

1. reads the catalogue and live availability,
2. re-checks availability when something is added to the cart and again at checkout,
3. takes the payment itself (Kaissa never sees card data or payment status),
4. sends the order to Kaissa,
5. reads the order's status back.

Staff accept, fulfil, cancel and return orders inside Kaissa. **The website cannot change an order's
status.**

**Before writing code,** inspect this repository and note:

- the framework, and where server-only code runs;
- the payment provider, and whether it supports authorising a payment first and capturing it later;
- the existing product, cart and order models, and the database;
- the mechanism for background or scheduled jobs;
- how the site sends email.

Then write a short plan that maps sections 6 to 9 onto this stack, and implement it.

---

## 2. Hard rules

1. **The key never reaches a browser.** Keep it out of client bundles, out of public env prefixes
   (`NEXT_PUBLIC_`, `VITE_`, `PUBLIC_`, `NUXT_PUBLIC_`), and out of HTML, logs, error messages and git.
2. **Every call to Kaissa comes from the website's server.** If browser code needs catalogue or
   availability data, add a narrow website endpoint for that one read. **Never build a
   pass-through proxy that forwards any path**, because the same key can create orders.
3. **Show Add to cart when `orderable` is true.** Never decide it from `in_stock` or `available`.
4. **Order against `sku`.** `custom_sku` is the shop's internal code, for display only.
5. **Send `unit_price` on every order line**, equal to the price the customer saw. If it is left out,
   Kaissa uses the published web price, and uses **0** if the shop never set one.
6. **Create `external_order_id` once per checkout.** Save it before the first call and reuse it on
   every retry. Never generate a new one on retry.
7. **Do money in integer cents.** Send amounts as JSON numbers with at most two decimals.
8. **Send only `name` and `email` for the customer.** Kaissa ignores `first_name`, `last_name` and
   `phone`.
9. **Render Kaissa text as text, never as HTML.** Product names are typed by shop staff.
10. **Ignore response fields you do not recognise.** Treat an `api_version` whose major number is not
    `1` as a hard error, and log a warning whenever `deprecated_after` is not `null`.
11. **Never capture a payment for an order Kaissa refused** (section 6.4).

---

## 3. Connection basics

### Authentication

```
Authorization: Bearer <KAISSA_STOREFRONT_KEY>
```

A missing or malformed key, or one that is unknown, revoked, expired or missing a scope, returns the
same `401 AUTH_002`. A key whose channel has been switched off also stops verifying, so that case
normally shows up as `401` too.

| Scope | Routes |
|---|---|
| `catalog:read` | `GET /catalog`, `GET /catalog/:sku` |
| `inventory:read` | `POST /availability` |
| `orders:write` | `POST /orders` |
| `orders:read` | `GET /orders/:external_order_id` |

### Envelope

Every success looks like this:

```json
{ "success": true, "requestId": "uuid", "api_version": "1.0.0", "deprecated_after": null, "...": "route fields" }
```

Every failure looks like this:

```json
{
  "success": false,
  "error": {
    "success": false,
    "class": "VAL_",
    "code": "VAL_ORDER_UNFULFILLABLE",
    "message": "for your logs",
    "userMessage": "safe to show a shopper",
    "requestId": "uuid",
    "timestamp": "ISO 8601",
    "details": { "optional": "structured detail" }
  }
}
```

### Response headers

`X-Request-Id`, `X-Api-Version`, `Content-Type: application/json`, `Cache-Control: no-store`. Once
a key has been verified, responses also carry `X-RateLimit-Limit` and `X-RateLimit-Window-Seconds`.
A `429` carries `Retry-After` in seconds.

### Limits

| Limit | Value | Over the limit |
|---|---|---|
| Requests per key | 120 per minute by default (set per key) | `429 RATE_001` |
| Requests per IP, all keys combined | 300 per minute. The website server counts as one IP | `429 RATE_001` |
| Rejected keys per IP | 20 per minute | `429 RATE_001` |
| Products per catalogue page | 100 | Larger values are silently clamped to 100 |
| SKUs per availability call | 200 | `400 VAL_SKUS_MAX` |
| Lines per order | 100 | `400 VAL_ORDER_LINES` |
| Order request body | 256 KB | `413 VAL_SIZE` |
| Availability request body | 32 KB | `413 VAL_SIZE` |
| `external_order_id` | 120 characters. Keep it to 24 or fewer (section 6.4) | `400 VAL_EXTERNAL_ORDER_ID` |
| Customer name / email / line description | 200 / 320 / 300 characters | Silently truncated |

Rate-limit windows are fixed 60-second windows. A `429` can also mean the rate limiter itself failed
inside Kaissa. Handle it the same way: wait for `Retry-After`, then retry.

---

## 4. Endpoints and exact shapes

### Types

```ts
export type Envelope = {
  success: true
  requestId: string
  api_version: string
  deprecated_after: string | null
}

export type KaissaErrorBody = {
  success: false
  error: {
    class: string
    code: string
    message: string
    userMessage: string
    requestId: string
    timestamp: string
    details?: Record<string, unknown>
  }
}

export type Product = {
  id: string
  sku: string | null            // website SKU. Order against this. Skip a product if it is null
  custom_sku: string | null     // shop's internal code. Display only
  name: string
  brand: string | null
  category: string | null
  subcategory: string | null
  price: number | null          // CAD, before tax. Web price if set, otherwise the till price
  currency: 'CAD'
  attributes: {                 // only these keys are ever returned
    tire_size?: string
    season?: string
    load_index?: string
    speed_rating?: string
    tire_class?: string
    rim_diameter?: number | string
    model?: string
  }
  tire_size: string | null      // e.g. "225/65R17"
  season: string | null         // values seen: winter, all_season, all_weather, summer
  load_index: string | null
  speed_rating: string | null
  unit_of_measure: string       // "each" when not set
  stocked: boolean              // false for a service such as mount-and-balance
  image_url: string | null      // public URL, no signing needed
  available: number | null      // units Kaissa may promise. null when stocked is false
  in_stock: boolean             // describes the shelf. Always true when stocked is false
  backorderable: boolean        // the shop can order it in
  orderable: boolean            // whether POST /orders will accept it. Drives Add to cart
  updated_at: string
}

export type CatalogPage = Envelope & {
  channel: string
  data: Product[]
  page: { limit: number; count: number; has_more: boolean; next_cursor: string | null }
}

export type CatalogOne = Envelope & { channel: string; product: Product }

export type AvailabilityRow =
  | {
      sku: string
      known: true
      product_id: string
      price: number | null      // published web price only. null means keep the catalogue price
      stocked: boolean
      available: number | null
      in_stock: boolean
      backorderable: boolean
      orderable: boolean
    }
  | {
      sku: string
      known: false              // no active listing on this channel
      product_id: null
      stocked: null
      available: 0
      in_stock: false
      backorderable: false
      orderable: false
    }

export type Availability = Envelope & { channel: string; data: AvailabilityRow[]; unknown_skus: string[] }

export type OrderStatus = 'received' | 'accepted' | 'fulfilled' | 'cancelled' | 'returned'

export type Order = {
  id: string
  external_order_id: string
  order_number: string          // "OC-" + channel code + "-" + first 24 chars of external_order_id
  status: OrderStatus
  currency: string
  subtotal: number
  shipping_total: number
  tax_total: number
  grand_total: number
  channel_reported_total: number | null
  customer_name: string | null
  customer_email: string | null
  placed_at: string
  accepted_at: string | null
  fulfilled_at: string | null
  cancelled_at: string | null
  returned_at: string | null
  created_at: string
  updated_at: string
  online_order_lines: Array<{
    channel_sku: string
    description: string
    quantity: number
    unit_price: number
    line_total: number
    product_catalog_id: string | null
  }>
}

export type OrderException = {
  kind: string                  // includes oversell, price_mismatch, total_mismatch. Handle unknown kinds
  severity: string              // "error" or "warning"
  detail: string
  context: Record<string, unknown>
  status: string
  created_at: string
}

export type CreateOrderRequest = {
  external_order_id: string
  placed_at?: string            // ISO 8601. An unparseable value silently becomes "now"
  customer?: { name?: string; email?: string }
  lines: Array<{ sku: string; quantity: number; unit_price: number; description?: string }>
  shipping_total?: number       // negative or non-numeric silently becomes 0
  tax_total?: number            // negative or non-numeric silently becomes 0
  channel_total?: number        // your grand total. Kaissa compares it with its own
}

export type OrderResponse = Envelope & {
  channel: string
  idempotent_replay: boolean
  order: Order
  exceptions: OrderException[]
}
```

Kaissa returns money as JSON numbers. Parse them with `Number()` anyway, in case a value arrives as a
string.

### `GET /health` and `GET /`

No key needed. Returns `{ "ok": true }` inside the envelope. This proves the function is up. It does
not prove the key works.

### `GET /diagnostics`

No key needed. From a server it reports `"origin": null` together with a message saying CORS does not
apply. It is only useful for debugging browser calls.

### `GET /catalog` · `catalog:read`

| Query | Meaning |
|---|---|
| `limit` | 1–100, default 25 |
| `cursor` | `page.next_cursor` from the previous response |
| `q` | Case-insensitive substring match on name or brand |
| `category`, `brand`, `tire_size`, `season`, `load_index`, `speed_rating` | Case-insensitive **exact** match |
| `updated_since` | ISO 8601. Returns products whose own record changed since then. See section 8 for what that misses |
| `in_stock` | **Do not use.** `true` hides tires the shop can order in, and hides services |

Results are sorted by name, then id. Fees are never listed. Returns `CatalogPage`. Keep paging while
`page.has_more` is true.

### `GET /catalog/:sku` · `catalog:read`

URL-encode the SKU with `encodeURIComponent`. Kaissa matches the website SKU first, then falls back to
the shop's internal code. Returns `CatalogOne`, or `404 NF_SKU`.

### `POST /availability` · `inventory:read`

```json
{ "skus": ["BRID-BLIZ-1956515-91H", "MICH-XICE-2256517-102H"] }
```

Send 1–200 SKUs. Duplicates are removed. Returns `Availability`, with one row per distinct SKU in the
order they were sent. Unknown SKUs come back with `known: false` rather than being dropped.

### `POST /orders` · `orders:write`

```json
{
  "external_order_id": "web-10421",
  "placed_at": "2026-09-10T14:05:00Z",
  "customer": { "name": "Sarah Brown", "email": "sarah@example.ca" },
  "lines": [
    { "sku": "BRID-BLIZ-1956515-91H", "quantity": 4, "unit_price": 226.46 }
  ],
  "shipping_total": 0,
  "tax_total": 117.76,
  "channel_total": 1023.60
}
```

What Kaissa does, in order:

1. **Idempotency comes first.** If this channel already holds an order with this `external_order_id`,
   Kaissa returns it with `200` and `idempotent_replay: true`, even if the stock has changed since.
   Nothing is created twice. If the key lacks `orders:read`, a replay returns only
   `id`, `external_order_id`, `order_number` and `status`, with no `exceptions`.
2. **Shape checks.** Every line needs a non-empty `sku`, a positive integer `quantity`, and a
   non-negative `unit_price` if one is given. Any failure returns `400 VAL_ORDER_LINES`, with
   `details.lines[] = { index, sku?, reason }`.
3. **Pre-flight.** Every SKU must be actively listed on this channel. For a stocked product that is
   not backorderable, the quantities for that SKU are added across all lines and must not exceed
   `available`. Any failure returns `422 VAL_ORDER_UNFULFILLABLE`, with
   `details.lines[] = { sku, reason: "unknown_sku" | "insufficient_stock", requested?, available? }`.
   Services and backorderable listings are never refused for stock.
4. **Ingest.** Kaissa writes the order with status `received` and returns `201` with
   `idempotent_replay: false`. A price that differs from the published web price is **accepted**, and a
   `price_mismatch` warning is recorded. A stock race after the pre-flight is also **accepted**, and an
   `oversell` error is recorded. A `channel_total` that differs from Kaissa's total by more than half a
   cent records a `total_mismatch` error. All of these appear in `exceptions`.

### `GET /orders/:external_order_id` · `orders:read`

URL-encode the ID. Returns `{ channel, order, exceptions }`, or `404 NF_ORDER`.

---

## 5. Errors

| Code | HTTP | Meaning | What the website does |
|---|---|---|---|
| `AUTH_002` | 401 | Key missing, invalid, revoked, expired, lacks the scope, or its channel is off | Never retry. Alert the developer. At checkout, void the payment |
| `RATE_001` | 429 | Throttled per key, per IP, or for rejected keys | Wait `Retry-After` seconds, then retry |
| `NF_ROUTE` | 404 | Unknown path. `details.known_routes` lists the valid ones | Bug. Fix the path |
| `NF_SKU` | 404 | No active listing for that SKU | Treat the product as unavailable |
| `NF_ORDER` | 404 | No order with that ID on this channel | If a `POST /orders` for it never succeeded, send that POST again |
| `VAL_LIMIT`, `VAL_CURSOR` | 400 | Bad paging | Restart the listing without a cursor |
| `VAL_UPDATED_SINCE` | 400 | Unparseable timestamp | Bug |
| `VAL_SKU` | 400 | Empty SKU in the path | Bug |
| `VAL_SKUS`, `VAL_SKUS_MAX` | 400 | Empty SKU list, or more than 200 | Send batches of at most 200 |
| `VAL_JSON` | 400 | Body is not valid JSON | Bug |
| `VAL_SIZE` | 413 | Body too large | Bug |
| `VAL_EXTERNAL_ORDER_ID` | 400 | Missing, or longer than 120 characters | Bug |
| `VAL_ORDER_LINES` | 400 | No lines, more than 100, or a malformed line | Bug. Void the payment |
| `VAL_ORDER_UNFULFILLABLE` | 422 | Unknown SKU, or not enough stock for a non-backorderable listing | Void the payment, update the cart from `details.lines`, show `userMessage` |
| `VAL_CHANNEL_INACTIVE` | 409 | Online selling was switched off mid-request | Void the payment, say online ordering is paused |
| `SRV_CONFIG` | 503 | Kaissa is misconfigured | Retry later and alert the developer |
| `SRV_001` | 500 | Internal error, logged in Kaissa under `requestId` | Retry with backoff |
| (no response) | — | Network failure or timeout | Retry. For orders, only with the same `external_order_id` |

Retry only on a network failure, a timeout, `429`, or a `5xx`. Never retry any other `4xx`.

---

## 6. Flows

### Reference client (server-only)

```ts
// Server-only module. Add this framework's guard so it can never be bundled for the browser,
// for example `import 'server-only'` in Next.js, or a `.server.ts` filename in Remix or SvelteKit.

const BASE = (process.env.KAISSA_STOREFRONT_URL ?? '').replace(/\/+$/, '')
const KEY = process.env.KAISSA_STOREFRONT_KEY ?? ''

export class KaissaError extends Error {
  constructor(
    readonly status: number,              // 0 = no response
    readonly code: string,
    readonly userMessage: string,
    readonly requestId: string | null,
    readonly details?: Record<string, unknown>,
    readonly retryAfterSeconds = 0,
  ) {
    super(`Kaissa ${code} (${status})`)
  }
  get retryable() {
    return this.status === 0 || this.status === 429 || this.status >= 500
  }
}

async function once<T>(path: string, init: RequestInit): Promise<T> {
  if (!BASE || !KEY) throw new KaissaError(0, 'NOT_CONFIGURED', 'The shop system is not configured.', null)
  let res: Response
  try {
    res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${KEY}`,
        Accept: 'application/json',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
      signal: AbortSignal.timeout(10_000),
    })
  } catch {
    throw new KaissaError(0, 'NETWORK', 'We could not reach the shop system.', null)
  }
  const body = await res.json().catch(() => null)
  if (!res.ok || body?.success !== true) {
    const e = body?.error
    throw new KaissaError(
      res.status,
      e?.code ?? 'UNKNOWN',
      e?.userMessage ?? 'Something went wrong. Please try again.',
      e?.requestId ?? res.headers.get('x-request-id'),
      e?.details,
      Number(res.headers.get('retry-after') ?? 0),
    )
  }
  if (String(body.api_version).split('.')[0] !== '1') {
    throw new KaissaError(res.status, 'API_MAJOR_MISMATCH', 'The shop system changed.', body.requestId)
  }
  if (body.deprecated_after) console.warn(`Kaissa API ${body.api_version} deprecated after ${body.deprecated_after}`)
  return body as T
}

/** Short retries for requests a shopper is waiting on. Background jobs pass more attempts. */
export async function kaissa<T>(path: string, init: RequestInit = {}, attempts = 2): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await once<T>(path, init)
    } catch (err) {
      if (!(err instanceof KaissaError) || !err.retryable || i >= attempts - 1) throw err
      const waitMs = err.retryAfterSeconds > 0 ? err.retryAfterSeconds * 1000 : 400 * 2 ** i
      await new Promise((r) => setTimeout(r, Math.min(waitMs, attempts > 2 ? 60_000 : 2_000)))
    }
  }
}
```

Log `code`, `status` and `requestId` for every failure. Never log the key or the `Authorization`
header.

### 6.1 Listing page

- Call `GET /catalog` with the filters. Do not send `in_stock=true`.
- Show only products with `orderable: true` and a non-null `sku`.
- Badge:

```ts
function badge(p: Product): string | null {
  if (!p.orderable) return null                         // do not render the product
  if (!p.stocked) return null                           // a service has no stock to describe
  if (p.in_stock) return p.available !== null && p.available <= 4 ? `Only ${p.available} left` : 'In stock'
  return process.env.SHOP_BACKORDER_TEXT ?? 'Ships soon' // backorderable, none on the shelf
}
```

### 6.2 Product page

- Load the product with `GET /catalog/:sku`, or take it from a cached listing.
- Get fresh numbers with `POST /availability` for that SKU.
- If the availability row's `price` is `null`, keep the catalogue price.

### 6.3 Cart

- **Add to cart:** call `POST /availability` for the SKU. Refuse if `known` or `orderable` is false.
- **Quantity cap:** if `stocked` is true and `backorderable` is false, cap the quantity at `available`.
- **Viewing the cart:** make one batched `POST /availability` for every line, and update any line
  whose `orderable` has turned false.

### 6.4 Checkout and order: the critical path

**Order IDs.** Create the ID once, keep it short and unique, for example `web-` plus the website's
order number. It must be 24 characters or fewer, because Kaissa's `order_number` keeps only the
first 24 characters.

**Pending record.** Before any payment or Kaissa call, save a pending order in the website's
database: `external_order_id`, the exact request body, the payment reference, `attempts`,
`next_attempt_at` and `state`.

**Steps:**

1. Call `POST /availability` for every SKU in the cart. If any row has `known` or `orderable` false,
   stop, update the cart, and tell the customer.
2. Build the order in cents (section 7), with `channel_total` equal to the amount to be charged.
3. **Authorise** the payment for `channel_total` without capturing it, if the provider supports that.
4. Call `POST /orders` using the saved body.
5. Act on the result:

| Result | Action |
|---|---|
| `201`, or `200` with `idempotent_replay: true` | Capture the payment. Mark the order `sent`. Show `order.order_number` |
| `422 VAL_ORDER_UNFULFILLABLE` | Void the authorisation. Update the cart from `details.lines`. Show `userMessage` |
| `409 VAL_CHANNEL_INACTIVE` | Void. Tell the customer online ordering is paused |
| `400`, `401`, `413` | Void. Log it as a bug and alert the developer. Show a generic error |
| `429`, `5xx`, network failure, timeout | Keep the authorisation. Hand the pending order to the retry job. Tell the customer the order is received and being confirmed |

**Retry job.** It resends the saved body with the same `external_order_id`, and never regenerates
the ID. Use exponential backoff and honour `Retry-After`. It acts on results with the same table.
If Kaissa still has not accepted the order after 15 minutes, email `SHOP_NOTIFY_EMAIL` and the
customer. Void the authorisation before the payment provider's authorisation expires.

**If the provider cannot authorise first:** charge, then call `POST /orders`. On a
`422`/`409`/`400`/`401`, refund automatically and email the shop.

**After a successful order,** if any entry in `exceptions` has `severity: "error"`, email
`SHOP_NOTIFY_EMAIL` with the `order_number` and each exception's `detail`. The order still stands.

### 6.5 After the order

- Show `order_number` to the customer.
- Read the status with `GET /orders/:external_order_id` whenever the customer opens their order page.
  Also run a scheduled job every 10–15 minutes for orders still `received` or `accepted`. Stay inside
  the rate limit.

| Status | Meaning | Website shows |
|---|---|---|
| `received` | Kaissa has the order and staff have not accepted it yet. **No stock is held yet** | Order received |
| `accepted` | Staff accepted it, and the stock is now held for this order | Confirmed |
| `fulfilled` | Handed over or installed, and the stock was consumed | Completed |
| `cancelled` | Staff cancelled it, and any hold was released | Cancelled |
| `returned` | Returned after fulfilment | Returned |

- **`cancelled` or `returned`:** do not refund automatically unless the human says to (section 13).
  Flag it in the website's admin and email the shop.
- **The customer cancels on the website:** the website cannot cancel in Kaissa. Email the shop with
  the `order_number` so staff cancel it there, and hold any refund until the status reads
  `cancelled`.

---

## 7. Money

- `price` is CAD **before tax**.
- Kaissa does **not** calculate tax, shipping or fees for web orders. It stores what the website
  sends and calculates only this:

```
line_total  = round(unit_price × quantity, 2)
subtotal    = sum of line_total
grand_total = subtotal + shipping_total + tax_total
```

- **Tax:** `tax_total = round(taxable_cents × SHOP_TAX_RATE)`, rounded once on the order total.
  `taxable_cents` is the subtotal, plus shipping when `SHOP_TAX_SHIPPING` is true.
- **`channel_total`** must equal `subtotal + shipping_total + tax_total`, calculated the same way.
  Otherwise Kaissa records a `total_mismatch` error for the shop.
- **Validate before sending.** Kaissa silently turns an invalid or negative `shipping_total`,
  `tax_total` or `channel_total` into 0.
- **Handling fee: this cannot be sent to Kaissa.** Kaissa refuses to list a fee on a web channel, so
  a fee line fails as `unknown_sku`, and an order has no fee field. Putting the fee into shipping or
  tax would record the shop's money under the wrong name. **Default:** do not charge the handling fee
  online. Show "Tire handling fee charged in store" beside the price and in the cart. Ask the human
  (section 13).

Worked example: four tires at 226.46, Ontario, no shipping.

```ts
const cents = (n: number) => Math.round(n * 100)
const lines = [{ sku: 'BRID-BLIZ-1956515-91H', quantity: 4, unit_price: 226.46 }]
const subtotal = lines.reduce((s, l) => s + cents(l.unit_price) * l.quantity, 0) // 90584
const shipping = 0
const tax = Math.round((subtotal + (process.env.SHOP_TAX_SHIPPING === 'true' ? shipping : 0)) * 0.13) // 11776
const total = subtotal + shipping + tax                                          // 102360
// send: tax_total 117.76, shipping_total 0, channel_total 1023.60
```

---

## 8. Tires, installation, caching

### Fitment

Kaissa does not give the website any vehicle lookup. The website maps year, make and model to a tire
size with its own data, then calls `GET /catalog?tire_size=225/65R17`. A staggered vehicle needs two
queries, one for the front size and one for the rear.

### Installation

- **Paid service.** If `SHOP_INSTALL_SERVICE_SKU` is set, offer it as a cart line. It returns
  `stocked: false`, `available: null` and `orderable: true`, and it is never refused for stock.
  Whether the price is per tire or per set is shop policy (section 13).
- **Appointment time.** Kaissa has no field for it. Collect the preferred time on the website, put it
  in that service line's `description` (300 characters maximum, and staff see it), and include it in
  an email to `SHOP_NOTIFY_EMAIL` with the `order_number`.
- **Phone number.** Kaissa does not store it. Keep it in the website's database and include it in the
  email to the shop.

### Images

`image_url` is a public URL and may be `null`. Use a placeholder when it is.

### Caching and sync

- **Catalogue responses:** cache on the server for up to 5 minutes, for browsing only.
- **Availability:** cache for up to 30 seconds for display. **Never** use a cached value at add to
  cart or checkout.
- **Batch it.** Make one `POST /availability` per page render, with up to 200 SKUs, never one call
  per product. The budget is 120 requests per minute per key, and 300 per minute per IP.
- **`updated_since` sees only changes to the product record itself.** It does not see changes to the
  web price, the backorderable flag, whether a listing is active, or stock. If the website keeps its
  own copy of the catalogue, resync all of it at least nightly, and always read price and
  availability live.
- **If Kaissa is unreachable:** listing pages may show the last cached catalogue with a note that
  availability is being confirmed. Add to cart and checkout must refuse, because nothing is sold
  without a fresh `orderable: true`.

---

## 9. What to build

Adapt the names to this repo's conventions:

- a server-only Kaissa client module (section 6) and a types module (section 4);
- a money helper in cents (section 7);
- listing, product and cart integration (6.1–6.3);
- checkout integration with authorise, order, then capture or void (6.4);
- a pending-orders table, and a retry job for orders Kaissa has not confirmed (6.4);
- an order status job plus the customer-facing status display (6.5);
- email notifications to the shop for order exceptions, delays, cancellations and appointment
  requests;
- server endpoints for any catalogue or availability data the browser needs, one read each, with no
  generic proxy;
- tests (section 10).

---

## 10. Testing and acceptance

**Unit tests** use fixtures built from the section 4 types. Cover: a catalogue page with
`has_more`; a backorderable product; a service; unknown SKUs in availability; a `201` order; a `200`
replay; every error code in section 5; a network failure; a `429` with `Retry-After`.

**Local integration** runs against the Kaissa demo stack from section 0.

**Done means every item below was checked and passed:**

1. `GET /health` returns `ok: true`, and `GET /catalog?limit=3` with the key returns products.
2. The listing page shows only orderable products, and the badges follow section 6.1.
3. A backorderable product with `available: 0` shows Add to cart and the backorder badge.
4. A service product with `available: null` renders without errors.
5. Add to cart refuses a SKU whose `orderable` is false.
6. A test order returns `201`. Sending the identical body again returns `200` with
   `idempotent_replay: true`, and Kaissa shows one order, not two.
7. Ordering more than `available` of a non-backorderable tire returns `422`. The payment is voided
   and never captured.
8. A correctly calculated order returns no `total_mismatch` exception. A deliberately wrong
   `channel_total` on a test order returns one.
9. A wrong key returns `401`. The site shows a generic error, sends an alert, and does not crash.
10. With Kaissa stopped, checkout captures nothing, the pending order enters the retry job, and the
    order goes through once Kaissa is back.
11. The key does not appear anywhere in the built client assets. Search the build output for the
    key's value.
12. The order page shows each status after staff change it in Kaissa.

---

## 11. Diagnosing problems

- **Every call fails with `401`:** the wrong key, a revoked key, a missing scope, or a channel that
  was switched off. Check that the key has all four scopes.
- **`404 NF_ROUTE`:** read `details.known_routes`. The base URL should end in
  `/functions/v1/storefront-api` with no trailing slash.
- **A product is missing from listings:** it is not published on the web channel, or the listing is
  inactive, or it is a fee.
- **Prices look wrong:** the web price is set per listing in Kaissa. Without one, the till price
  is used.
- **Reporting to the shop's Kaissa admin:** send the `requestId`. Server errors are logged under it.

---

## 12. Where Kaissa's own `STOREFRONT_API.md` is wrong

Trust this file over that document on these points:

| That doc says | The code does |
|---|---|
| Send `customer.first_name`, `last_name`, `phone` | Stores only `customer.name` and `customer.email`. The others are dropped |
| `VAL_ORDER_UNFULFILLABLE` returns 409 | Returns **422** |
| `VAL_CHANNEL_INACTIVE` returns 403 | Returns **409** |
| `next_cursor` is at the top level | It is `page.next_cursor`, beside `page.has_more` |
| A drifted price is refused | It is accepted, with a `price_mismatch` warning |
| Server errors return `SRV_STOREFRONT` | Responses carry `SRV_001`. `SRV_STOREFRONT` exists only in Kaissa's logs |
| (not mentioned) | `stocked`, `image_url`, `page`, `unknown_skus`, `VAL_JSON`, `VAL_SIZE`, `VAL_SKU` all exist |
| (not mentioned) | A line with no `unit_price` falls back to the published web price, or to 0 if none is set |
| (not mentioned) | Availability `price` is `null` when no web price is set, even though the catalogue shows the till price |

---

## 13. Stop and ask the human

Do not guess on these:

1. Which payment provider, and whether it supports authorising first and capturing later.
2. The handling fee: charge it in store (the default), or ask for a Kaissa change so web orders can
   carry it.
3. Whether shipping is taxed (`SHOP_TAX_SHIPPING`).
4. What happens when Kaissa shows `cancelled` or `returned`: refund automatically, or flag it for
   the shop (the default).
5. The backorder badge text, and the installation service's pricing unit (per tire or per set).
6. Pickup, installation or shipping, and the shipping price rules.
7. Anything that needs a change inside Kaissa. Describe it; do not work around it in ways that
   record money under the wrong name.

If a live response ever contradicts this file, trust the response, stop, and report the difference.
