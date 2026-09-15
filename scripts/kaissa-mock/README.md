# Stand-in Kaissa storefront API (`kaissa-mock`)

**This is not Kaissa.** It is a local imitation of Kaissa's storefront API
1.0.0, so the website can be developed and acceptance-checked on a machine that
cannot run the real Kaissa stack. It follows
`docs/KAISSA_STOREFRONT_INTEGRATION.md` sections 3, 4, 5 and 12: the envelope,
error bodies, headers, status codes, limits and quirks. Where that document is
silent, the stand-in makes a choice, and every choice is listed below. **If real
Kaissa ever behaves differently, Kaissa is right.** Fix this stand-in, not the
website.

Plain Node ESM, `node:http` only, no dependencies. All state is in memory and
resets when the process restarts.

## Run it

```bash
npm run kaissa:mock            # node scripts/kaissa-mock/server.mjs
npm run kaissa:mock:selftest   # node scripts/kaissa-mock/selftest.mjs
```

Then point the website at it in `.env.local`, and restart `next dev`:

```
KAISSA_STOREFRONT_URL=http://127.0.0.1:54321/functions/v1/storefront-api
KAISSA_STOREFRONT_KEY=mock-key-all-scopes
```

Use `127.0.0.1`, not `localhost`. The stand-in listens on IPv4 loopback only,
and `localhost` can resolve to `::1` first.

| Env | Default | Meaning |
|---|---|---|
| `KAISSA_MOCK_PORT` | `54321` | Port. `0` picks a free one (the selftest does this) |
| `KAISSA_MOCK_RATE_PER_MIN` | `120` | Requests per key per fixed 60 s window |
| `KAISSA_MOCK_IP_RATE_PER_MIN` | `300` | Requests per IP, all keys combined |
| `KAISSA_MOCK_REJECTED_PER_MIN` | `20` | Rejected keys per IP before `429` |
| `KAISSA_MOCK_QUIET` | unset | `1` turns off the per-request log line |

The log line shows method, path, status, error code and `requestId`. It never
shows the `Authorization` header.

### Selftest

`selftest.mjs` starts `server.mjs` as a child process on a free port (default
rate limits), checks every behaviour on this page with raw `fetch`, prints
`PASS` or `FAIL` per check and a total, and exits non-zero if anything failed.
It always stops the child. It never touches the website or its database. Run it
after any change to this stand-in.

## Keys

These keys exist only in this stand-in. Never put one anywhere real.

| Key | Scopes |
|---|---|
| `mock-key-all-scopes` | `catalog:read`, `inventory:read`, `orders:write`, `orders:read` |
| `mock-key-read-only` | `catalog:read`, `inventory:read` |
| `mock-key-no-orders-read` | `catalog:read`, `inventory:read`, `orders:write` |

## Storefront routes

Base: `http://127.0.0.1:54321/functions/v1/storefront-api`

| Route | Key | Notes |
|---|---|---|
| `GET /`, `GET /health` | none | `{ ok: true }` in the envelope |
| `GET /diagnostics` | none | `origin: null` and a "CORS does not apply" message without an `Origin` header |
| `GET /catalog` | `catalog:read` | `limit` 1–100 (default 25, larger clamped, `0`/junk → `400 VAL_LIMIT`), opaque `cursor` (junk → `400 VAL_CURSOR`), `q`, case-insensitive exact `category` `brand` `tire_size` `season` `load_index` `speed_rating`, `updated_since` (junk → `400 VAL_UPDATED_SINCE`), `in_stock` |
| `GET /catalog/:sku` | `catalog:read` | Website SKU first, then `custom_sku`. `404 NF_SKU` |
| `POST /availability` | `inventory:read` | 1–200 SKUs, body ≤ 32 KB |
| `POST /orders` | `orders:write` | Body ≤ 256 KB. Order of checks below |
| `GET /orders/:external_order_id` | `orders:read` | `404 NF_ORDER` |

Anything else under the base returns `404 NF_ROUTE` with `details.known_routes`.
A path outside the base returns a gateway-style `404` with no Kaissa envelope,
which is what a wrong `KAISSA_STOREFRONT_URL` looks like.

Every storefront response carries `X-Request-Id`, `X-Api-Version: 1.0.0`,
`Content-Type: application/json` and `Cache-Control: no-store`. Once a key has
verified, it also carries `X-RateLimit-Limit` and `X-RateLimit-Window-Seconds`.
A `429` carries `Retry-After`.

### `POST /orders`, in order

1. Body over 256 KB → `413 VAL_SIZE`. Not JSON, or not an object → `400 VAL_JSON`.
2. `external_order_id` missing, blank or over 120 characters → `400 VAL_EXTERNAL_ORDER_ID`.
3. **Idempotency.** An existing order with that id → `200`, `idempotent_replay: true`, whatever the body or stock
   now says. Without `orders:read` the replay's `order` has only `id`, `external_order_id`, `order_number` and
   `status`, and there is **no `exceptions` field at all**.
4. **Shape.** `lines` missing, empty or over 100 → `400 VAL_ORDER_LINES` with `details.lines: []`. A line with
   no SKU, a quantity that is not a positive integer, or a negative or non-numeric `unit_price` →
   `400 VAL_ORDER_LINES` with `details.lines[] = { index, sku?, reason }`.
5. **Channel.** Switched off mid-request → `409 VAL_CHANNEL_INACTIVE`.
6. **Pre-flight.** Quantities are summed per SKU. Unknown SKU, or more than `available` of a stocked
   non-backorderable listing → `422 VAL_ORDER_UNFULFILLABLE` with
   `details.lines[] = { sku, reason, requested?, available? }`. Services and backorderable listings are never
   refused for stock.
7. **Ingest** → `201`, status `received`, `idempotent_replay: false`. Recorded, never refused:
   `price_mismatch` (warning) when `unit_price` differs from the published web price; `oversell` (error) when
   stock fell between pre-flight and ingest; `total_mismatch` (error) when `channel_total` is more than half a
   cent from `subtotal + shipping_total + tax_total`.

Also: `line_total = round(unit_price × quantity, 2)` in exact decimal. A line with no `unit_price` uses the web
price, or 0 when none is set. A negative or non-numeric `shipping_total`, `tax_total` or `channel_total` silently
becomes 0. Customer `name` and `email` are trimmed and cut to 200 and 320 characters; `first_name`, `last_name`
and `phone` are dropped. A line `description` is cut to 300. An unparseable `placed_at` becomes now.
`order_number` is `OC-WEB-` plus the first 24 characters of `external_order_id`.

## Fixtures

The catalogue is built from `src/db/seed-data/tires.json` and `services.json`, so every website SKU in the
demo database has a listing. Web price = the seed `priceCents` in dollars, `available` = the seed `stock`.
Tires are stocked and not backorderable; services are `stocked: false`. Brands come from `brands.json`.
Product names add the size and load/speed index, as a till would (`Torch W-1 Winter 225/65R17 102H`).

| SKU | What it is for |
|---|---|
| `BRL-CF-2356018` | Backorderable tire, `available: 0`, `in_stock: false`, `orderable: true`: backorder badge and Add to cart |
| `KSL-VEC-2454518` | Stocked, not backorderable, `available: 0`, `orderable: false`: Add to cart must refuse |
| `HLD-KVA-2555520` | Stocked, not backorderable, `available: 2`: "Only 2 left", and the `422` when ordering 3 |
| `SVC-MOUNT-BALANCE` | Mount and balance: `stocked: false`, `available: null`, `in_stock: true`, `orderable: true` |
| sku `null`, custom_sku `ACC-VCAP-4` | "Valve cap set, black, 4 pack": listed with `sku: null` (skip it); `GET /catalog/ACC-VCAP-4` finds it |
| `TRC-A3-2256517` | No web price: catalogue `price` is the till price, $10 above the demo price; availability `price` is `null` |
| `TRC-W1-2256517` | Web price (the demo price) is $20 below the till price, so the catalogue shows the web price. The only listing with an `image_url`, served by the stand-in |
| `ZTK-SNL-1856515` | Its `custom_sku` is `TRC-W1-1856515`, another listing's website SKU: `GET /catalog/TRC-W1-1856515` must return the Torch tire |
| `FEE-ON-TIRE-RECYCLE` | Ontario tire stewardship fee. Never listed: `404 NF_SKU`, `known: false`, `unknown_sku` on orders |

Other seed tires at stock 0 (`VNT-AGTR-2454518`) or 1–4 behave by the same rules. `SVC-TORQUE-RECHECK` and
`SVC-AFTERHOURS-DROPOFF` have a web price of `0`.

Stock model: `available = max(0, on hand − quantity held by accepted orders)`. `in_stock` is `available > 0`
for stocked listings and always `true` for services. `orderable` is `true` for services and backorderable
listings, otherwise `available > 0`.

## Control endpoints (`/__mock`, not part of Kaissa)

Loopback callers only, no key, plain JSON bodies. Every response says `"standIn": "kaissa-mock"`.

| Route | Body | Effect |
|---|---|---|
| `POST /__mock/reset` | | Back to the start: catalogue, orders, channel, outage, limits, windows, clock |
| `GET /__mock/state` | | Channel, outage, limits, clock, API version, every listing's stock and prices, order count |
| `GET /__mock/orders` | | Every order, full shape, with its exceptions |
| `POST /__mock/orders/:external_order_id/status` | `{ "status" }` | Kaissa's transitions only: `received → accepted → fulfilled → returned`, `received`/`accepted` → `cancelled`. Anything else is `409` |
| `POST /__mock/channel` | `{ "active", "midRequest"? }` | Switch the channel. Off → every key gets `401 AUTH_002`. `{ "active": false, "midRequest": true }` lets the next `POST /orders` verify, then turns the channel off inside it → `409 VAL_CHANNEL_INACTIVE` |
| `POST /__mock/stock` | `{ "sku", "available", "afterPreflight"?, "beforePreflight"? }` | Set `available` for a stocked listing (by website SKU or `custom_sku`). `afterPreflight: true` applies it between the next order's pre-flight and ingest, to force an `oversell`. `beforePreflight: true` applies it at the start of the next order, before its pre-flight, to force a `422 VAL_ORDER_UNFULFILLABLE` race after the website's own availability check passed |
| `POST /__mock/outage` | `{ "mode", "route"?, "count"?, "retryAfterSeconds"? }` | `down` destroys the socket (network failure), `hang` never answers (timeout), `500` → `SRV_001`, `503` → `SRV_CONFIG`, `429` → `RATE_001` with `Retry-After` (default 2), `lose-response` does the work then drops the socket, `up` ends it. `route` limits it to one route, e.g. `"POST /orders"`. `count` ends it after that many hits |
| `POST /__mock/price` | `{ "sku", "webPrice" }` | Web price in dollars, or `null` to clear it. Does not move `updated_at` |
| `POST /__mock/listing` | `{ "sku", "active"?, "backorderable"? }` | Listing flags. Does not move `updated_at` |
| `POST /__mock/product` | `{ "sku", "name"?, "tillPrice"? }` | Product record. Moves `updated_at` to now. The name is stored verbatim, markup included, to test hard rule 9 (render Kaissa text as text) |
| `POST /__mock/limits` | `{ "perKey"?, "perIp"?, "rejectedPerIp"? }` | Change the rate limits and clear every window |
| `POST /__mock/clock` | `{ "advanceSeconds" }` | Move the stand-in's clock forward, e.g. 60 to start a new rate window |
| `POST /__mock/api` | `{ "api_version"?, "deprecated_after"? }` | Change the envelope's `api_version` / `deprecated_after` and `X-Api-Version`, to test hard rule 10 |

Examples for the section 10 acceptance checks:

```bash
M=http://127.0.0.1:54321/__mock
curl -s -X POST $M/outage -d '{"mode":"down","route":"POST /orders"}'   # check 10: availability works, the order POST fails
curl -s -X POST $M/outage -d '{"mode":"up"}'
curl -s -X POST $M/orders/web-10421/status -d '{"status":"accepted"}'   # check 12
```

## Stand-in choices

The spec does not say, so the stand-in decided. Treat each as a guess.

- Routing comes before authentication: an unknown path gets `404 NF_ROUTE` with or without a key. A wrong
  method on a known path is also `NF_ROUTE`. `OPTIONS` gets `204`.
- A request from an IP that already has 20 rejected keys in the window gets `429` **before** its key is
  checked, so a correct key from that IP is refused too until the window ends. A missing scope or an inactive
  channel counts as a rejected key. That `429` has no `X-RateLimit-*` headers.
- Windows are aligned to the clock minute. The per-key count is checked before the per-IP count, and a request
  refused per key does not count against the IP. `/health` and `/diagnostics` count against nothing. The IP is
  the first `X-Forwarded-For` entry, else the socket address.
- `X-RateLimit-Limit` is the per-key limit, even on a per-IP `429`.
- Outage modes `500`, `503`, `429` and `lose-response` hit keyed routes only; `/health` stays up. `503` fires
  before the key check, `429` and `500` after it. `down` and `hang` hit everything under the base.
- `class` is the code's prefix up to and including the first underscore (`VAL_`). `userMessage` texts are the
  stand-in's own. Only `NF_ROUTE`, `VAL_ORDER_LINES` and `VAL_ORDER_UNFULFILLABLE` carry `details`.
- `VAL_ORDER_LINES` reasons: `line_must_be_object`, `sku_required`, `quantity_must_be_positive_integer`,
  `unit_price_must_be_non_negative`. One entry per bad line, first failure only.
- Amounts in requests must be JSON numbers; a numeric string counts as non-numeric. A quantity must be a JSON
  integer.
- SKUs match exactly, case-sensitive, after trimming. Availability and orders match the website SKU only;
  only `GET /catalog/:sku` falls back to `custom_sku`.
- `POST /availability`: the 200 limit is checked on the array as sent, before duplicates are removed. Any
  entry that is not a non-empty string is `400 VAL_SKUS`. Unknown rows have no `price` field.
- `in_stock=true` keeps only stocked, non-backorderable listings with `available > 0`. Any other value is
  ignored.
- `q` is a plain substring: `%` and `_` are not wildcards. `updated_since` accepts anything `Date.parse` does
  and keeps products with `updated_at >=` that time. Names sort by UTF-16 code unit (a `C` collation).
- The channel check (`409`) sits after the shape checks and before pre-flight.
- `price_mismatch` is raised per line, only when a web price is published. With no web price there is nothing
  to compare, so nothing is raised.
- A line with no `description` gets the product name. Stored money is rounded half away from zero to the cent;
  the half-cent `total_mismatch` test uses the unrounded `channel_total`.
- `returned` does not put stock back. `fulfilled` takes the quantity off the shelf; `cancelled` releases a hold.
- `channel` is the channel code, `WEB`. Timestamps are `toISOString()` UTC.
- Tire `tire_size` never has an `LT` prefix, so fitment queries match. The product name and
  `attributes.tire_class: "light_truck"` carry it.
