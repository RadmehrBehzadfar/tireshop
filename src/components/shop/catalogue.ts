/**
 * Catalogue reads for the storefront. Server-only — it imports the database.
 *
 * The whole tire catalogue is 154 rows. Loading it once and filtering in
 * memory is faster than six round trips of parameterised SQL, and it makes
 * exact facet counts (the count you get if you toggle *this* filter, with
 * every other filter still applied) trivial instead of six more queries. If
 * the catalogue ever grows past a few thousand SKUs, push `matches` down into
 * a WHERE clause and keep the same shape.
 *
 * ── Kaissa mode ──
 * With KAISSA_STOREFRONT_URL and KAISSA_STOREFRONT_KEY both set, the shop's
 * Kaissa system decides what is for sale. `kaissa_listings` — the nightly sync
 * of Kaissa's catalogue — becomes the gate: a tire is listed only when Kaissa
 * has an ACTIVE listing for its SKU with `orderable: true` (spec section 6.1,
 * hard rule 3), and Kaissa's web price wins over the local one. The local
 * products table still supplies everything Kaissa has no field for — tread
 * programme, UTQG, the 3D model, the copy — and a Kaissa listing with no local
 * row is rendered from the listing alone rather than being hidden.
 *
 * This is browsing data only. Nothing is sold from it: add to cart and
 * checkout re-read `orderable` live (section 8).
 *
 * ── Caching, and why there are two kinds ──
 * The home page alone asks for the catalogue four times (the page, two
 * summaries and the header's menu), and a product page asks for its tire
 * twice (metadata and body). On Supabase each ask is a network round trip,
 * so every loader here is wrapped in React `cache()`: one database read per
 * request, however many components ask. `cache()` lives exactly as long as
 * the request, which is what makes it correct on serverless — it can never
 * serve one visitor's render to another, or outlive an edit.
 *
 * Underneath that, two small module-level TTL memos (sales counts, Kaissa
 * listings) spare a warm instance from re-reading tables that change at most
 * nightly. They are per instance, so on Vercel an edit or a sync shows up
 * everywhere within the TTL; `resetCatalogueCaches()` makes it immediate on
 * the instance that made the change. Each memo holds a PROMISE, so a burst
 * of requests on a cold instance shares one query instead of each firing its
 * own, and a failed read is never remembered.
 */

import { and, eq, sql } from "drizzle-orm";
import { cache } from "react";

import { brands, db, orderLines, parseJsonArray, products, schema } from "@/db";
import { isKaissaEnabled } from "@/lib/kaissa/config";

import { loadLivePromotionBadges, type BadgeResolver, type PromotionBadge } from "./promotion-badges";

/* ─────────────────────────────────────────────────────────────── brands ──── */

/**
 * What a tire with no brand is called on the storefront (P-069).
 *
 * The UI used to print the shop's own name for any tire whose brand was
 * missing, so a Kaissa listing with a blank brand was sold as the house brand,
 * under a name the business is retiring. A house label comes ONLY from a
 * brand row marked `house`; a missing brand is simply unbranded.
 */
export const UNBRANDED_LABEL = "Unbranded";

/** The brand line for a tire: its brand's name, or the neutral label. Never the shop's name by default. */
export function brandLabel(name: string | null | undefined): string {
  const trimmed = (name ?? "").trim();
  return trimmed === "" ? UNBRANDED_LABEL : trimmed;
}

/** One badge resolver per request, shared by every loader that needs one. */
const liveBadges = cache((): Promise<BadgeResolver> => loadLivePromotionBadges());

/**
 * A module-level memo of one async read, per instance, for `ttlMs`. Concurrent
 * callers share the in-flight promise; a rejected read is dropped at once so
 * the next caller retries instead of inheriting the failure.
 */
export function ttlMemo<T>(ttlMs: number, load: () => Promise<T>): { get: () => Promise<T>; reset: () => void } {
  let entry: { at: number; value: Promise<T> } | null = null;
  return {
    get() {
      const nowMs = Date.now();
      if (entry && nowMs - entry.at < ttlMs) return entry.value;
      const value = load();
      const current = { at: nowMs, value };
      entry = current;
      value.catch(() => {
        if (entry === current) entry = null;
      });
      return value;
    },
    reset() {
      entry = null;
    },
  };
}

/* ────────────────────────────────────────────────────────────── row shape ── */

/**
 * What the last catalogue sync said about a SKU. Null in demo mode. It is a
 * snapshot, not a promise: the badge on a rendered page comes from a live
 * availability call, and this is only what to show when Kaissa cannot be
 * reached (section 8).
 */
export type ListingSnapshot = {
  sku: string;
  orderable: boolean;
  /** False for a service. Null when Kaissa does not list the SKU. */
  stocked: boolean | null;
  inStock: boolean;
  available: number | null;
  backorderable: boolean;
  syncedAt: number | null;
};

export type CatalogueTire = {
  id: number;
  sku: string;
  /** The shop's internal code, for display beside the website SKU. Kaissa mode only. */
  customSku: string | null;
  /** Kaissa's last synced listing for this SKU. Null in demo mode. */
  listing: ListingSnapshot | null;
  slug: string;
  name: string;
  line: string | null;
  brandSlug: string | null;
  /** Never null, and never the shop's own name for a tire with no brand: see brandLabel. */
  brandName: string;
  /** True only for a brand row marked as the house brand. */
  brandHouse: boolean;
  category: string;
  blurb: string | null;
  features: string[];
  priceCents: number;
  compareAtCents: number | null;
  treadPattern: "winter" | "touring" | "allterrain";
  width: number;
  aspect: number;
  rim: number;
  sizeCode: string;
  loadIndex: string | null;
  speedRating: string | null;
  utqgTreadwear: number | null;
  utqgTraction: string | null;
  utqgTemperature: string | null;
  severeSnow: boolean;
  mudSnow: boolean;
  runFlat: boolean;
  warrantyKm: number | null;
  vehicleTypes: string[];
  stock: number;
  /** Units sold across the whole order history. Drives the popularity sort. */
  sold: number;
  badge: PromotionBadge | null;
};

/* ──────────────────────────────────────────────────────────────── filters ── */

export const SORTS = [
  { key: "popular", label: "Most fitted" },
  { key: "price-asc", label: "Price, low to high" },
  { key: "price-desc", label: "Price, high to low" },
  { key: "name", label: "Name" },
] as const;

export type SortKey = (typeof SORTS)[number]["key"];

const SORT_KEYS = new Set<string>(SORTS.map((s) => s.key));

export const PRICE_BANDS = [
  { key: "under-150", label: "Under $150", minCents: 0, maxCents: 14999 },
  { key: "150-250", label: "$150 – $250", minCents: 15000, maxCents: 25000 },
  { key: "250-350", label: "$250 – $350", minCents: 25001, maxCents: 35000 },
  { key: "over-350", label: "Over $350", minCents: 35001, maxCents: Number.MAX_SAFE_INTEGER },
] as const;

export type PriceBandKey = (typeof PRICE_BANDS)[number]["key"];

export const PAGE_SIZE = 24;

export type CatalogueParams = {
  categories: string[];
  brandSlugs: string[];
  rims: number[];
  widths: number[];
  aspects: number[];
  price: PriceBandKey | null;
  severeSnow: boolean;
  inStock: boolean;
  size: string | null;
  q: string | null;
  sort: SortKey;
  page: number;
};

/** Next hands repeated params through as arrays and single ones as strings. */
export type RawSearchParams = Record<string, string | string[] | undefined>;

function list(raw: string | string[] | undefined): string[] {
  if (raw == null) return [];
  const values = Array.isArray(raw) ? raw : [raw];
  // A comma-joined value is accepted too so a hand-typed URL still works.
  return values
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

function numbers(raw: string | string[] | undefined): number[] {
  return list(raw)
    .map((value) => Number.parseInt(value, 10))
    .filter((value) => Number.isFinite(value));
}

function single(raw: string | string[] | undefined): string | null {
  const values = list(raw);
  return values[0] ?? null;
}

/* Size parsing is pure and needed in the browser too, so it lives in the
   client-safe ./size module. Imported for parseCatalogueParams below, and
   re-exported for existing server callers. */
import { normaliseSize } from "./size";
export { normaliseSize };

export function parseCatalogueParams(raw: RawSearchParams): CatalogueParams {
  const sortRaw = single(raw.sort);
  const pageRaw = Number.parseInt(single(raw.page) ?? "1", 10);
  const sizeRaw = single(raw.size);
  const priceRaw = single(raw.price);

  return {
    categories: list(raw.category),
    brandSlugs: list(raw.brand),
    rims: numbers(raw.rim),
    widths: numbers(raw.width),
    aspects: numbers(raw.aspect),
    price: PRICE_BANDS.some((band) => band.key === priceRaw)
      ? (priceRaw as PriceBandKey)
      : null,
    severeSnow: single(raw.snow) === "1",
    inStock: single(raw.stock) === "1",
    size: sizeRaw ? (normaliseSize(sizeRaw) ?? sizeRaw.toUpperCase()) : null,
    q: single(raw.q),
    sort: sortRaw != null && SORT_KEYS.has(sortRaw) ? (sortRaw as SortKey) : "popular",
    page: Number.isFinite(pageRaw) && pageRaw > 0 ? pageRaw : 1,
  };
}

/** Rebuild a query string. Used by every filter link and the pager. */
export function buildQuery(
  params: CatalogueParams,
  overrides: Partial<CatalogueParams> = {},
): string {
  const merged = { ...params, ...overrides };
  const search = new URLSearchParams();
  for (const value of merged.categories) search.append("category", value);
  for (const value of merged.brandSlugs) search.append("brand", value);
  for (const value of merged.rims) search.append("rim", String(value));
  for (const value of merged.widths) search.append("width", String(value));
  for (const value of merged.aspects) search.append("aspect", String(value));
  if (merged.price) search.set("price", merged.price);
  if (merged.severeSnow) search.set("snow", "1");
  if (merged.inStock) search.set("stock", "1");
  if (merged.size) search.set("size", merged.size);
  if (merged.q) search.set("q", merged.q);
  if (merged.sort !== "popular") search.set("sort", merged.sort);
  if (merged.page > 1) search.set("page", String(merged.page));
  const query = search.toString();
  return query ? `?${query}` : "";
}

/** Toggling a filter always resets to page 1 — page 3 of a different set is nonsense. */
export function toggleValue<T>(current: T[], value: T): T[] {
  return current.includes(value)
    ? current.filter((entry) => entry !== value)
    : [...current, value];
}

export const FILTER_DIMENSIONS = [
  "category",
  "brand",
  "rim",
  "width",
  "aspect",
  "price",
  "snow",
  "stock",
] as const;

export type FilterDimension = (typeof FILTER_DIMENSIONS)[number];

function matches(
  tire: CatalogueTire,
  params: CatalogueParams,
  /** Skip one dimension so a facet can count "what would I get if I picked this". */
  skip: FilterDimension | null = null,
): boolean {
  if (skip !== "category" && params.categories.length > 0 && !params.categories.includes(tire.category)) {
    return false;
  }
  if (
    skip !== "brand" &&
    params.brandSlugs.length > 0 &&
    (tire.brandSlug == null || !params.brandSlugs.includes(tire.brandSlug))
  ) {
    return false;
  }
  if (skip !== "rim" && params.rims.length > 0 && !params.rims.includes(tire.rim)) return false;
  if (skip !== "width" && params.widths.length > 0 && !params.widths.includes(tire.width)) {
    return false;
  }
  if (skip !== "aspect" && params.aspects.length > 0 && !params.aspects.includes(tire.aspect)) {
    return false;
  }
  if (skip !== "price" && params.price) {
    const band = PRICE_BANDS.find((entry) => entry.key === params.price);
    if (band && (tire.priceCents < band.minCents || tire.priceCents > band.maxCents)) return false;
  }
  if (skip !== "snow" && params.severeSnow && !tire.severeSnow) return false;
  if (skip !== "stock" && params.inStock && tire.stock <= 0) return false;

  // Size and free text are searches, not facets: they are never skipped.
  if (params.size && tire.sizeCode !== params.size) return false;
  if (params.q) {
    const needle = params.q.toLowerCase();
    const haystack = [
      tire.name,
      tire.line,
      tire.brandName,
      tire.sizeCode,
      tire.sku,
      tire.category,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  return true;
}

function sortTires(rows: CatalogueTire[], sort: SortKey): CatalogueTire[] {
  const sorted = [...rows];
  switch (sort) {
    case "price-asc":
      sorted.sort((a, b) => a.priceCents - b.priceCents || a.name.localeCompare(b.name));
      break;
    case "price-desc":
      sorted.sort((a, b) => b.priceCents - a.priceCents || a.name.localeCompare(b.name));
      break;
    case "name":
      sorted.sort(
        (a, b) => a.name.localeCompare(b.name) || a.rim - b.rim || a.width - b.width,
      );
      break;
    default:
      // Popularity, then in-stock ahead of backorder, then cheapest first.
      sorted.sort(
        (a, b) =>
          b.sold - a.sold ||
          Number(b.stock > 0) - Number(a.stock > 0) ||
          a.priceCents - b.priceCents,
      );
  }
  return sorted;
}

/* ─────────────────────────────────────────────────────────────── loading ── */

const POPULARITY_TTL_MS = 30_000;

/* Units sold per SKU. `sum(integer)` is bigint on Postgres; the explicit cast
   keeps it a plain number on every driver. */
const popularity = ttlMemo(POPULARITY_TTL_MS, async (): Promise<Map<string, number>> => {
  const rows = await db
    .select({
      sku: orderLines.sku,
      sold: sql<number>`cast(sum(${orderLines.qty}) as integer)`,
    })
    .from(orderLines)
    .groupBy(orderLines.sku);
  const map = new Map<string, number>();
  for (const row of rows) map.set(row.sku, Number(row.sold) || 0);
  return map;
});

function popularityBySku(): Promise<Map<string, number>> {
  return popularity.get();
}

function toTire(
  row: typeof products.$inferSelect & { brandName: string | null; brandSlug: string | null; brandHouse: boolean | null },
  sold: number,
  badge: PromotionBadge | null,
): CatalogueTire {
  return {
    id: row.id,
    sku: row.sku,
    customSku: null,
    listing: null,
    slug: row.slug,
    name: row.name,
    line: row.line,
    brandSlug: row.brandSlug,
    brandName: brandLabel(row.brandName),
    brandHouse: row.brandHouse ?? false,
    category: row.category,
    blurb: row.blurb,
    features: parseJsonArray<string>(row.features),
    priceCents: row.priceCents,
    compareAtCents: row.compareAtCents,
    treadPattern: (row.treadPattern ?? "touring") as CatalogueTire["treadPattern"],
    width: row.width ?? 0,
    aspect: row.aspect ?? 0,
    rim: row.rim ?? 0,
    sizeCode: row.sizeCode ?? "",
    loadIndex: row.loadIndex,
    speedRating: row.speedRating,
    utqgTreadwear: row.utqgTreadwear,
    utqgTraction: row.utqgTraction,
    utqgTemperature: row.utqgTemperature,
    severeSnow: row.severeSnow,
    mudSnow: row.mudSnow,
    runFlat: row.runFlat,
    warrantyKm: row.warrantyKm,
    vehicleTypes: parseJsonArray<string>(row.vehicleTypes),
    stock: row.stock,
    sold,
    badge,
  };
}

/* ───────────────────────────────────────────────────── the Kaissa overlay ── */

type ListingRow = typeof schema.kaissaListings.$inferSelect;

/**
 * Short TTL on top of the per-request cache: the sync table changes at most
 * nightly, so a warm instance need not re-read it on every request.
 */
const LISTING_TTL_MS = 10_000;

const listings = ttlMemo(LISTING_TTL_MS, async (): Promise<Map<string, ListingRow>> => {
  const rows = await db.select().from(schema.kaissaListings);
  const map = new Map<string, ListingRow>();
  // Hard rule 4: order against `sku`. A listing with none cannot be sold.
  for (const row of rows) if (row.sku) map.set(row.sku, row);
  return map;
});

/** Kaissa's last synced catalogue, keyed by website SKU. Null in demo mode. */
async function loadListings(): Promise<Map<string, ListingRow> | null> {
  if (!isKaissaEnabled()) return null;
  return listings.get();
}

/** Drop the listing memo so a sync that has just finished shows on the next render. */
export function resetListingCache(): void {
  listings.reset();
}

/**
 * Drop every module-level memo on this instance: after a catalogue sync, an
 * admin edit to products or promotions, and between tests.
 */
export function resetCatalogueCaches(): void {
  listings.reset();
  popularity.reset();
}

function snapshotOf(row: ListingRow): ListingSnapshot {
  return {
    sku: row.sku,
    orderable: row.orderable,
    stocked: row.stocked,
    inStock: row.inStock,
    available: row.available,
    backorderable: row.backorderable,
    syncedAt: row.syncedAt,
  };
}

/**
 * What the filters and the in-stock facet count as on-hand. Kaissa promises
 * `available` for a stocked listing; a service or a backorderable tire with no
 * number is simply "we can supply it", which for a facet is a set.
 */
function listingStock(row: ListingRow): number {
  if (row.available != null) return Math.max(0, Math.floor(row.available));
  if (row.stocked === false) return 4;
  return row.inStock || row.backorderable ? 4 : 0;
}

/** "225/65R17" -> the three numbers the size facets are built from. */
function parseTireSize(size: string | null): { width: number; aspect: number; rim: number } | null {
  const match = /^(\d{2,3})\s*\/\s*(\d{2,3})\s*R\s*(\d{2}(?:\.\d)?)$/i.exec((size ?? "").trim());
  if (!match) return null;
  return { width: Number(match[1]), aspect: Number(match[2]), rim: Math.round(Number(match[3])) };
}

const SEASON_CATEGORY: Record<string, string> = {
  winter: "winter",
  all_weather: "all-weather",
  "all-weather": "all-weather",
  all_season: "all-season",
  "all-season": "all-season",
  summer: "performance",
};

function seasonCategory(row: ListingRow): string {
  const season = (row.season ?? "").trim().toLowerCase();
  if (SEASON_CATEGORY[season]) return SEASON_CATEGORY[season];
  const category = (row.category ?? "").trim().toLowerCase();
  if (category.includes("terrain")) return "all-terrain";
  if (category.includes("winter")) return "winter";
  return "all-season";
}

function treadFor(category: string): CatalogueTire["treadPattern"] {
  if (category === "winter") return "winter";
  if (category === "all-terrain" || category === "highway-lt") return "allterrain";
  return "touring";
}

/**
 * A Kaissa listing the local catalogue has never heard of. The shop published
 * it on the web channel, so it is for sale; it just has no tread programme,
 * no UTQG and no copy, and the card says only what Kaissa knows.
 */
function listingToTire(row: ListingRow): CatalogueTire | null {
  const size = parseTireSize(row.tireSize);
  if (!size) return null; // Not a tire: a service, an accessory, or a fee.

  const category = seasonCategory(row);
  return {
    id: -1,
    sku: row.sku,
    customSku: row.customSku,
    listing: snapshotOf(row),
    slug: row.sku.toLowerCase(),
    name: row.name,
    line: null,
    brandSlug: null,
    // Kaissa's brand text, or "Unbranded" when the shop left it blank.
    brandName: brandLabel(row.brand),
    brandHouse: false,
    category,
    blurb: null,
    features: [],
    priceCents: row.priceCents ?? 0,
    compareAtCents: null,
    treadPattern: treadFor(category),
    width: size.width,
    aspect: size.aspect,
    rim: size.rim,
    sizeCode: `${size.width}/${size.aspect}R${size.rim}`,
    loadIndex: row.loadIndex,
    speedRating: row.speedRating,
    utqgTreadwear: null,
    utqgTraction: null,
    utqgTemperature: null,
    severeSnow: category === "winter",
    mudSnow: false,
    runFlat: false,
    warrantyKm: null,
    vehicleTypes: [],
    stock: listingStock(row),
    sold: 0,
    badge: null,
  };
}

/** Local copy plus Kaissa's price, stock and listing state. */
function withListing(tire: CatalogueTire, row: ListingRow): CatalogueTire {
  return {
    ...tire,
    customSku: row.customSku,
    listing: snapshotOf(row),
    // Section 6.2: Kaissa's published web price wins; with none, keep ours.
    priceCents: row.priceCents ?? tire.priceCents,
    compareAtCents:
      row.priceCents != null && tire.compareAtCents != null && tire.compareAtCents <= row.priceCents
        ? null
        : tire.compareAtCents,
    stock: listingStock(row),
  };
}

/**
 * Every active tire, with its brand, its sales count and its shop-window badge.
 * Once per request, however many components ask.
 */
export const loadTires = cache(async (): Promise<CatalogueTire[]> => {
  const [rows, sold, badges, listingMap] = await Promise.all([
    db
      .select({
        product: products,
        brandName: brands.name,
        brandSlug: brands.slug,
        brandHouse: brands.house,
      })
      .from(products)
      .leftJoin(brands, eq(products.brandId, brands.id))
      .where(and(eq(products.kind, "tire"), eq(products.active, true))),
    popularityBySku(),
    liveBadges(),
    loadListings(),
  ]);

  const local = rows.map((row) =>
    toTire(
      { ...row.product, brandName: row.brandName, brandSlug: row.brandSlug, brandHouse: row.brandHouse },
      sold.get(row.product.sku) ?? 0,
      badges.badgeFor({
        sku: row.product.sku,
        kind: row.product.kind,
        category: row.product.category,
        brand: row.brandSlug ?? "",
      }),
    ),
  );

  if (listingMap == null) return local;

  const out: CatalogueTire[] = [];
  const seen = new Set<string>();
  for (const tire of local) {
    const row = listingMap.get(tire.sku);
    // Hard rule 3: `orderable` alone decides whether this is for sale.
    if (!row || !row.orderable) continue;
    out.push(withListing(tire, row));
    seen.add(tire.sku);
  }
  for (const row of listingMap.values()) {
    if (!row.orderable || seen.has(row.sku)) continue;
    const synthesised = listingToTire(row);
    if (synthesised) out.push(synthesised);
  }
  return out;
});

/* ─────────────────────────────────────────────────────────────── facets ──── */

export type FacetOption<T extends string | number> = {
  value: T;
  label: string;
  count: number;
  active: boolean;
};

export type CatalogueFacets = {
  categories: FacetOption<string>[];
  brandSlugs: FacetOption<string>[];
  rims: FacetOption<number>[];
  widths: FacetOption<number>[];
  aspects: FacetOption<number>[];
  prices: FacetOption<string>[];
  severeSnowCount: number;
  inStockCount: number;
};

export type CatalogueResult = {
  params: CatalogueParams;
  rows: CatalogueTire[];
  total: number;
  /** Every active tire in the catalogue, ignoring filters. Used in empty states. */
  catalogueSize: number;
  page: number;
  pageCount: number;
  facets: CatalogueFacets;
  /** True when at least one filter or search term is set. */
  filtered: boolean;
};

function facet<T extends string | number>(
  all: CatalogueTire[],
  params: CatalogueParams,
  dimension: FilterDimension,
  valueOf: (tire: CatalogueTire) => T | null,
  labelOf: (value: T) => string,
  selected: T[],
  order?: readonly T[],
): FacetOption<T>[] {
  const counts = new Map<T, number>();
  for (const tire of all) {
    if (!matches(tire, params, dimension)) continue;
    const value = valueOf(tire);
    if (value == null) continue;
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  // Selected values stay visible at zero so a filter can always be turned off.
  for (const value of selected) if (!counts.has(value)) counts.set(value, 0);

  const values = [...counts.keys()].sort((a, b) => {
    if (order) return order.indexOf(a) - order.indexOf(b);
    if (typeof a === "number" && typeof b === "number") return a - b;
    return String(a).localeCompare(String(b));
  });

  return values.map((value) => ({
    value,
    label: labelOf(value),
    count: counts.get(value) ?? 0,
    active: selected.includes(value),
  }));
}

export async function queryCatalogue(params: CatalogueParams): Promise<CatalogueResult> {
  const all = await loadTires();

  const brandNames = new Map<string, string>();
  for (const tire of all) {
    if (tire.brandSlug && tire.brandName) brandNames.set(tire.brandSlug, tire.brandName);
  }

  const matched = all.filter((tire) => matches(tire, params));
  const sorted = sortTires(matched, params.sort);

  const pageCount = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
  const page = Math.min(params.page, pageCount);
  const start = (page - 1) * PAGE_SIZE;

  const categoryOrder = [
    "winter",
    "all-weather",
    "all-season",
    "performance",
    "all-terrain",
    "highway-lt",
  ] as const;

  const facets: CatalogueFacets = {
    categories: facet(
      all,
      params,
      "category",
      (tire) => tire.category,
      (value) =>
        ({
          winter: "Winter",
          "all-weather": "All-weather",
          "all-season": "All-season",
          performance: "Performance",
          "all-terrain": "All-terrain",
          "highway-lt": "Highway LT",
        })[value] ?? value,
      params.categories,
      categoryOrder as readonly string[],
    ),
    brandSlugs: facet(
      all,
      params,
      "brand",
      (tire) => tire.brandSlug,
      (value) => brandNames.get(value) ?? value,
      params.brandSlugs,
    ),
    rims: facet(all, params, "rim", (tire) => tire.rim, (value) => `${value}"`, params.rims),
    widths: facet(all, params, "width", (tire) => tire.width, String, params.widths),
    aspects: facet(all, params, "aspect", (tire) => tire.aspect, String, params.aspects),
    prices: PRICE_BANDS.map((band) => ({
      value: band.key as string,
      label: band.label,
      count: all.filter(
        (tire) =>
          matches(tire, params, "price") &&
          tire.priceCents >= band.minCents &&
          tire.priceCents <= band.maxCents,
      ).length,
      active: params.price === band.key,
    })),
    severeSnowCount: all.filter((tire) => matches(tire, params, "snow") && tire.severeSnow).length,
    inStockCount: all.filter((tire) => matches(tire, params, "stock") && tire.stock > 0).length,
  };

  return {
    params: { ...params, page },
    rows: sorted.slice(start, start + PAGE_SIZE),
    total: sorted.length,
    catalogueSize: all.length,
    page,
    pageCount,
    facets,
    filtered:
      params.categories.length > 0 ||
      params.brandSlugs.length > 0 ||
      params.rims.length > 0 ||
      params.widths.length > 0 ||
      params.aspects.length > 0 ||
      params.price != null ||
      params.severeSnow ||
      params.inStock ||
      params.size != null ||
      (params.q != null && params.q.length > 0),
  };
}

/* ──────────────────────────────────────────────────── single product read ── */

export type ProductDetail = CatalogueTire & {
  badges: PromotionBadge[];
  /** Same product line in other sizes, for the size switcher. */
  siblings: { sku: string; sizeCode: string; priceCents: number; stock: number }[];
  brandBlurb: string | null;
  unit: string;
};

/** One tire's page data. Cached per request: metadata and the page body share one read. */
export const loadTireBySku = cache(async (sku: string): Promise<ProductDetail | null> => {
  const [row] = await db
    .select({
      product: products,
      brandName: brands.name,
      brandSlug: brands.slug,
      brandHouse: brands.house,
      brandBlurb: brands.blurb,
    })
    .from(products)
    .leftJoin(brands, eq(products.brandId, brands.id))
    .where(and(eq(products.sku, sku), eq(products.kind, "tire")))
    .limit(1);

  const listingMap = await loadListings();
  if (listingMap != null) {
    const listing = listingMap.get(sku);
    // In Kaissa mode the shop's system decides what has a page at all. A SKU it
    // does not list, or will not sell, is a 404 rather than a dead Add to cart.
    if (!listing || !listing.orderable) return null;
    if (!row) {
      const synthesised = listingToTire(listing);
      if (!synthesised) return null;
      return { ...synthesised, badges: [], siblings: [], brandBlurb: null, unit: "per tire" };
    }
  }

  if (!row) return null;

  const [sold, badges] = await Promise.all([popularityBySku(), liveBadges()]);

  const subject = {
    sku: row.product.sku,
    kind: row.product.kind,
    category: row.product.category,
    brand: row.brandSlug ?? "",
  };

  const plain = toTire(
    { ...row.product, brandName: row.brandName, brandSlug: row.brandSlug, brandHouse: row.brandHouse },
    sold.get(row.product.sku) ?? 0,
    badges.badgeFor(subject),
  );
  const ownListing = listingMap?.get(sku);
  const base = ownListing ? withListing(plain, ownListing) : plain;

  const siblingRows = row.product.line
    ? await db
        .select({
          sku: products.sku,
          sizeCode: products.sizeCode,
          priceCents: products.priceCents,
          stock: products.stock,
          rim: products.rim,
          width: products.width,
        })
        .from(products)
        .where(
          and(
            eq(products.kind, "tire"),
            eq(products.active, true),
            eq(products.line, row.product.line),
            row.product.brandId != null ? eq(products.brandId, row.product.brandId) : undefined,
          ),
        )
    : [];

  return {
    ...base,
    badges: badges.badgesFor(subject),
    brandBlurb: row.brandBlurb,
    unit: row.product.unit,
    siblings: siblingRows
      .filter((sibling) => sibling.sizeCode != null)
      // The size switcher must not link to a page that 404s, so in Kaissa mode
      // it only offers sizes Kaissa will actually sell.
      .filter((sibling) => listingMap == null || listingMap.get(sibling.sku)?.orderable === true)
      .sort((a, b) => (a.rim ?? 0) - (b.rim ?? 0) || (a.width ?? 0) - (b.width ?? 0))
      .map((sibling) => {
        const listing = listingMap?.get(sibling.sku);
        return {
          sku: sibling.sku,
          sizeCode: sibling.sizeCode as string,
          priceCents: listing?.priceCents ?? sibling.priceCents,
          stock: listing ? listingStock(listing) : sibling.stock,
        };
      }),
  };
});

/* ─────────────────────────────────────────────────────────────── services ── */

export type ServiceRow = {
  id: number;
  sku: string;
  slug: string;
  name: string;
  category: string;
  blurb: string | null;
  features: string[];
  priceCents: number;
  unit: string;
  /**
   * Can this be booked online right now? In Kaissa mode a service the shop has
   * not published on the web channel is still described here — we do the work —
   * but it cannot go in a cart, because Kaissa would refuse the order line.
   */
  sellableOnline: boolean;
};

/** Every active service, priced for the web. Cached per request. */
export const loadServices = cache(async (): Promise<ServiceRow[]> => {
  const [rows, listingMap] = await Promise.all([
    db
      .select({
        id: products.id,
        sku: products.sku,
        slug: products.slug,
        name: products.name,
        category: products.category,
        blurb: products.blurb,
        features: products.features,
        priceCents: products.priceCents,
        unit: products.unit,
      })
      .from(products)
      .where(and(eq(products.kind, "service"), eq(products.active, true))),
    loadListings(),
  ]);

  return rows.map((row) => {
    const listing = listingMap?.get(row.sku);
    return {
      ...row,
      features: parseJsonArray<string>(row.features),
      priceCents: listing?.priceCents ?? row.priceCents,
      sellableOnline: listingMap == null || listing?.orderable === true,
    };
  });
});

export async function loadServiceBySku(sku: string): Promise<ServiceRow | null> {
  const services = await loadServices();
  return services.find((service) => service.sku === sku) ?? null;
}
