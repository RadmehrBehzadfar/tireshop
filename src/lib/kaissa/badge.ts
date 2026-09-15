/**
 * Availability badge and quantity cap, from docs/KAISSA_STOREFRONT_INTEGRATION.md
 * sections 6.1 and 6.3. Pure and client-safe.
 *
 * Whether Add to cart shows is decided by `orderable` alone (hard rule 3).
 * Nothing here may be used to decide it from `inStock` or `available`.
 */

export type AvailabilityLike = {
  orderable: boolean;
  /** Null for a SKU Kaissa does not list on this channel. */
  stocked: boolean | null;
  inStock: boolean;
  available: number | null;
};

/** At or below this many promisable units the badge counts them out. */
export const LOW_STOCK_THRESHOLD = 4;

const FALLBACK_BACKORDER_TEXT = "Ships soon";

/**
 * Section 6.1, exactly. Null means no badge: either the product must not be
 * rendered at all (not orderable) or it is a service with no stock to describe.
 */
export function availabilityBadge(a: AvailabilityLike, backorderText: string): string | null {
  if (!a.orderable) return null;
  if (!a.stocked) return null;
  if (a.inStock) {
    return a.available !== null && a.available <= LOW_STOCK_THRESHOLD ? `Only ${a.available} left` : "In stock";
  }
  // Orderable, stocked and off the shelf can only mean the shop orders it in.
  const text = typeof backorderText === "string" ? backorderText.trim() : "";
  return text !== "" ? text : FALLBACK_BACKORDER_TEXT;
}

/**
 * Section 6.3: cap the quantity only for a stocked tire the shop cannot order
 * in, because only that one is refused for stock. Null means no cap. Callers
 * check `orderable` first; this does not.
 */
export function maxOrderQty(a: AvailabilityLike & { backorderable: boolean }): number | null {
  if (a.stocked !== true || a.backorderable) return null;
  const available = a.available;
  if (available === null || !Number.isFinite(available)) return 0;
  return Math.max(0, Math.floor(available));
}
