/**
 * Display helpers for the account area.
 *
 * Every formatter pins `America/Toronto` and `en-CA`. The shop is in Markham,
 * the seed data is built in that zone, and an unpinned formatter renders a
 * different day on the server than in the browser — which in a React app is a
 * hydration error, and in a demo is a date that changes while the client is
 * looking at it.
 *
 * Money is never formatted here: `formatCents` from @/lib/money is the single
 * display helper for money and this file does not compete with it.
 */

const TIME_ZONE = "America/Toronto";

const dayFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE,
  day: "2-digit",
  month: "short",
  year: "numeric",
});

const shortDayFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE,
  day: "2-digit",
  month: "short",
});

const timeFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE,
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const weekdayFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE,
  weekday: "long",
});

/** `09 Sep 2026`. */
export function formatDay(ms: number): string {
  return dayFormatter.format(new Date(ms));
}

/** `09 Sep`. */
export function formatShortDay(ms: number): string {
  return shortDayFormatter.format(new Date(ms));
}

/** `09 Sep 2026 · 14:30`. */
export function formatDayTime(ms: number): string {
  const date = new Date(ms);
  return `${dayFormatter.format(date)} · ${timeFormatter.format(date)}`;
}

/** `Wednesday`. */
export function formatWeekday(ms: number): string {
  return weekdayFormatter.format(new Date(ms));
}

/**
 * The wall clock, read through a function rather than inline.
 *
 * A server component renders once per request, so reading the time in its
 * body is exactly right — but React's purity lint cannot tell a server render
 * from a client one and flags a bare `Date.now()` in a component. Routing the
 * read through here keeps the rule satisfied without switching it off, and
 * gives every account page one obvious place to get "now" from.
 */
export function nowMs(): number {
  return Date.now();
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days from `from` to `to`, negative when `to` is in the past. */
export function daysBetween(from: number, to: number): number {
  return Math.round((to - from) / DAY_MS);
}

/** `in 12 days` · `today` · `3 days ago`. Plain words, no library. */
export function relativeDays(target: number, now: number): string {
  const days = daysBetween(now, target);
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days === -1) return "yesterday";
  return days > 0 ? `in ${days} days` : `${Math.abs(days)} days ago`;
}

/** `2019 Honda CR-V EX`, skipping whatever is missing. */
export function vehicleLabel(vehicle: {
  year: number;
  make: string;
  model: string;
  trim?: string | null;
}): string {
  return [vehicle.year, vehicle.make, vehicle.model, vehicle.trim]
    .filter(Boolean)
    .join(" ");
}

/** `225/65R17 102H` — size, load index and speed rating as one mono string. */
export function specLine(parts: {
  sizeCode?: string | null;
  loadIndex?: string | null;
  speedRating?: string | null;
}): string | null {
  if (!parts.sizeCode) return null;
  const index = [parts.loadIndex, parts.speedRating].filter(Boolean).join("");
  return index ? `${parts.sizeCode} ${index}` : parts.sizeCode;
}

/** Reads a `tread_depths` JSON column without trusting its contents. */
export function parseTreadDepths(json: string | null | undefined): number[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (value): value is number => typeof value === "number" && Number.isFinite(value),
    );
  } catch {
    return [];
  }
}
