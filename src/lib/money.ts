/**
 * Money, for the whole storefront.
 *
 * Every monetary value in this codebase is an INTEGER NUMBER OF CENTS, CAD,
 * and is named `somethingCents`. There are no floats in the money path: floats
 * lose a cent somewhere between a 4-tire bundle discount and the HST line, and
 * a demo that is off by a cent is a demo the client stops trusting.
 *
 * Rounding happens exactly once, at the point a rate is applied, and it rounds
 * half away from zero so that applying a discount and reversing it are
 * symmetric.
 */

/** Ontario HST. Applied to the post-discount subtotal plus eco fees. */
export const HST_RATE = 0.13;

/**
 * Ontario tire stewardship / recycling fee, charged per tire, itemised
 * separately from the tire price and itself taxable.
 */
export const ECO_FEE_CENTS_PER_TIRE = 585;

/** Largest value we will treat as money: $10,000,000.00. Anything past this is a bug. */
const MAX_CENTS = 1_000_000_000;

const cadFormatter = new Intl.NumberFormat("en-CA", {
  style: "currency",
  currency: "CAD",
  currencyDisplay: "symbol",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function assertCents(cents: number, label = "cents"): number {
  if (!Number.isFinite(cents)) {
    throw new TypeError(`${label} must be a finite number, received ${String(cents)}`);
  }
  if (!Number.isInteger(cents)) {
    throw new TypeError(`${label} must be an integer number of cents, received ${cents}`);
  }
  if (Math.abs(cents) > MAX_CENTS) {
    throw new RangeError(`${label} out of range: ${cents}`);
  }
  return cents;
}

/**
 * Math.round breaks ties toward +Infinity, so -0.5 becomes -0 while 0.5
 * becomes 1. For money we want ties to break away from zero instead, so a
 * refund is the exact negative of the charge it reverses.
 */
function roundHalfAwayFromZero(value: number): number {
  return value < 0 ? -Math.round(-value) : Math.round(value);
}

/** `24995` -> `"$249.95"`. The single display helper; never hand-format money. */
export function formatCents(cents: number): string {
  return cadFormatter.format(assertCents(cents) / 100);
}

/** `24995` -> `"249.95"`. For inputs, CSV exports and machine-read fields. */
export function formatCentsPlain(cents: number): string {
  return (assertCents(cents) / 100).toFixed(2);
}

/** `-1500` -> `"-$15.00"`, `1500` -> `"+$15.00"`. For discount and adjustment rows. */
export function formatCentsSigned(cents: number): string {
  assertCents(cents);
  return cents > 0 ? `+${formatCents(cents)}` : formatCents(cents);
}

/** `249.95` -> `24995`. Only for parsing operator input and seed data, never for arithmetic. */
export function centsFromDollars(dollars: number): number {
  if (!Number.isFinite(dollars)) {
    throw new TypeError(`dollars must be a finite number, received ${String(dollars)}`);
  }
  return assertCents(roundHalfAwayFromZero(dollars * 100));
}

/**
 * `rate` is a fraction: 0.13 is 13%. Returns whole cents, rounded half away
 * from zero.
 *
 * The rate is converted to basis points first so that 0.13 becomes exactly
 * 1300 and the 0.1 + 0.2 class of binary drift cannot survive into the single
 * rounding step.
 */
export function percentOf(cents: number, rate: number): number {
  assertCents(cents);
  if (!Number.isFinite(rate)) {
    throw new TypeError(`rate must be a finite number, received ${String(rate)}`);
  }
  return percentOfBps(cents, Math.round(rate * 10_000));
}

/**
 * Basis-point variant. Promotion rules store percentages as integer bps
 * (1000 = 10%) precisely so no percentage ever round-trips through a float.
 */
export function percentOfBps(cents: number, bps: number): number {
  assertCents(cents);
  if (!Number.isInteger(bps)) {
    throw new TypeError(`bps must be an integer, received ${bps}`);
  }
  return roundHalfAwayFromZero((cents * bps) / 10_000);
}

/** Ontario HST on a taxable base. */
export function taxOn(taxableCents: number): number {
  return percentOf(taxableCents, HST_RATE);
}

/** Recycling fee for a number of physical tires. Services carry no eco fee. */
export function ecoFeeFor(tireQty: number): number {
  if (!Number.isInteger(tireQty) || tireQty < 0) {
    throw new TypeError(`tireQty must be a non-negative integer, received ${tireQty}`);
  }
  return tireQty * ECO_FEE_CENTS_PER_TIRE;
}

/** Sum that stays honest about integers. */
export function sumCents(values: readonly number[]): number {
  return assertCents(values.reduce((total, value) => total + assertCents(value), 0));
}

/** Never let a discount push a line negative. */
export function clampCents(cents: number, min = 0, max = MAX_CENTS): number {
  return Math.min(Math.max(assertCents(cents), min), max);
}

/**
 * Split `cents` across `parts` without losing or inventing a cent — the
 * remainder is spread one cent at a time over the leading parts. Used when an
 * order-level discount has to be attributed back to individual lines.
 */
export function allocateCents(cents: number, parts: number): number[] {
  assertCents(cents);
  if (!Number.isInteger(parts) || parts <= 0) {
    throw new TypeError(`parts must be a positive integer, received ${parts}`);
  }
  const base = Math.trunc(cents / parts);
  let remainder = cents - base * parts;
  const step = remainder < 0 ? -1 : 1;
  return Array.from({ length: parts }, () => {
    if (remainder !== 0) {
      remainder -= step;
      return base + step;
    }
    return base;
  });
}

/**
 * Split `cents` in proportion to `weights` (typically line subtotals), again
 * without losing a cent. Largest-remainder method: floor everything, then hand
 * the leftover cents to the lines with the biggest fractional claim.
 */
export function allocateCentsByWeight(cents: number, weights: readonly number[]): number[] {
  assertCents(cents);
  if (weights.length === 0) return [];
  const totalWeight = weights.reduce((total, weight) => total + weight, 0);
  if (totalWeight <= 0) return allocateCents(cents, weights.length);

  const exact = weights.map((weight) => (cents * weight) / totalWeight);
  const floored = exact.map((value) => Math.trunc(value));
  let remainder = cents - floored.reduce((total, value) => total + value, 0);
  const step = remainder < 0 ? -1 : 1;

  const order = exact
    .map((value, index) => ({ index, fraction: Math.abs(value - Math.trunc(value)) }))
    .sort((a, b) => b.fraction - a.fraction);

  for (const { index } of order) {
    if (remainder === 0) break;
    floored[index] += step;
    remainder -= step;
  }
  return floored;
}
