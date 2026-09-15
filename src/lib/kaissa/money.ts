/**
 * Kaissa money at the wire boundary. Pure and client-safe.
 *
 * Kaissa speaks CAD dollars as JSON numbers; this codebase speaks integer
 * cents. Every Kaissa amount is converted here the moment it arrives, and
 * converted back here only while a request body is being built. Nothing in
 * between ever adds a dollar float.
 */

/** Two decimal places survive a double exactly up to 15 significant digits. */
const MAX_WIRE_CENTS = 1e15;

/**
 * `226.46` or `"226.46"` -> `22646`. Null for anything that is not a finite
 * amount: Kaissa sends numbers, but the spec says to parse with Number() in
 * case one arrives as a string.
 */
export function centsFromKaissa(value: unknown): number | null {
  let dollars: number;
  if (typeof value === "number") {
    dollars = value;
  } else if (typeof value === "string" && value.trim() !== "") {
    dollars = Number(value);
  } else {
    return null;
  }
  if (!Number.isFinite(dollars)) return null;
  const cents = Math.round(dollars * 100);
  if (!Number.isSafeInteger(cents)) return null;
  // Math.round(-0.001 * 100) is -0, which Intl formats as "-$0.00".
  return cents === 0 ? 0 : cents;
}

/**
 * `102360` -> `1023.6`: a JSON number with at most two decimals, for a request
 * body only. Throws on anything that is not a non-negative integer of cents,
 * because Kaissa silently turns a bad total into 0.
 */
export function kaissaAmount(cents: number): number {
  if (typeof cents !== "number" || !Number.isSafeInteger(cents)) {
    throw new TypeError(`Kaissa amounts must be built from integer cents, received ${String(cents)}`);
  }
  if (cents < 0) {
    throw new RangeError(`Kaissa amounts cannot be negative, received ${cents}`);
  }
  if (cents > MAX_WIRE_CENTS) {
    throw new RangeError(`Kaissa amount out of range: ${cents}`);
  }
  return cents === 0 ? 0 : cents / 100;
}
