/**
 * Time for the admin.
 *
 * Every timestamp in the database is unix milliseconds, but the shop lives in
 * one place: Markham, Ontario. "Today's revenue" means today in Toronto, not
 * today in UTC, and in September those are four hours apart — enough to move an
 * order between two days on the dashboard. So every day, month and year
 * boundary in the admin is computed against America/Toronto, and every rendered
 * date is formatted with that zone pinned. Nothing here reads the server's
 * local zone.
 */

export const SHOP_TIMEZONE = "America/Toronto";

const LOCALE = "en-CA";

type Parts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

const partsFormatter = new Intl.DateTimeFormat(LOCALE, {
  timeZone: SHOP_TIMEZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

/** The wall-clock parts a Toronto clock would show at this instant. */
export function shopParts(ms: number): Parts {
  const found: Record<string, number> = {};
  for (const part of partsFormatter.formatToParts(new Date(ms))) {
    if (part.type !== "literal") found[part.type] = Number(part.value);
  }
  return {
    year: found.year,
    month: found.month,
    day: found.day,
    hour: found.hour,
    minute: found.minute,
    second: found.second,
  };
}

/** Toronto's UTC offset at this instant, in ms. Negative west of Greenwich. */
function zoneOffsetMs(ms: number): number {
  const parts = shopParts(ms);
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  // Drop sub-second precision on both sides so the difference is the offset,
  // never the offset plus a few stray milliseconds.
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * The instant at which a Toronto wall clock reads the given date and time.
 *
 * The offset is sampled twice: once at the naive guess and once at the
 * corrected instant. On the two days a year the offset changes, those disagree,
 * and the second sample is the right one.
 */
export function shopTime(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute, second);
  const firstOffset = zoneOffsetMs(guess);
  const candidate = guess - firstOffset;
  const secondOffset = zoneOffsetMs(candidate);
  return secondOffset === firstOffset ? candidate : guess - secondOffset;
}

/** Midnight at the start of the Toronto day containing `ms`. */
export function startOfDay(ms: number): number {
  const { year, month, day } = shopParts(ms);
  return shopTime(year, month, day);
}

/** Midnight at the start of the next Toronto day. Ranges are [start, end). */
export function endOfDay(ms: number): number {
  return addDays(startOfDay(ms), 1);
}

/** Calendar-correct day arithmetic: adding 1 across a DST change is still one day. */
export function addDays(ms: number, days: number): number {
  const { year, month, day, hour, minute, second } = shopParts(ms);
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  return shopTime(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth() + 1,
    shifted.getUTCDate(),
    hour,
    minute,
    second,
  );
}

export function addMonths(ms: number, months: number): number {
  const { year, month, day } = shopParts(ms);
  const shifted = new Date(Date.UTC(year, month - 1 + months, day));
  return shopTime(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate());
}

export function startOfMonth(ms: number): number {
  const { year, month } = shopParts(ms);
  return shopTime(year, month, 1);
}

export function startOfNextMonth(ms: number): number {
  const { year, month } = shopParts(ms);
  return month === 12 ? shopTime(year + 1, 1, 1) : shopTime(year, month + 1, 1);
}

export function startOfYear(ms: number): number {
  return shopTime(shopParts(ms).year, 1, 1);
}

/* ────────────────────────────────────────────────────────────────────────────
   Formatting. All of it server-side and zone-pinned, so a value rendered in a
   server component and the same value rendered after hydration cannot disagree.
   ──────────────────────────────────────────────────────────────────────────*/

function formatter(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(LOCALE, { timeZone: SHOP_TIMEZONE, ...options });
}

const dayFormatter = formatter({ year: "numeric", month: "2-digit", day: "2-digit" });
const longFormatter = formatter({ day: "numeric", month: "long", year: "numeric" });
const mediumFormatter = formatter({ day: "numeric", month: "short", year: "numeric" });
const weekdayFormatter = formatter({ weekday: "long", day: "numeric", month: "long" });
const timeFormatter = formatter({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const monthFormatter = formatter({ month: "short" });
const monthYearFormatter = formatter({ month: "short", year: "numeric" });

/** `2026-09-08`. The table format: fixed width, sorts the way it reads. */
export function formatDay(ms: number): string {
  return dayFormatter.format(ms);
}

/** `8 September 2026`. */
export function formatDayLong(ms: number): string {
  return longFormatter.format(ms);
}

/** `8 Sep 2026`. */
export function formatDayMedium(ms: number): string {
  return mediumFormatter.format(ms);
}

/** `Tuesday, 8 September`. Day headers on the appointment board. */
export function formatWeekday(ms: number): string {
  return weekdayFormatter.format(ms);
}

/** `14:43`. The shop runs on a 24-hour clock; so does the admin. */
export function formatClock(ms: number): string {
  return timeFormatter.format(ms);
}

/** `2026-09-08 14:43`. */
export function formatDayTime(ms: number): string {
  return `${formatDay(ms)} ${formatClock(ms)}`;
}

/** `Sep`. */
export function formatMonth(ms: number): string {
  return monthFormatter.format(ms);
}

/** `Sep 2026`. */
export function formatMonthYear(ms: number): string {
  return monthYearFormatter.format(ms);
}

/** Whole Toronto days between two instants. Positive when `then` is later. */
export function daysBetween(from: number, then: number): number {
  return Math.round((startOfDay(then) - startOfDay(from)) / 86_400_000);
}

/**
 * `3 days ago`, `in 12 days`, `today`. Deliberately coarse — an admin table
 * wants the shape of the gap, and the exact date is in the next column.
 */
export function formatDayGap(from: number, then: number): string {
  const days = daysBetween(from, then);
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days === -1) return "yesterday";
  if (days < 0) {
    const past = -days;
    if (past < 60) return `${past} days ago`;
    const months = Math.round(past / 30);
    return months < 24 ? `${months} months ago` : `${Math.round(past / 365)} years ago`;
  }
  if (days < 60) return `in ${days} days`;
  const months = Math.round(days / 30);
  return months < 24 ? `in ${months} months` : `in ${Math.round(days / 365)} years`;
}

/* ────────────────────────────────────────────────────────────────────────────
   Date inputs. <input type="date"> speaks YYYY-MM-DD with no zone attached; the
   admin reads it as a Toronto calendar date.
   ──────────────────────────────────────────────────────────────────────────*/

const DATE_INPUT = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `"2026-09-08"` -> the instant Toronto midnight starts that day, or null. */
export function parseDayStart(value: string | null | undefined): number | null {
  const match = DATE_INPUT.exec((value ?? "").trim());
  if (!match) return null;
  return shopTime(Number(match[1]), Number(match[2]), Number(match[3]));
}

/** `"2026-09-08"` -> the exclusive end of that Toronto day, or null. */
export function parseDayEnd(value: string | null | undefined): number | null {
  const start = parseDayStart(value);
  return start === null ? null : addDays(start, 1);
}

/** The instant back as `YYYY-MM-DD`, for repopulating a date input. */
export function toDateInput(ms: number | null | undefined): string {
  if (ms == null) return "";
  const { year, month, day } = shopParts(ms);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** The current instant. One call site, so a demo can be pinned if it ever needs to be. */
export function nowMs(): number {
  return Date.now();
}

/**
 * The clock, read once per request.
 *
 * Server Components legitimately read the wall clock while rendering — each
 * render is one request, so "now" is stable for that render and there is no
 * hydration to disagree with it. Named rather than inlined so the intent is
 * explicit at the call site, and so the client-render purity rules are not
 * tripped by a bare Date.now() that only ever runs on the server.
 */
export function requestNow(): number {
  return Date.now();
}
