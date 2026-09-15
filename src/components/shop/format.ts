/**
 * Display helpers for the storefront. No database import here — client
 * components pull from this file too.
 */

export const CATEGORY_LABEL: Record<string, string> = {
  winter: "Winter",
  "all-season": "All-season",
  "all-weather": "All-weather",
  performance: "Performance",
  "all-terrain": "All-terrain",
  "highway-lt": "Highway LT",
  // service categories
  storage: "Storage",
  install: "Installation",
  labour: "Shop labour",
};

export function categoryLabel(category: string): string {
  return CATEGORY_LABEL[category] ?? category;
}

/** "225/65R17". Always rendered in font-mono. */
export function sizeCode(
  width: number | null,
  aspect: number | null,
  rim: number | null,
): string | null {
  if (width == null || aspect == null || rim == null) return null;
  return `${width}/${aspect}R${rim}`;
}

/** "102H", or "121/118S" for the LT-metric dual ratings. Also mono. */
export function loadSpeed(
  loadIndex: string | null,
  speedRating: string | null,
): string | null {
  if (!loadIndex || !speedRating) return null;
  return `${loadIndex}${speedRating}`;
}

export type StockTone = "in" | "low" | "out";

export type StockState = { tone: StockTone; label: string };

/**
 * Four is a set, so "in stock" has to mean "enough for a set". Three left is
 * genuinely awkward for a customer buying four and we say so rather than
 * showing a green tick and losing the argument at the counter.
 */
export function stockState(stock: number): StockState {
  if (stock <= 0) return { tone: "out", label: "Out of stock" };
  if (stock < 4) return { tone: "low", label: `Only ${stock} left` };
  return { tone: "in", label: "In stock" };
}

const KM_FORMAT = new Intl.NumberFormat("en-CA");

export function warrantyLabel(warrantyKm: number | null): string | null {
  return warrantyKm ? `${KM_FORMAT.format(warrantyKm)} km` : null;
}

/** "Winter tire · 3PMSF" style one-liners for card metadata. */
export function joinDetails(parts: (string | null | undefined | false)[]): string {
  return parts.filter(Boolean).join(" · ");
}

const DATE_LONG = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Toronto",
  weekday: "long",
  month: "long",
  day: "numeric",
  year: "numeric",
});

const DATE_SHORT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Toronto",
  month: "short",
  day: "numeric",
  year: "numeric",
});

const TIME = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Toronto",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

export function formatDateLong(ms: number): string {
  return DATE_LONG.format(new Date(ms));
}

export function formatDateShort(ms: number): string {
  return DATE_SHORT.format(new Date(ms));
}

export function formatTime(ms: number): string {
  return TIME.format(new Date(ms));
}

export function formatDateTime(ms: number): string {
  return `${formatDateShort(ms)}, ${formatTime(ms)}`;
}

/** The demo runs in Toronto. Everything the shop says about time says so. */
export const SHOP_TIMEZONE = "America/Toronto";
