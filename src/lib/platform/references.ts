import "server-only";

import { randomInt } from "node:crypto";

/**
 * The human references printed on invoices, bay tags and emails.
 *
 * One definition, used by checkout, the seed and every check that recognises
 * a reference. The old code minted "FH-" in checkout and "FT-" in the seed,
 * and hard-wired the guest access check to one of them — so a rename of the
 * business would have locked guests out of their own confirmations.
 *
 *   order        {PREFIX}-{6 Crockford chars}   FT-7K2M9Q   not guessable, not a secret
 *   appointment  APT-{year}-{0000}              APT-2026-0417
 *   storage      STG-{year}-{0000}              STG-2026-0031
 *
 * An order reference is NOT an access credential. Guests reach their order
 * through a separate 256-bit token (orders.accessTokenHash); the reference is
 * only what a person reads out over the phone. Appointment and storage numbers
 * come from database sequences, so two checkouts at once never mint the same
 * one.
 */

/** Crockford base32: no I, L, O or U, so it survives being read aloud. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * Two or three capital letters from the business name: BB, for BandB, unless
 * ORDER_REFERENCE_PREFIX says otherwise; existing orders keep the reference they were
 * issued with, because a reference is stored, never recomputed.
 */
export function orderReferencePrefix(): string {
  const raw = (process.env.ORDER_REFERENCE_PREFIX ?? "").trim().toUpperCase();
  return /^[A-Z]{2,3}$/.test(raw) ? raw : "BB";
}

/**
 * A fresh order reference. `pick` exists so the seed can draw from its
 * deterministic generator and produce the same demo data every run; checkout
 * uses the cryptographic default.
 */
export function orderReference(pick: (size: number) => number = randomInt): string {
  let tail = "";
  for (let index = 0; index < 6; index += 1) tail += ALPHABET[pick(ALPHABET.length)];
  return `${orderReferencePrefix()}-${tail}`;
}

/** Any well-formed order reference, whatever prefix it was issued under. */
export const ORDER_REFERENCE_PATTERN = /^[A-Z]{2,3}-[0-9A-HJKMNP-TV-Z]{6}$/;

export function isOrderReference(value: unknown): value is string {
  return typeof value === "string" && ORDER_REFERENCE_PATTERN.test(value);
}

function numbered(kind: "APT" | "STG", sequenceValue: number, year: number): string {
  return `${kind}-${year}-${String(sequenceValue).padStart(4, "0")}`;
}

/** From `nextval('appointment_reference_seq')`. */
export function appointmentReference(sequenceValue: number, year: number): string {
  return numbered("APT", sequenceValue, year);
}

/** From `nextval('storage_reference_seq')`. */
export function storageReference(sequenceValue: number, year: number): string {
  return numbered("STG", sequenceValue, year);
}
