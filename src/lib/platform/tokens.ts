import "server-only";

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Bearer tokens: sessions, emailed links, guest order access, unsubscribe.
 *
 * ── THE ONE RULE ────────────────────────────────────────────────────────────
 * The database stores `hashToken(token)`, never the token. Whoever holds the
 * token can act; whoever can read the database cannot. Every kind of token in
 * this app follows that rule through these three functions, so there is no
 * second, slightly different implementation to get wrong.
 *
 * SHA-256 rather than scrypt is deliberate: these tokens are 256 bits of CSPRNG
 * output, so there is no dictionary to attack and a slow hash would only add
 * latency to every request that reads a session.
 * ────────────────────────────────────────────────────────────────────────────
 */

/** 32 bytes of randomness, base64url: 43 URL-safe characters, ~256 bits. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** What the database stores in place of a token. Hex SHA-256. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Compare two hex digests in constant time. For the rare case where a digest
 * is compared in code rather than matched by an indexed equality lookup.
 */
export function digestsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

/** A token's plausible shape, checked before it costs a database round trip. */
export function looksLikeToken(value: unknown, minLength = 32, maxLength = 128): value is string {
  return (
    typeof value === "string" &&
    value.length >= minLength &&
    value.length <= maxLength &&
    /^[A-Za-z0-9_-]+$/.test(value)
  );
}
