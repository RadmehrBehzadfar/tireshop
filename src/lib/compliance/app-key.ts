import "server-only";

import { hkdfSync } from "node:crypto";

/**
 * APP_ENCRYPTION_KEY, and the sub-keys compliance derives from it.
 *
 * Kept apart from unsubscribe.ts so consent.ts can derive a key without an
 * import cycle (unsubscribe.ts imports consent.ts).
 */

/**
 * APP_ENCRYPTION_KEY as 32 bytes, by the rule every user of the key shares
 * (decodeEncryptionKey in src/lib/platform/boot.ts): 64 hex characters, or
 * base64/base64url of exactly 32 bytes. A copy rather than an import because
 * boot.ts pulls in every subsystem's configuration (email, chat, Kaissa, the
 * error reporter) and this module is imported by the jobs that send email; a
 * test pins the two to the same answers so they cannot drift.
 */
export function decodeKey(raw: string | null | undefined): Buffer | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  if (/^[0-9a-f]{64}$/i.test(value)) return Buffer.from(value, "hex");
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) {
    const bytes = Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    if (bytes.length === 32) return bytes;
  }
  return null;
}

/**
 * A sub-key of APP_ENCRYPTION_KEY for one purpose, by HKDF-SHA256 under that
 * purpose's own label, so no feature ever uses the raw key (which also
 * encrypts TOTP secrets). Null when the key is missing or malformed.
 */
export function deriveAppKey(label: string, length: number): Buffer | null {
  const secret = decodeKey(process.env.APP_ENCRYPTION_KEY);
  if (!secret) return null;
  return Buffer.from(hkdfSync("sha256", secret, Buffer.from("fahrenheit-tire", "utf8"), label, length));
}
