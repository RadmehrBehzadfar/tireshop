import "server-only";

/**
 * Pulls Kaissa's catalogue into the website (spec section 8).
 *
 * Two copies come out of one pass:
 *
 *   kaissa_listings  Kaissa's own row, near enough verbatim. The storefront
 *                    joins against it to know which products exist on the web
 *                    channel at all.
 *   products         the website's mirror, so the existing listing pages,
 *                    filters, fitment search and promotion engine keep working
 *                    unchanged against one product table.
 *
 * Nothing is ever sold from either copy. Add to cart and checkout re-read
 * availability live (hard rule 3), because `updated_since` cannot see a price,
 * a stock level, a backorderable flag or a listing being switched off. That is
 * also why this is a FULL resync every time and why it runs at least nightly:
 * an incremental pass would miss exactly the fields that matter.
 *
 * What the website owns stays the website's. A sync writes only the fields
 * Kaissa is authoritative for — name, brand, category, size, price, kind —
 * and never touches the enrichment written here: blurb, features, the UTQG
 * grades, severe-snow / mud-snow / run-flat, warranty, compare-at price, or
 * the tread programme once one has been chosen.
 *
 * Products Kaissa stops returning are marked not orderable. Nothing is ever
 * deleted: an order line, a storage contract or an appointment may still point
 * at it. Demo products with no Kaissa listing are left alone entirely — in
 * Kaissa mode the storefront simply does not show them.
 *
 * ── DELISTING IS THE DANGEROUS PART ─────────────────────────────────────────
 * "Not seen in this pass" means "not on sale" only if the pass saw EVERYTHING.
 * So a pass delists nothing unless it read the whole catalogue to its last
 * page: a failed page, a cursor that never ends (TRUNCATED), running out of
 * time (TIME_BUDGET) or a second run already in progress (ALREADY_RUNNING)
 * all record a failure and leave every listing as it was (P-071). And a pass
 * only delists rows last written BEFORE it started, so even two overlapping
 * passes cannot take each other's products off sale (P-070); overlap is
 * refused anyway, under a transaction-scoped advisory lock.
 *
 * Stock is Kaissa's number, mirrored. Every change the sync makes to
 * products.stock is written to inventory_movements as a `sync` movement in
 * the same transaction, so the ledger still sums to the column (P-084).
 * ────────────────────────────────────────────────────────────────────────────
 */

import { and, desc, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";

import { affected, db, schema, type Tx } from "@/db";
import { JOBS } from "@/lib/jobs/schedule";
import { log } from "@/lib/platform/log";

import { fetchCatalogPage, KaissaError, logKaissaFailure, worstCaseCallMs } from "./client";
import { isKaissaEnabled } from "./config";
import { centsFromKaissa } from "./money";
import { notifyKaissaAuthFailure } from "./notify";
import type { Product } from "./types";
import { KAISSA_LIMITS } from "./types";

const { brands, inventoryMovements, kaissaListings, kaissaSyncRuns, products } = schema;

/** More pages than the shop could plausibly list; a guard against a cursor that never ends. */
const MAX_PAGES = 500;
/** VAL_CURSOR / VAL_LIMIT means start the listing again. Once is a hiccup, twice is a bug. */
const MAX_RESTARTS = 1;
/** Background work, so longer waits than a shopper would sit through. */
const DEFAULT_ATTEMPTS = 4;
/**
 * A `running` sync row older than this belongs to a run that was killed. It is
 * marked failed at the start of the next run instead of reading "running"
 * forever (P-024).
 *
 * It is the job's own time limit, taken from the schedule table so the two
 * notions of "certainly dead" cannot drift apart. The platform kills the
 * function maxDuration after it STARTED, and the sync row is written after
 * that, so a row this old is always dead. The job lease (lib/jobs/run) frees
 * the job a little later still (limit plus grace); a run let through by the
 * lease therefore never finds a dead sync row that still reads as live.
 *
 * The converse — a row this old is never still ALIVE — is made true by the
 * pass itself, not only by the platform's kill: the owner's "sync now" button
 * runs inside an admin function whose limit this module does not set. Each
 * page is fetched with only as many attempts as can finish before
 * startedAt + SYNC_STALE_MS - PAGE_WRITE_MARGIN_MS (pageAttempts), and the
 * pass stops at its deadline, so a live pass never outlives the stale mark.
 */
export const SYNC_STALE_MS = JOBS["kaissa-catalog-sync"].maxDurationSeconds * 1000;
/** Time kept back for writing a page and finishing the run row. */
const PAGE_WRITE_MARGIN_MS = 20_000;

/**
 * How many attempts the next page may use so that, if every one times out,
 * the pass still ends before `hardStop`. Zero means not even one fits.
 */
export function pageAttempts(wanted: number, now: number, hardStop: number): number {
  for (let n = wanted; n >= 1; n--) {
    if (now + worstCaseCallMs(n) <= hardStop) return n;
  }
  return 0;
}
/** Serialises "is a sync running? then start one". Any constant; this names it. */
const SYNC_LOCK = sql`hashtext('kaissa_catalog_sync')`;

export type SyncCatalogResult = {
  /** Null when the run was refused before it started (ALREADY_RUNNING). */
  runId: number | null;
  status: "ok" | "failed";
  seen: number;
  upserted: number;
  deactivated: number;
  errorCode: string | null;
  requestId: string | null;
};

/* ────────────────────────────────────────────────────────────────────────────
   Kaissa's vocabulary to ours
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Two of the website's six categories describe how a tire is BUILT, not what
 * season it is for: all-terrain and highway-LT. A Sawtooth Ridgecut AT is an
 * all-terrain tire that is also 3PMSF-rated, so Kaissa gives it
 * `season: all_weather` AND `subcategory: All-terrain`, and both are true.
 * Season therefore cannot decide first, or every all-terrain and highway tire
 * files itself under a season and the website's All-terrain tab shows nothing.
 *
 * The order is: the shop's own words first, but only for the two build
 * categories a season can never express; then season; then the remaining
 * words; then all-season.
 *
 *   winter       -> winter
 *   all_weather  -> all-weather        (3PMSF-rated year-round tire)
 *   all_season   -> all-season
 *   summer       -> performance        (the website has no "summer" category;
 *                                       performance is where summer tires live)
 *
 * Anything still unrecognised becomes all-season, which is the least wrong
 * default: it is the broadest category and it never claims a winter rating the
 * tire may not have.
 */
const SEASON_CATEGORY: Record<string, string> = {
  winter: "winter",
  all_weather: "all-weather",
  "all-weather": "all-weather",
  allweather: "all-weather",
  all_season: "all-season",
  "all-season": "all-season",
  allseason: "all-season",
  summer: "performance",
};

/**
 * How a tire is built. These beat season, because a tire can be both and only
 * these two carry information a season does not. Read from the shop's own
 * category words, never from the product name: "Nordic Blizzard AT-W" would
 * otherwise drag a winter tire into all-terrain on the letters "AT".
 */
const BUILD_CATEGORY: ReadonlyArray<{ match: RegExp; category: string }> = [
  { match: /all[\s_-]?terrain|off[\s_-]?road|rugged/i, category: "all-terrain" },
  { match: /highway|light[\s_-]?truck|commercial/i, category: "highway-lt" },
];

const KEYWORD_CATEGORY: ReadonlyArray<{ match: RegExp; category: string }> = [
  { match: /all[\s_-]?terrain|\bat\b|off[\s_-]?road|rugged/i, category: "all-terrain" },
  { match: /highway|\bh[\s_-]?t\b|light[\s_-]?truck|\blt\b|commercial/i, category: "highway-lt" },
  { match: /performance|\bsummer\b|ultra|sport|track/i, category: "performance" },
  { match: /all[\s_-]?weather/i, category: "all-weather" },
  { match: /winter|snow|ice|nordic/i, category: "winter" },
  { match: /all[\s_-]?season|touring|grand[\s_-]?touring/i, category: "all-season" },
];

function tireCategory(product: Product): string {
  /* The shop's own category words, minus the name: a build category the shop
     has actually typed beats a season the tire also happens to have. */
  const shopWords = [product.attributes?.tire_class, product.category, product.subcategory]
    .filter((value): value is string => typeof value === "string" && value.trim() !== "")
    .join(" ");
  for (const { match, category } of BUILD_CATEGORY) {
    if (match.test(shopWords)) return category;
  }

  const season = (product.season ?? product.attributes?.season ?? "").trim().toLowerCase();
  const bySeason = SEASON_CATEGORY[season];
  if (bySeason) return bySeason;

  const haystack = [product.attributes?.tire_class, product.category, product.subcategory, product.name]
    .filter((value): value is string => typeof value === "string" && value.trim() !== "")
    .join(" ");
  for (const { match, category } of KEYWORD_CATEGORY) {
    if (match.test(haystack)) return category;
  }
  return "all-season";
}

/** Services carry one of the website's three service kinds. Anything unrecognised is labour. */
function serviceCategory(product: Product): string {
  const haystack = [product.category, product.subcategory, product.name]
    .filter((value): value is string => typeof value === "string")
    .join(" ");
  if (/storage|store|rack|seasonal/i.test(haystack)) return "storage";
  if (/install|mount|balanc|fit|changeover|swap|tpms/i.test(haystack)) return "install";
  return "labour";
}

/**
 * The client's decision: an install service is priced per tire unless the
 * Kaissa listing says otherwise. `unit_of_measure` is the only place Kaissa
 * can say otherwise.
 */
function unitFor(product: Product): string {
  if (product.stocked !== false) return "per tire";
  const unit = (product.unit_of_measure ?? "").trim().toLowerCase();
  if (/season|month|winter|summer/.test(unit)) return "per season";
  if (/vehicle|set|job|visit|car/.test(unit)) return "per vehicle";
  return "per tire";
}

/** "LT265/70R17", "P225/65ZR17", "225/65R17" -> the three numbers and the website's size code. */
export function parseTireSize(
  value: string | null | undefined,
): { width: number; aspect: number; rim: number; sizeCode: string } | null {
  if (typeof value !== "string") return null;
  const match = /(\d{3})\s*\/\s*(\d{2,3})\s*[a-z]{0,2}\s*r?\s*(\d{2}(?:\.\d)?)/i.exec(value);
  if (!match) return null;
  const width = Number(match[1]);
  const aspect = Number(match[2]);
  const rim = Number(match[3]);
  // The website's rim column is an integer; a 17.5 commercial rim keeps its
  // raw size code but no parsed spec, so size search never half-matches it.
  if (!Number.isInteger(rim) || width < 100 || width > 405 || aspect < 20 || aspect > 95) return null;
  return { width, aspect, rim, sizeCode: schema.sizeCodeOf(width, aspect, rim) };
}

/** The tread programme the 3D viewer renders. Only ever set when the website has none. */
function treadPatternFor(category: string): string {
  if (category === "winter") return "winter";
  if (category === "all-terrain" || category === "highway-lt") return "allterrain";
  return "touring";
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function wholeUnits(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.floor(value));
}

function text(value: unknown, max = 200): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed === "" ? null : trimmed.slice(0, max);
}

/* ────────────────────────────────────────────────────────────────────────────
   Writing one page
   ──────────────────────────────────────────────────────────────────────────*/

type ExistingProduct = typeof products.$inferSelect;

/** Per page: what is already in products, and the brands already resolved. */
type PageContext = {
  runId: number;
  now: number;
  existing: Map<string, ExistingProduct>;
  brandIds: Map<string, number | null>;
};

async function brandIdFor(tx: Tx, context: PageContext, name: string | null): Promise<number | null> {
  if (!name) return null;
  const slug = slugify(name);
  if (slug === "") return null;
  if (context.brandIds.has(slug)) return context.brandIds.get(slug) ?? null;

  const [existing] = await tx.select({ id: brands.id }).from(brands).where(eq(brands.slug, slug)).limit(1);
  if (existing) {
    context.brandIds.set(slug, existing.id);
    return existing.id;
  }

  const [next] = await tx
    .select({ max: sql<number>`coalesce(max(${brands.sortOrder}), 0)::int`.mapWith(Number) })
    .from(brands);
  const [created] = await tx
    .insert(brands)
    .values({
      slug,
      name: name.slice(0, 80),
      house: false,
      sortOrder: (next?.max ?? 0) + 1,
      createdAt: context.now,
      updatedAt: context.now,
    })
    .onConflictDoNothing({ target: brands.slug })
    .returning({ id: brands.id });
  const id =
    created?.id ??
    (await tx.select({ id: brands.id }).from(brands).where(eq(brands.slug, slug)).limit(1))[0]?.id ??
    null;
  context.brandIds.set(slug, id);
  return id;
}

async function uniqueSlug(tx: Tx, base: string): Promise<string> {
  const root = base === "" ? "kaissa-product" : base.slice(0, 90);
  // One query for every candidate this could land on, rather than one per try.
  const pattern = `${root.replace(/[\\%_]/g, "\\$&")}-%`;
  const taken = new Set(
    (
      await tx
        .select({ slug: products.slug })
        .from(products)
        .where(or(eq(products.slug, root), sql`${products.slug} like ${pattern}`))
    ).map((row) => row.slug),
  );
  if (!taken.has(root)) return root;
  for (let n = 2; n < 200; n += 1) {
    const candidate = `${root}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  // 200 products with the same name is not a real catalogue; make it unique and move on.
  return `${root}-${Date.now().toString(36)}`;
}

/** The ledger entry behind every stock number the sync writes (P-084). */
async function recordStockSync(
  tx: Tx,
  context: PageContext,
  product: { id: number; sku: string },
  from: number,
  to: number,
): Promise<void> {
  const delta = to - from;
  if (delta === 0) return;
  await tx.insert(inventoryMovements).values({
    productId: product.id,
    sku: product.sku,
    delta,
    reason: "sync",
    balanceAfter: to,
    reference: `kaissa-sync-${context.runId}`,
    note: "On-hand count set from Kaissa's catalogue.",
    occurredAt: context.now,
    createdAt: context.now,
    updatedAt: context.now,
  });
}

/** One Kaissa product -> one listing row and one mirrored products row. */
async function writeProduct(tx: Tx, context: PageContext, product: Product): Promise<void> {
  const sku = product.sku;
  if (typeof sku !== "string" || sku.trim() === "") return;
  const { now, runId } = context;

  const isService = product.stocked === false;
  const category = isService ? serviceCategory(product) : tireCategory(product);
  const size = parseTireSize(product.tire_size ?? product.attributes?.tire_size ?? null);
  const priceCents = centsFromKaissa(product.price);
  const available = wholeUnits(product.available);
  const name = text(product.name, 160) ?? sku;
  const brandName = text(product.brand, 80);

  /* ── the listing: Kaissa's row, as Kaissa gave it ── */
  const listing = {
    sku,
    kaissaProductId: String(product.id ?? "").slice(0, 80),
    customSku: text(product.custom_sku, 80),
    name,
    brand: brandName,
    category: text(product.category, 80),
    subcategory: text(product.subcategory, 80),
    priceCents: priceCents !== null && priceCents >= 0 ? priceCents : null,
    tireSize: text(product.tire_size, 40),
    season: text(product.season, 40),
    loadIndex: text(product.load_index, 12),
    speedRating: text(product.speed_rating, 8),
    unitOfMeasure: text(product.unit_of_measure, 40),
    stocked: !isService,
    imageUrl: text(product.image_url, 500),
    available,
    inStock: product.in_stock === true,
    backorderable: product.backorderable === true,
    orderable: product.orderable === true,
    kaissaUpdatedAt: text(product.updated_at, 40),
    syncedAt: now,
    syncRunId: runId,
    updatedAt: now,
  };

  /* ── the mirror: only what Kaissa is authoritative for ── */
  const existing = context.existing.get(sku);
  const brandId = await brandIdFor(tx, context, brandName);
  let productId: number;

  if (!existing) {
    const slugBase = slugify(size ? `${name} ${size.sizeCode}` : name);
    const stock = isService ? 0 : (available ?? 0);
    const [created] = await tx
      .insert(products)
      .values({
        sku,
        slug: await uniqueSlug(tx, slugBase),
        kind: isService ? "service" : "tire",
        name,
        brandId,
        category,
        // Kaissa has no price for this listing; 0 rather than a guess, and the
        // storefront reads the live price from availability anyway.
        priceCents: priceCents !== null && priceCents >= 0 ? priceCents : 0,
        unit: unitFor(product),
        treadPattern: isService ? null : treadPatternFor(category),
        width: size?.width ?? null,
        aspect: size?.aspect ?? null,
        rim: size?.rim ?? null,
        sizeCode: size?.sizeCode ?? text(product.tire_size, 40),
        loadIndex: text(product.load_index, 12),
        speedRating: text(product.speed_rating, 8),
        stock,
        active: true,
        externalRef: listing.kaissaProductId,
        syncedAt: now,
        syncState: "synced",
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    productId = created.id;
    context.existing.set(sku, created);
    if (!isService) await recordStockSync(tx, context, { id: productId, sku }, 0, stock);
  } else {
    productId = existing.id;
    const patch: Partial<typeof products.$inferInsert> = {
      kind: isService ? "service" : "tire",
      name,
      category,
      unit: unitFor(product),
      loadIndex: text(product.load_index, 12) ?? existing.loadIndex,
      speedRating: text(product.speed_rating, 8) ?? existing.speedRating,
      externalRef: listing.kaissaProductId,
      syncedAt: now,
      syncState: "synced",
      updatedAt: now,
    };
    // A blank brand in Kaissa never erases a brand someone curated here (P-069).
    if (brandId !== null) patch.brandId = brandId;
    if (priceCents !== null && priceCents >= 0) patch.priceCents = priceCents;
    if (size) {
      patch.width = size.width;
      patch.aspect = size.aspect;
      patch.rim = size.rim;
      patch.sizeCode = size.sizeCode;
    }
    // Website enrichment, chosen by a person: set it only if nobody has.
    if (!isService && existing.treadPattern == null) patch.treadPattern = treadPatternFor(category);
    const restock = !isService && available !== null && available !== existing.stock;
    if (restock) patch.stock = available;

    const [updated] = await tx.update(products).set(patch).where(eq(products.id, existing.id)).returning();
    if (updated) context.existing.set(sku, updated);
    if (restock) await recordStockSync(tx, context, { id: productId, sku }, existing.stock, available);
  }

  await tx
    .insert(kaissaListings)
    .values({ ...listing, productId, createdAt: now })
    .onConflictDoUpdate({ target: kaissaListings.sku, set: { ...listing, productId } });
}

/* ────────────────────────────────────────────────────────────────────────────
   The run
   ──────────────────────────────────────────────────────────────────────────*/

/** A failure the pass decided on itself, rather than one Kaissa reported. */
class SyncStop extends Error {
  readonly code: "TRUNCATED" | "TIME_BUDGET";
  readonly userMessage: string;

  constructor(code: "TRUNCATED" | "TIME_BUDGET", userMessage: string) {
    super(code);
    this.name = "SyncStop";
    this.code = code;
    this.userMessage = userMessage;
  }
}

/**
 * Starts a run, or refuses because one is live. Under a transaction-scoped
 * advisory lock, so two starters cannot both see "nothing running" — the
 * lock is released with the transaction, which is what makes it safe behind
 * Supabase's transaction pooler (a session lock would stay on a backend the
 * next statement may never reach).
 */
async function startRun(startedAt: number): Promise<number | null> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${SYNC_LOCK})`);

    // A run killed mid-flight leaves `running` behind; say what happened to it.
    await tx
      .update(kaissaSyncRuns)
      .set({
        status: "failed",
        finishedAt: startedAt,
        errorCode: "INTERRUPTED",
        message: "The run stopped without finishing (timed out or the server restarted). Nothing was delisted.",
        updatedAt: startedAt,
      })
      .where(and(eq(kaissaSyncRuns.status, "running"), lt(kaissaSyncRuns.startedAt, startedAt - SYNC_STALE_MS)));

    const [live] = await tx
      .select({ id: kaissaSyncRuns.id })
      .from(kaissaSyncRuns)
      .where(eq(kaissaSyncRuns.status, "running"))
      .limit(1);
    if (live) return null;

    const [run] = await tx
      .insert(kaissaSyncRuns)
      .values({ kind: "catalog_full", startedAt, status: "running", createdAt: startedAt, updatedAt: startedAt })
      .returning({ id: kaissaSyncRuns.id });
    return run.id;
  });
}

/**
 * Reads the whole catalogue and mirrors it. Never throws for a Kaissa failure:
 * it is recorded on the run row and returned, because this is called from a
 * job that has to answer either way.
 *
 * `deadline` (wall-clock ms) ends the pass as a failure before the function
 * limit does, so the run row says TIME_BUDGET instead of `running` forever.
 * `maxPages` is a test seam for the never-ending-cursor guard.
 */
export async function syncCatalog(
  opts: { attempts?: number; deadline?: number; maxPages?: number } = {},
): Promise<SyncCatalogResult> {
  const attempts = typeof opts.attempts === "number" && opts.attempts > 0 ? Math.floor(opts.attempts) : DEFAULT_ATTEMPTS;
  const maxPages = typeof opts.maxPages === "number" && opts.maxPages > 0 ? Math.floor(opts.maxPages) : MAX_PAGES;
  const deadline = opts.deadline ?? Number.POSITIVE_INFINITY;
  const startedAt = Date.now();

  const runId = await startRun(startedAt);
  if (runId === null) {
    log.warn("kaissa.catalog_sync_refused", { reason: "already_running" });
    return {
      runId: null,
      status: "failed",
      seen: 0,
      upserted: 0,
      deactivated: 0,
      errorCode: "ALREADY_RUNNING",
      requestId: null,
    };
  }

  const finish = async (
    result: Omit<SyncCatalogResult, "runId">,
    pages: number,
    message: string | null,
  ): Promise<SyncCatalogResult> => {
    const now = Date.now();
    await db
      .update(kaissaSyncRuns)
      .set({
        finishedAt: now,
        status: result.status,
        pages,
        productsSeen: result.seen,
        productsUpserted: result.upserted,
        productsDeactivated: result.deactivated,
        errorCode: result.errorCode,
        requestId: result.requestId,
        message,
        updatedAt: now,
      })
      .where(eq(kaissaSyncRuns.id, runId));
    return { runId, ...result };
  };

  if (!isKaissaEnabled()) {
    return finish(
      { status: "failed", seen: 0, upserted: 0, deactivated: 0, errorCode: "NOT_CONFIGURED", requestId: null },
      0,
      "Kaissa is not configured; the website is running on its own demo catalogue.",
    );
  }

  const seen = new Set<string>();
  let upserted = 0;
  let pages = 0;
  let restarts = 0;
  let cursor: string | null = null;

  try {
    for (;;) {
      if (Date.now() >= deadline) {
        throw new SyncStop("TIME_BUDGET", "The sync ran out of time before reading the whole catalogue.");
      }
      if (pages >= maxPages) {
        throw new SyncStop("TRUNCATED", `The catalogue did not end within ${maxPages} pages.`);
      }

      const affordable = pageAttempts(attempts, Date.now(), startedAt + SYNC_STALE_MS - PAGE_WRITE_MARGIN_MS);
      if (affordable === 0) {
        throw new SyncStop("TIME_BUDGET", "The sync ran out of time before reading the whole catalogue.");
      }

      let page;
      try {
        page = await fetchCatalogPage({ limit: KAISSA_LIMITS.catalogPageMax, cursor }, affordable);
      } catch (err) {
        // A cursor Kaissa will not accept is recoverable exactly once: start the listing again.
        if (
          err instanceof KaissaError &&
          (err.code === "VAL_CURSOR" || err.code === "VAL_LIMIT") &&
          restarts < MAX_RESTARTS
        ) {
          restarts += 1;
          cursor = null;
          seen.clear();
          upserted = 0;
          pages = 0;
          continue;
        }
        throw err;
      }

      pages += 1;
      const batch = page.data.filter(
        (product): product is Product => typeof product?.sku === "string" && product.sku.trim() !== "",
      );
      const now = Date.now();
      if (batch.length > 0) {
        await db.transaction(async (tx) => {
          const skus = [...new Set(batch.map((product) => product.sku as string))];
          const existing = new Map(
            (await tx.select().from(products).where(inArray(products.sku, skus))).map((row) => [row.sku, row]),
          );
          const context: PageContext = { runId, now, existing, brandIds: new Map() };
          for (const product of batch) await writeProduct(tx, context, product);
        });
      }
      for (const product of batch) {
        seen.add(product.sku as string);
        upserted += 1;
      }

      if (!page.page?.has_more) break;
      cursor = page.page.next_cursor;
      // The client refuses this shape already; if it ever slips through, it is
      // a pass that cannot finish, not the end of the catalogue.
      if (!cursor) throw new SyncStop("TRUNCATED", "Kaissa said there were more pages but gave no cursor.");
    }
  } catch (err) {
    const failure =
      err instanceof SyncStop
        ? { code: err.code, status: 0, requestId: null, message: err.userMessage }
        : err instanceof KaissaError
          ? { code: err.code, status: err.status, requestId: err.requestId, message: err.userMessage }
          : { code: "UNKNOWN", status: 0, requestId: null, message: "The catalogue sync failed." };
    if (err instanceof SyncStop) {
      log.error("kaissa.catalog_sync_stopped", undefined, { runId, code: err.code, pages });
    } else if (err instanceof KaissaError) {
      logKaissaFailure(err, "catalogue sync");
    } else {
      log.error("kaissa.catalog_sync_failed", err, { runId, pages });
    }
    /* A key Kaissa will not accept stops the whole shop selling, and nobody is
       watching a scheduled job, so the developer is told (section 5). The
       notifier dedupes by the hour, and never throws. */
    if (failure.status === 401 || failure.status === 403) {
      await notifyKaissaAuthFailure("the scheduled catalogue sync", {
        code: failure.code,
        status: failure.status,
        requestId: failure.requestId,
      });
    }
    // Nothing is deactivated on a failure: a half-read catalogue would delist
    // every product the missing pages held.
    return finish(
      {
        status: "failed",
        seen: seen.size,
        upserted,
        deactivated: 0,
        errorCode: failure.code,
        requestId: failure.requestId,
      },
      pages,
      failure.message,
    );
  }

  /* The whole catalogue was read. Anything still orderable that this pass did
     not write is gone from the web channel — but only rows last written
     BEFORE this pass began: a row a concurrent pass wrote after we started is
     that pass's evidence, not ours to overrule (P-070). */
  const now = Date.now();
  const deactivated = await db
    .update(kaissaListings)
    .set({ orderable: false, updatedAt: now })
    .where(
      and(
        eq(kaissaListings.orderable, true),
        or(isNull(kaissaListings.syncRunId), ne(kaissaListings.syncRunId, runId)),
        or(isNull(kaissaListings.syncedAt), lt(kaissaListings.syncedAt, startedAt)),
      ),
    )
    .returning({ sku: kaissaListings.sku });

  return finish(
    { status: "ok", seen: seen.size, upserted, deactivated: affected(deactivated), errorCode: null, requestId: null },
    pages,
    null,
  );
}

/** The most recent run, for the admin integrations page. */
export async function lastCatalogSync(): Promise<{
  finishedAt: number | null;
  status: string | null;
  seen: number;
} | null> {
  const [row] = await db
    .select({
      finishedAt: kaissaSyncRuns.finishedAt,
      status: kaissaSyncRuns.status,
      seen: kaissaSyncRuns.productsSeen,
    })
    .from(kaissaSyncRuns)
    .orderBy(desc(kaissaSyncRuns.startedAt), desc(kaissaSyncRuns.id))
    .limit(1);
  return row ?? null;
}
