import "server-only";

/**
 * Live availability in website terms (section 6.2, 6.3, 8).
 *
 * Two doors, on purpose:
 * - availabilityForDisplay: may be up to 30 s old, for rendering badges.
 *   Never throws; an unreachable Kaissa just means "availability is being
 *   confirmed".
 * - availabilityFresh: never cached, for add to cart and checkout. Throws when
 *   Kaissa cannot answer, because nothing is sold without a fresh orderable.
 *
 * ── THE KEY'S BUDGET IS SHARED (P-052) ──────────────────────────────────────
 * Kaissa allows one storefront key 120 requests a minute, and every copy of
 * the website, every page render, every add to cart, every checkout and every
 * job spends from that one allowance. Anonymous traffic — a crawler, a few
 * people clicking Add to cart — could spend all of it, and then every real
 * checkout fails with "could not reach the shop's system", which looks
 * exactly like a Kaissa outage. So the two anonymous uses are capped, across
 * every instance, in the shared rate_limits table:
 *
 *   display    at most DISPLAY_SHARE of the key's minute. Over it, pages show
 *              "availability is being confirmed" (the spec's own fallback)
 *              rather than asking Kaissa.
 *   cart       at most CART_SHARE of the minute across the site, plus a limit
 *              per caller IP and per cart. Over it, add to cart is refused
 *              with a retryable "busy" error.
 *   checkout   never capped here. Everything the two caps leave — about half
 *              the key — is what checkout and the jobs run on.
 *
 * Identical requests in flight at the same moment on one instance share one
 * call (single-flight), so a burst of renders of the same page costs one.
 * ────────────────────────────────────────────────────────────────────────────
 */

import { createHash } from "node:crypto";

import { log } from "@/lib/platform/log";
import { hit } from "@/lib/platform/rate-limit";

import { distinctSkus, fetchAvailabilityRows, KaissaError, logKaissaFailure } from "./client";
import { isKaissaEnabled } from "./config";
import { centsFromKaissa } from "./money";
import type { AvailabilityRow } from "./types";

export type LiveAvailability = {
  sku: string;
  known: boolean;
  orderable: boolean;
  stocked: boolean | null;
  available: number | null;
  inStock: boolean;
  backorderable: boolean;
  /** Null keeps the catalogue price: availability carries only a published web price. */
  webPriceCents: number | null;
};

const DISPLAY_TTL_MS = 30_000;
/**
 * After Kaissa fails to answer, page renders stop asking for a while. The key's
 * 120 requests a minute are shared with checkout, and a hung Kaissa would
 * otherwise cost every render the full timeout.
 */
const DISPLAY_PAUSE_MS = 10_000;
const DISPLAY_CACHE_MAX = 5_000;

type Cached = { value: LiveAvailability; expiresAt: number };

const displayCache = new Map<string, Cached>();
let displayPausedUntil = 0;
let clock: () => number = () => Date.now();

/* ── the shared budget ── */

const BUDGET_WINDOW_MS = 60_000;
/** Kaissa's default per-key limit (spec section 3). Set KAISSA_KEY_REQUESTS_PER_MINUTE if Kaissa raises the key's. */
const DEFAULT_KEY_REQUESTS_PER_MINUTE = 120;
/** Share of the key's minute that page renders may spend. */
const DISPLAY_SHARE = 0.3;
/** Share of the key's minute that add to cart may spend, site-wide. */
const CART_SHARE = 0.25;
/** Add-to-cart availability reads per minute from one IP, and for one cart. */
const CART_READS_PER_IP_PER_MINUTE = 20;
const CART_READS_PER_CART_PER_MINUTE = 20;

/** Requests in flight on this instance, by the exact SKU set they ask for. */
const inFlight = new Map<string, Promise<Map<string, AvailabilityRow>>>();
let budgetStoreWarned = false;

export function setAvailabilityClockForTests(now: (() => number) | null): void {
  clock = now ?? (() => Date.now());
}

export function resetAvailabilityCacheForTests(): void {
  displayCache.clear();
  displayPausedUntil = 0;
  inFlight.clear();
}

function keyRequestsPerMinute(): number {
  const raw = Number((process.env.KAISSA_KEY_REQUESTS_PER_MINUTE ?? "").trim());
  return Number.isInteger(raw) && raw >= 10 && raw <= 100_000 ? raw : DEFAULT_KEY_REQUESTS_PER_MINUTE;
}

/**
 * Counts one request against a shared bucket. Fails OPEN: the budget protects
 * checkout from being starved, and a database that cannot count is not a
 * reason to stop the shop answering at all (it has bigger problems, reported
 * elsewhere). Said once per process, not once per render.
 */
async function withinBudget(key: string, limit: number): Promise<boolean> {
  try {
    return (await hit(key, Math.max(1, Math.floor(limit)), BUDGET_WINDOW_MS)).allowed;
  } catch (error) {
    if (!budgetStoreWarned) {
      budgetStoreWarned = true;
      log.error("kaissa.budget_store_unavailable", error, { bucket: key.split(":").slice(0, 3).join(":") });
    }
    return true;
  }
}

/** Callers are counted by a digest of their IP: the limiter needs identity, not the address. */
function callerKey(ip: string): string {
  return createHash("sha256").update(ip, "utf8").digest("hex").slice(0, 32);
}

/** One call for identical SKU sets already in flight on this instance. */
function sharedFetch(skus: string[]): Promise<Map<string, AvailabilityRow>> {
  const key = JSON.stringify([...skus].sort());
  const pending = inFlight.get(key);
  if (pending) return pending;
  const started = fetchAvailabilityRows(skus).finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, started);
  return started;
}

/** The error an over-budget add to cart gets. Retryable, like Kaissa's own 429. */
function busy(retryAfterSeconds: number): KaissaError {
  return new KaissaError(
    429,
    "RATE_LOCAL",
    "The shop's system is busy. Please try again in a minute.",
    null,
    undefined,
    Math.max(1, Math.ceil(retryAfterSeconds)),
  );
}

export function unknownAvailability(sku: string): LiveAvailability {
  return {
    sku,
    known: false,
    orderable: false,
    stocked: null,
    available: 0,
    inStock: false,
    backorderable: false,
    webPriceCents: null,
  };
}

function wholeUnits(value: unknown): number | null {
  if (typeof value !== "number" && !(typeof value === "string" && value.trim() !== "")) return null;
  const units = Number(value);
  return Number.isFinite(units) ? Math.max(0, Math.floor(units)) : null;
}

export function toLiveAvailability(row: AvailabilityRow): LiveAvailability {
  if (row.known !== true) return unknownAvailability(row.sku);
  const priceCents = centsFromKaissa(row.price);
  return {
    sku: row.sku,
    known: true,
    orderable: row.orderable === true,
    // Only an explicit false marks a service; anything else is capped like a tire.
    stocked: row.stocked !== false,
    available: wholeUnits(row.available),
    inStock: row.in_stock === true,
    backorderable: row.backorderable === true,
    webPriceCents: priceCents !== null && priceCents >= 0 ? priceCents : null,
  };
}

function pruneDisplayCache(now: number): void {
  if (displayCache.size < DISPLAY_CACHE_MAX) return;
  for (const [sku, entry] of displayCache) {
    if (entry.expiresAt <= now) displayCache.delete(sku);
  }
  if (displayCache.size >= DISPLAY_CACHE_MAX) displayCache.clear();
}

/**
 * Display only. Every requested SKU is in `rows` when `reachable` is true
 * (a SKU Kaissa does not list comes back `known: false`). When Kaissa cannot
 * be asked, `rows` is empty and `reachable` is false.
 */
export async function availabilityForDisplay(
  skus: string[],
): Promise<{ rows: Map<string, LiveAvailability>; reachable: boolean }> {
  try {
    const wanted = distinctSkus(skus);
    const rows = new Map<string, LiveAvailability>();
    if (wanted.length === 0) return { rows, reachable: true };
    if (!isKaissaEnabled()) return { rows: new Map(), reachable: false };

    const now = clock();
    const missing: string[] = [];
    for (const sku of wanted) {
      const hit = displayCache.get(sku);
      if (hit && hit.expiresAt > now) rows.set(sku, hit.value);
      else missing.push(sku);
    }
    if (missing.length === 0) return { rows, reachable: true };
    if (now < displayPausedUntil) return { rows: new Map(), reachable: false };

    // Over the shared display budget: say "being confirmed" rather than ask.
    if (!(await withinBudget("kaissa:budget:display", keyRequestsPerMinute() * DISPLAY_SHARE))) {
      return { rows: new Map(), reachable: false };
    }

    let fetched: Map<string, AvailabilityRow>;
    try {
      fetched = await sharedFetch(missing);
    } catch (err) {
      logKaissaFailure(err, "availability for display");
      if (err instanceof KaissaError && err.retryable) {
        displayPausedUntil = clock() + Math.max(DISPLAY_PAUSE_MS, err.retryAfterSeconds * 1000);
      }
      return { rows: new Map(), reachable: false };
    }

    const stamp = clock();
    pruneDisplayCache(stamp);
    for (const sku of missing) {
      const row = fetched.get(sku);
      const value = row ? toLiveAvailability(row) : unknownAvailability(sku);
      displayCache.set(sku, { value, expiresAt: stamp + DISPLAY_TTL_MS });
      rows.set(sku, value);
    }
    return { rows, reachable: true };
  } catch (err) {
    logKaissaFailure(err, "availability for display");
    return { rows: new Map(), reachable: false };
  }
}

export type FreshAvailabilityOptions = {
  /**
   * `cart` (add to cart, quantity changes) is capped by the shared budget and
   * per caller; `checkout` is not — it is what the budget is kept for. Omitted
   * means checkout, so a caller that has not opted in is never throttled.
   */
  purpose?: "cart" | "checkout";
  /** Who is asking, for the per-caller cart limits. The IP is hashed, never stored. */
  caller?: { ip?: string | null; cartId?: number | null };
};

/**
 * For add to cart and checkout. Never reads or writes the display cache.
 * Every requested SKU is in the map; throws KaissaError (NOT_CONFIGURED in demo
 * mode) when Kaissa cannot answer, and KaissaError 429 RATE_LOCAL when an add
 * to cart is over its share of the key's budget.
 */
export async function availabilityFresh(
  skus: string[],
  options: FreshAvailabilityOptions = {},
): Promise<Map<string, LiveAvailability>> {
  const wanted = distinctSkus(skus);
  const rows = new Map<string, LiveAvailability>();
  if (wanted.length === 0) return rows;

  if (options.purpose === "cart" && isKaissaEnabled()) {
    const ip = options.caller?.ip?.trim();
    if (ip && !(await withinBudget(`kaissa:budget:cart:ip:${callerKey(ip)}`, CART_READS_PER_IP_PER_MINUTE))) {
      throw busy(60);
    }
    const cartId = options.caller?.cartId;
    if (
      typeof cartId === "number" &&
      !(await withinBudget(`kaissa:budget:cart:cart:${cartId}`, CART_READS_PER_CART_PER_MINUTE))
    ) {
      throw busy(60);
    }
    if (!(await withinBudget("kaissa:budget:cart", keyRequestsPerMinute() * CART_SHARE))) {
      throw busy(30);
    }
  }

  const fetched = await sharedFetch(wanted);
  for (const sku of wanted) {
    const row = fetched.get(sku);
    rows.set(sku, row ? toLiveAvailability(row) : unknownAvailability(sku));
  }
  return rows;
}
