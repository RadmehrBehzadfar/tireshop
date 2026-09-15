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
 */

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

export function setAvailabilityClockForTests(now: (() => number) | null): void {
  clock = now ?? (() => Date.now());
}

export function resetAvailabilityCacheForTests(): void {
  displayCache.clear();
  displayPausedUntil = 0;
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

    let fetched: Map<string, AvailabilityRow>;
    try {
      fetched = await fetchAvailabilityRows(missing);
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

/**
 * For add to cart and checkout. Never reads or writes the display cache.
 * Every requested SKU is in the map; throws KaissaError (NOT_CONFIGURED in demo
 * mode) when Kaissa cannot answer.
 */
export async function availabilityFresh(skus: string[]): Promise<Map<string, LiveAvailability>> {
  const wanted = distinctSkus(skus);
  const rows = new Map<string, LiveAvailability>();
  if (wanted.length === 0) return rows;
  const fetched = await fetchAvailabilityRows(wanted);
  for (const sku of wanted) {
    const row = fetched.get(sku);
    rows.set(sku, row ? toLiveAvailability(row) : unknownAvailability(sku));
  }
  return rows;
}
