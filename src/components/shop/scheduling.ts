/**
 * Appointment slots. Server-only.
 *
 * Four bays, hourly starts, shop hours only, Sundays closed. A slot is
 * offerable while at least one bay is free at that exact start time — which is
 * also what the `appointments_bay_slot_unique` index enforces, so the booking
 * either lands in a real free bay or fails loudly rather than double-booking.
 *
 * Everything here is computed in America/Toronto. The stored timestamps are
 * unix ms, so the offset has to be resolved per date rather than assumed —
 * a slot booked in October is EDT and the same slot in December is EST.
 */

import { and, eq, gte, lte, ne } from "drizzle-orm";

import { appointments, db, storageContracts } from "@/db";

export const TIMEZONE = "America/Toronto";
export const BAY_COUNT = 4;

/** Weekday 0 = Sunday. Values are the first and last bookable start hour. */
const BOOKABLE_HOURS: Record<number, { first: number; last: number } | null> = {
  0: null, // Sunday, closed
  1: { first: 8, last: 16 },
  2: { first: 8, last: 16 },
  3: { first: 8, last: 16 },
  4: { first: 8, last: 16 },
  5: { first: 8, last: 16 },
  6: { first: 8, last: 14 }, // Saturday, last car in at 14:00
};

const OFFSET_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIMEZONE,
  timeZoneName: "longOffset",
});

const PARTS_FORMAT = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  weekday: "short",
});

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/** Minutes east of UTC for Toronto at a given instant. −240 in EDT, −300 in EST. */
function offsetMinutes(instantMs: number): number {
  const name = OFFSET_FORMAT.formatToParts(new Date(instantMs)).find(
    (part) => part.type === "timeZoneName",
  )?.value;
  const match = name ? /GMT([+-])(\d{2}):(\d{2})/.exec(name) : null;
  if (!match) return -300;
  const sign = match[1] === "-" ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3]));
}

/** Local wall-clock time in Toronto to a unix timestamp. */
export function torontoToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute = 0,
): number {
  const naive = Date.UTC(year, month - 1, day, hour, minute);
  // Resolve twice: the first guess can land on the wrong side of a DST change.
  const first = naive - offsetMinutes(naive) * 60_000;
  return naive - offsetMinutes(first) * 60_000;
}

type TorontoParts = { year: number; month: number; day: number; hour: number; minute: number; weekday: number };

export function torontoParts(instantMs: number): TorontoParts {
  const parts = PARTS_FORMAT.formatToParts(new Date(instantMs));
  const read = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "0";
  return {
    year: Number(read("year")),
    month: Number(read("month")),
    day: Number(read("day")),
    hour: Number(read("hour")),
    minute: Number(read("minute")),
    weekday: WEEKDAY_INDEX[read("weekday")] ?? 0,
  };
}

export type Slot = {
  /** Unix ms of the start. This is the form value. */
  startsAt: number;
  /** How many of the four bays are still free. */
  free: number;
  /** "Thu 11 Sep" — the optgroup label. */
  dayLabel: string;
  /** "8:00 a.m." */
  timeLabel: string;
};

export type SlotDay = { key: string; label: string; slots: Slot[] };

const DAY_LABEL = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIMEZONE,
  weekday: "short",
  month: "short",
  day: "numeric",
});

const TIME_LABEL = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIMEZONE,
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

/** The shop will not take a booking for later today; the rack is already loaded. */
const LEAD_TIME_MS = 20 * 60 * 60 * 1000;

/**
 * Bookable slots over the next `days` days, grouped by day, with the bays
 * already taken removed.
 */
export async function availableSlots(days = 14, from: Date = new Date()): Promise<SlotDay[]> {
  const earliest = from.getTime() + LEAD_TIME_MS;
  const horizon = from.getTime() + days * 24 * 60 * 60 * 1000;

  const booked = await db
    .select({ startsAt: appointments.startsAt, bay: appointments.bay })
    .from(appointments)
    .where(
      and(
        gte(appointments.startsAt, earliest - 24 * 60 * 60 * 1000),
        lte(appointments.startsAt, horizon + 24 * 60 * 60 * 1000),
        ne(appointments.status, "cancelled"),
      ),
    );

  const takenBays = new Map<number, Set<number>>();
  for (const row of booked) {
    const set = takenBays.get(row.startsAt) ?? new Set<number>();
    set.add(row.bay);
    takenBays.set(row.startsAt, set);
  }

  const result: SlotDay[] = [];
  const startParts = torontoParts(from.getTime());

  for (let dayOffset = 0; dayOffset <= days; dayOffset++) {
    // Walk day by day in UTC noon steps so a DST shift cannot skip a date.
    const probe = Date.UTC(startParts.year, startParts.month - 1, startParts.day + dayOffset, 16);
    const day = torontoParts(probe);
    const hours = BOOKABLE_HOURS[day.weekday];
    if (!hours) continue;

    const slots: Slot[] = [];
    for (let hour = hours.first; hour <= hours.last; hour++) {
      const startsAt = torontoToUtc(day.year, day.month, day.day, hour);
      if (startsAt < earliest || startsAt > horizon) continue;
      const free = BAY_COUNT - (takenBays.get(startsAt)?.size ?? 0);
      if (free <= 0) continue;
      slots.push({
        startsAt,
        free,
        dayLabel: DAY_LABEL.format(startsAt),
        timeLabel: TIME_LABEL.format(startsAt),
      });
    }

    if (slots.length > 0) {
      result.push({
        key: `${day.year}-${String(day.month).padStart(2, "0")}-${String(day.day).padStart(2, "0")}`,
        label: DAY_LABEL.format(torontoToUtc(day.year, day.month, day.day, 12)),
        slots,
      });
    }
  }

  return result;
}

/** The lowest-numbered bay free at that instant, or null if the slot filled up. */
export async function firstFreeBay(startsAt: number): Promise<number | null> {
  const rows = await db
    .select({ bay: appointments.bay })
    .from(appointments)
    .where(and(eq(appointments.startsAt, startsAt), ne(appointments.status, "cancelled")));
  const taken = new Set(rows.map((row) => row.bay));
  for (let bay = 1; bay <= BAY_COUNT; bay++) if (!taken.has(bay)) return bay;
  return null;
}

/* ──────────────────────────────────────────────────────── storage seasons ── */

export type StorageSeasonOption = {
  /** Form value. */
  key: string;
  /** Which set is going ON the rack, matching storage_contracts.season. */
  season: "summer" | "winter";
  label: string;
  detail: string;
  startsAt: number;
  endsAt: number;
};

/**
 * The two seasons a shopper can book into, derived from today's date rather
 * than hard-coded: before the October changeover the next thing to go on the
 * rack is the summer set, after it the winter set.
 */
export function storageSeasonOptions(from: Date = new Date()): StorageSeasonOption[] {
  const { year, month } = torontoParts(from.getTime());
  // The winter storage season (summer tires racked) opens 1 October.
  const winterSeasonYear = month >= 10 ? year : year - 1;
  const options: StorageSeasonOption[] = [];

  const pushWinter = (openYear: number) => {
    options.push({
      key: `winter-${openYear}`,
      season: "summer",
      label: `Winter ${openYear}/${String(openYear + 1).slice(2)} — we rack your summer set`,
      detail: `On the rack 1 Oct ${openYear} to 30 Apr ${openYear + 1}. Swap back in the spring.`,
      startsAt: torontoToUtc(openYear, 10, 1, 8),
      endsAt: torontoToUtc(openYear + 1, 4, 30, 17),
    });
  };
  const pushSummer = (openYear: number) => {
    options.push({
      key: `summer-${openYear}`,
      season: "winter",
      label: `Summer ${openYear} — we rack your winter set`,
      detail: `On the rack 1 May ${openYear} to 30 Sep ${openYear}. Swap back in the autumn.`,
      startsAt: torontoToUtc(openYear, 5, 1, 8),
      endsAt: torontoToUtc(openYear, 9, 30, 17),
    });
  };

  if (month >= 10) {
    pushWinter(winterSeasonYear);
    pushSummer(winterSeasonYear + 1);
  } else if (month >= 5) {
    pushWinter(year);
    pushSummer(year + 1);
  } else {
    pushSummer(year);
    pushWinter(year);
  }

  return options;
}

/**
 * Next free rack position, in the seed's own `B-14-03` scheme: block A–C,
 * rack 01–20, shelf 01–04.
 */
export async function nextStorageBay(): Promise<string> {
  const rows = await db
    .select({ bay: storageContracts.bay, status: storageContracts.status })
    .from(storageContracts);
  const occupied = new Set(
    rows.filter((row) => row.status === "active" || row.status === "awaiting_dropoff" || row.status === "ready_for_swap").map((row) => row.bay),
  );
  for (const block of ["A", "B", "C"]) {
    for (let rack = 1; rack <= 20; rack++) {
      for (let shelf = 1; shelf <= 4; shelf++) {
        const bay = `${block}-${String(rack).padStart(2, "0")}-${String(shelf).padStart(2, "0")}`;
        if (!occupied.has(bay)) return bay;
      }
    }
  }
  // 240 positions is the whole building; overflow goes to the mezzanine list.
  return `M-01-${String(occupied.size % 99).padStart(2, "0")}`;
}
