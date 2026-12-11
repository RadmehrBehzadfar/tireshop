/**
 * Password hashing for BandB.
 *
 * ┌──────────────────────────────────────────────────────────────────────────┐
 * │ THESE PARAMETERS ARE NOT A PREFERENCE.                                   │
 * │ src/db/seed/index.ts hashes every seeded account with this module, and   │
 * │ existing rows were hashed with exactly                                   │
 * │                                                                          │
 * │     salt = crypto.randomBytes(16)                                        │
 * │     hash = crypto.scryptSync(password, salt, 64)   // Node defaults:     │
 * │                                                    // N=16384, r=8, p=1  │
 * │                                                                          │
 * │ storing both hex, salt in its own column. Change the salt length, the    │
 * │ key length or the cost parameters here and not one seeded account can    │
 * │ sign in. src/db/schema.ts carries the same warning.                      │
 * └──────────────────────────────────────────────────────────────────────────┘
 *
 * A password is never logged, never returned from a function, and never put
 * in an error message.
 */

import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

/** Bytes of random salt. Every stored credential depends on it. */
export const SALT_BYTES = 16;
/** Bytes of derived key. Every stored credential depends on it. */
export const KEY_BYTES = 64;

/* The length bounds live in ./password-rules so the sign-up and reset FORMS
   can state them: this module imports node:crypto and is therefore server-only,
   and a client component cannot reach it. Re-exported here so every existing
   call site keeps working. */
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "./password-rules";
export { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH };

export type StoredCredential = {
  passwordHash: string;
  passwordSalt: string;
};

// scrypt is CPU-bound and runs on the libuv threadpool. The async form keeps
// the request thread free; scryptSync would block every other request for the
// ~60ms a derivation takes.
const scryptAsync = promisify(scryptCallback) as (
  password: string,
  salt: Buffer,
  keylen: number,
) => Promise<Buffer>;

/** Hash a new password. Returns the two hex columns, ready to insert. */
export async function hashPassword(password: string): Promise<StoredCredential> {
  const salt = randomBytes(SALT_BYTES);
  const derived = await scryptAsync(password, salt, KEY_BYTES);
  return {
    passwordHash: derived.toString("hex"),
    passwordSalt: salt.toString("hex"),
  };
}

/**
 * Constant-time verification. Returns false rather than throwing on a
 * malformed stored credential, so a corrupt row is a failed login and not a
 * 500 on the sign-in page.
 */
export async function verifyPassword(
  password: string,
  credential: StoredCredential,
): Promise<boolean> {
  const expected = Buffer.from(credential.passwordHash, "hex");
  const salt = Buffer.from(credential.passwordSalt, "hex");

  // Buffer.from silently drops trailing garbage on malformed hex, so the
  // lengths are the real validation. timingSafeEqual throws on a length
  // mismatch, which would itself be a timing signal.
  if (expected.length !== KEY_BYTES || salt.length !== SALT_BYTES) return false;
  if (password.length === 0 || password.length > MAX_PASSWORD_LENGTH) return false;

  const actual = await scryptAsync(password, salt, KEY_BYTES);
  return timingSafeEqual(actual, expected);
}

/**
 * A structurally valid credential that matches nothing. Verifying against it
 * burns the same ~60ms scrypt derivation a real account would, so "no such
 * email" and "wrong password" cannot be told apart by response time. The
 * values are fixed literals rather than generated: generating them at module
 * load would cost a derivation on every cold start for no benefit.
 */
const DECOY: StoredCredential = {
  passwordSalt: "9f2c41b70e8a35d6c1740fb28e63a905",
  // 128 hex characters — exactly KEY_BYTES, or the length guard in
  // verifyPassword would short-circuit before doing any work.
  passwordHash:
    "b3d1f04a7c2e58916d4b0af37e5c82d9" +
    "41a06fb35d8e27c904b1f6a3e80d5c72" +
    "6e93a05c8f1d47b2093ec5a61f748d30" +
    "5c81e4a2079fb63d8e40c95172ab3f6d",
};

/** Spend a login's worth of CPU on an email that does not exist. */
export async function burnPasswordTiming(password: string): Promise<void> {
  await verifyPassword(password, DECOY);
}
