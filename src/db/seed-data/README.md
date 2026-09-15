# Seed data

Demo catalogue for Fahrenheit Tire. Five JSON files, hand-authored, consumed by
the drizzle seed script. Every file is a plain top-level array.

| File | Type | Rows |
|---|---|---|
| `brands.json` | `Brand[]` | 7 |
| `tires.json` | `Tire[]` | 154 |
| `services.json` | `Service[]` | 14 |
| `fitment.json` | `Fitment[]` | 88 |
| `customers.json` | `DemoCustomer[]` | 10 |

**Every brand in here is fictional.** No real manufacturer name, mark or
patented technology name appears anywhere in this directory — that is a hard
brand rule, not a preference. `Torch` is the Fahrenheit house line and is the
only entry with `house: true`.

---

## Demo logins

Every account uses the password **`demo1234`**.

| Email | Name | Role | City |
|---|---|---|---|
| `owner@fahrenheittire.ca` | Sal Vitale | `owner` | Markham |
| `staff@fahrenheittire.ca` | Priya Raman | `staff` | Markham |
| `amara.osei@example.ca` | Amara Osei | `customer` | Scarborough |
| `dmytro.kovalenko@example.ca` | Dmytro Kovalenko | `customer` | Richmond Hill |
| `jenn.tremblay@example.ca` | Jenn Tremblay | `customer` | North York |
| `raj.sandhu@example.ca` | Raj Sandhu | `customer` | Vaughan |
| `wei.chen@example.ca` | Wei Chen | `customer` | Unionville |
| `mike.doucette@example.ca` | Mike Doucette | `customer` | Pickering |
| `fatima.haddad@example.ca` | Fatima Haddad | `customer` | Ajax |
| `laura.mccutcheon@example.ca` | Laura McCutcheon | `customer` | Markham |

Phone numbers all sit in the reserved `555-01xx` fictional block.

---

## Money

Every monetary value is an **integer of cents, CAD**, and its key ends in
`Cents`. There are no floats in this directory. Prices are the **pre-tax retail
price of one tire** or one unit of a service — Ontario HST (13%) and the
per-tire recycling/eco fee are itemised at checkout, not baked in here.

`costCents` is landed cost and runs at 59–66% of retail depending on brand tier
(budget lines carry the thinnest margin, premium the fattest). It is staff-only
data: never render it on a customer-facing surface.

`compareAtCents` is the was-price. It is set on 51 of 154 SKUs (33%) — those are
the ones on promotion — and `null` on the rest. When it is set it is always
greater than `priceCents`.

---

## `brands.json`

```ts
{ id: string; name: string; house: boolean; blurb: string }
```

Positioned across the price ladder, cheapest first:

| `id` | Name | Tier | Range |
|---|---|---|---|
| `zentek` | Zentek | budget | economy all-season and winter |
| `torch` | Torch | value → mid (**house**) | every category |
| `kestrel` | Kestrel | mid | grand touring, summer performance |
| `sawtooth` | Sawtooth | mid-premium | light truck only: winter, A/T, highway LT |
| `boreal` | Boreal | premium | winter and all-weather, crossover-focused |
| `halden` | Halden | premium | V-rated winter and all-weather |
| `vantis` | Vantis | top | grand touring, run-flat, UHP summer |

---

## `tires.json`

```ts
{
  sku: string;                 // BRAND-LINE-SIZE, uppercase, unique
  brandId: string;             // -> brands.json id
  line: string;                // "W-1 Winter"
  name: string;                // "<brand name> <line>"
  category: "winter" | "all-season" | "all-weather"
          | "performance" | "all-terrain" | "highway-lt";
  treadPattern: "winter" | "touring" | "allterrain";  // drives the 3D model
  width: number; aspect: number; rim: number;         // 225 / 65 / 17
  loadIndex: string;           // "102", or "121/118" on LT-metric duals
  speedRating: string;         // single uppercase letter
  utqgTreadwear: number | null;
  utqgTraction: "AA" | "A" | "B" | "C" | null;
  utqgTemperature: "A" | "B" | "C" | null;
  severeSnow: boolean;         // 3PMSF
  mudSnow: boolean;            // M+S
  runFlat: boolean;
  warrantyKm: number;
  priceCents: number;
  compareAtCents: number | null;
  costCents: number;
  stock: number;
  vehicleTypes: ("passenger" | "suv" | "truck" | "van")[];
  blurb: string;               // one trade-honest sentence
  features: string[];          // 3–4 short factual bullets
}
```

### Rules the data actually follows

**`treadPattern` maps the SKU onto the three programmes in `tire-model.js`:**

| category | treadPattern |
|---|---|
| `winter` | `winter` |
| `all-season`, `all-weather`, `performance`, `highway-lt` | `touring` |
| `all-terrain` | `allterrain` |

**3PMSF (`severeSnow`)** — true on every `winter` and every `all-weather` SKU,
false on every `all-season` and `performance` SKU. All-terrain is split, which
mirrors the real market: the P-metric `Ridgecut AT` and the `Torch X-2` are
3PMSF rated, the Load Range E `Ridgecut AT LT` is M+S only.

**M+S (`mudSnow`)** — true on winter, all-weather, all-season, all-terrain and
highway-LT. False on `performance` only, because those are summer tires.

**UTQG** — winter tires do not carry a UTQG grade, so all three fields are
`null` on every winter SKU. LT-metric sizes are also exempt, so the two LT lines
(`Ridgecut AT LT`, `Freightline HT`) are `null` as well. Everything else carries
a full treadwear / traction / temperature grade.

**Load index and speed rating** are the correct published values for the size.
Where a size has both a standard-load and an extra-load rating the data uses one
of the two — e.g. `225/45R17` is `91` SL on the Torch S-2 and `94` XL on the
Halden Vinter HP. LT-metric sizes carry the dual single/dual rating as a string
(`"121/118"`) with a Load Range E speed symbol (`S` or `R`).

**LT-metric** sizes are identifiable by the `/` in `loadIndex`. Render them with
the `LT` prefix: `LT265/70R17 121/118S`.

**Prices** are 2026 GTA retail per tire, pre-tax, and correlate with rim
diameter, brand tier and category. Within any one size the tier ordering always
holds (Zentek < Torch < Kestrel/Sawtooth < Boreal/Halden < Vantis), and within
any one product line price rises monotonically with rim diameter.

**Stock** is deliberately uneven: 3 SKUs are at `0` (out of stock), 5 sit at 1–3
(low), the rest run 4–44. Cheap, high-volume sizes carry the deepest stock.

### Distribution

| Category | SKUs |
|---|---|
| winter | 42 |
| all-season | 40 |
| all-weather | 25 |
| performance | 18 |
| all-terrain | 17 |
| highway-lt | 12 |

Weighted for Canada: winter is the largest single group and all-weather is
oversized relative to a US catalogue. 21 product lines across 49 distinct sizes,
15" through 20" rim diameter. Prices run $104.95 to $499.95 per tire, pre-tax.

---

## `services.json`

```ts
{
  sku: string;
  name: string;
  kind: "storage" | "install" | "labour";
  priceCents: number;          // 0 is valid — two services are genuinely free
  unit: "per season" | "per tire" | "per vehicle";
  blurb: string;
  features: string[];
}
```

`SVC-STORAGE-SEASON` and `SVC-STORAGE-CHANGEOVER` are the recurring-revenue
products and should lead any services surface. `SVC-TORQUE-RECHECK` and
`SVC-AFTERHOURS-DROPOFF` are priced at `0` on purpose — the shop does not charge
for them, and a `$0.00` line rendering correctly is part of the demo.

Note the unit when totalling: `per tire` services multiply by wheel count,
`per season` and `per vehicle` do not.

---

## `fitment.json`

```ts
{
  year: number;                // 2012–2026
  make: string;
  model: string;
  trim: string;
  sizes: { width: number; aspect: number; rim: number;
           position: "all" | "front" | "rear" }[];
}
```

88 rows across 29 models, weighted to what actually drives around the GTA. Where
a model offers two wheel sizes across trims they are separate rows (2019 Honda
CR-V `LX` on 235/65R17 vs `EX` on 235/60R18). The 2021 BMW 330i xDrive runs a
**staggered** set and is the one row with `front` / `rear` positions rather than
`all` — the fitment UI has to handle it.

Every size in this file is stocked by at least one SKU in `tires.json`, so a
fitment search never dead-ends on the demo data. A validation pass asserts this.

---

## `customers.json`

```ts
{
  email: string;
  name: string;
  password: string;            // always "demo1234"
  role: "customer" | "staff" | "owner";
  phone: string;
  city: string;
}
```

Passwords are plaintext here because this is seed input — the seed script is
responsible for hashing them before they reach the database. Never read this
field at runtime.

---

## Changing the data

These are the checked-in source of truth — edit the JSON directly, and keep the
invariants above intact when you do. They were validated on the way in against:
SKU uniqueness, `treadPattern` ∈ the three model programmes,
`treadPattern`/`category` agreement, load index against a published SL/XL table
per size, 3PMSF and M+S rules, UTQG presence rules, cost ratio bounds, tier and
rim price monotonicity, promo share, that no real manufacturer name appears
anywhere, and that every fitment size resolves to at least one in-catalogue SKU.
