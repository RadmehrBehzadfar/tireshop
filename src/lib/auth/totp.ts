import "server-only";

import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

import { and, eq, isNull } from "drizzle-orm";

import { SHOP } from "@/components/shop/shop-info";
import { db, sessions, users, type Db, type Tx } from "@/db";
import { digestsEqual, hashToken } from "@/lib/platform/tokens";

/**
 * Two-step sign-in for owner and staff: time-based one-time codes (RFC 6238).
 *
 * ── THE ALGORITHM ───────────────────────────────────────────────────────────
 * TOTP is HOTP (RFC 4226) over a counter that is the number of 30-second
 * steps since the Unix epoch: HMAC-SHA-1 of the counter under a shared secret,
 * dynamically truncated to six digits. Every authenticator app speaks exactly
 * this (SHA-1, 30 s, 6 digits), so those are the only parameters enrolment
 * ever uses; the others exist so the RFC's own test vectors can be run.
 * A code is accepted one step either side of now, for clock drift.
 *
 * ── THE SECRET AT REST ──────────────────────────────────────────────────────
 * Sessions and reset links are hashed, so a database read gives away nothing
 * reusable. A TOTP secret cannot be hashed — the server needs it to compute
 * the code — so it is ENCRYPTED with AES-256-GCM under APP_ENCRYPTION_KEY,
 * which lives in the deployment's environment and never in the database.
 * Without the key there is no enrolment at all: refusing is better than
 * storing a second factor in plain text next to the first.
 *
 * The encrypted blob also carries the last accepted time step. Accepting a
 * code rewrites the blob with a conditional UPDATE (`where totp_secret_enc =
 * <the blob that was read>`), so a code is good exactly once: a replay in the
 * same 30 seconds finds its step already spent, and two simultaneous
 * submissions of one code cannot both win the write.
 *
 * ── RECOVERY CODES ──────────────────────────────────────────────────────────
 * Ten one-time codes are shown once, at enrolment, and only their SHA-256 is
 * kept (users.totp_recovery_hashes). Each is 60 random bits; spending one is
 * the same conditional-update trick on the list.
 *
 * ── WHEN SOMEBODY LOSES THEIR PHONE ─────────────────────────────────────────
 * Staff: the owner clears their second factor (clearTwoFactor) and they enrol
 * again at next sign-in. The owner: `npm run db:create-owner -- --force`, run
 * by whoever holds the production database credentials, which clears it too.
 * There is deliberately no self-service path around the second factor.
 * ────────────────────────────────────────────────────────────────────────────
 */

/* ────────────────────────────────────────────────────────────────────────────
   RFC 4648 base32 — how authenticator apps take a secret
   ──────────────────────────────────────────────────────────────────────────*/

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/** Tolerates lower case, spaces, dashes and `=` padding. Null on anything else. */
export function base32Decode(text: string): Buffer | null {
  const clean = text.toUpperCase().replace(/[\s=-]/g, "");
  if (clean.length === 0) return null;
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index === -1) return null;
    value = ((value << 5) | index) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/* ────────────────────────────────────────────────────────────────────────────
   HOTP / TOTP
   ──────────────────────────────────────────────────────────────────────────*/

export type TotpAlgorithm = "sha1" | "sha256" | "sha512";

/** RFC 4226 section 5.3: HMAC, dynamic truncation, modulo 10^digits. */
export function hotp(key: Uint8Array, counter: number, digits = 6, algorithm: TotpAlgorithm = "sha1"): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac(algorithm, key).update(message).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const binary =
    ((mac[offset]! & 0x7f) << 24) | (mac[offset + 1]! << 16) | (mac[offset + 2]! << 8) | mac[offset + 3]!;
  return String(binary % 10 ** digits).padStart(digits, "0");
}

/** The parameters every authenticator app uses. Enrolment never changes them. */
export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** Steps either side of now that still count, for a phone whose clock is a little out. */
export const TOTP_WINDOW = 1;

export function timeStep(nowMs: number, stepSeconds = TOTP_STEP_SECONDS): number {
  return Math.floor(nowMs / 1000 / stepSeconds);
}

/** RFC 6238: the code for the step containing `nowMs`. */
export function totpCode(
  key: Uint8Array,
  nowMs: number,
  options: { digits?: number; algorithm?: TotpAlgorithm; stepSeconds?: number } = {},
): string {
  return hotp(key, timeStep(nowMs, options.stepSeconds), options.digits ?? TOTP_DIGITS, options.algorithm);
}

function sameCode(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * The step a code belongs to, if it is valid within the window and newer than
 * `lastStep` (the replay guard); otherwise null.
 */
export function matchTotp(key: Uint8Array, code: string, nowMs: number, lastStep: number | null): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const current = timeStep(nowMs);
  let matched: number | null = null;
  // Every candidate is computed and compared, so timing does not say which one matched.
  for (let step = current - TOTP_WINDOW; step <= current + TOTP_WINDOW; step += 1) {
    if (sameCode(hotp(key, step), code) && (lastStep === null || step > lastStep) && matched === null) {
      matched = step;
    }
  }
  return matched;
}

/* ────────────────────────────────────────────────────────────────────────────
   Encryption at rest
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * APP_ENCRYPTION_KEY: 32 bytes, as 64 hex characters or base64/base64url.
 * Generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
 */
export function parseEncryptionKey(raw: string | Buffer | null | undefined): Buffer | null {
  if (Buffer.isBuffer(raw)) return raw.length === 32 ? raw : null;
  const value = (raw ?? "").trim();
  if (!value) return null;
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, "hex");
  if (/^[A-Za-z0-9+/_-]{43,44}={0,2}$/.test(value)) {
    const bytes = Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    if (bytes.length === 32) return bytes;
  }
  return null;
}

/** The deployment's key, or null when it is missing or malformed. */
export function encryptionKey(): Buffer | null {
  return parseEncryptionKey(process.env.APP_ENCRYPTION_KEY);
}

/** Why two-step sign-in cannot work on this deployment, as a sentence, or null. */
export function twoFactorProblem(): string | null {
  const raw = (process.env.APP_ENCRYPTION_KEY ?? "").trim();
  if (!raw) return "APP_ENCRYPTION_KEY is not set, so authenticator secrets cannot be stored.";
  if (!encryptionKey()) return "APP_ENCRYPTION_KEY is not 32 bytes (64 hex characters or base64).";
  return null;
}

type TotpState = { secret: string; lastStep: number | null };

const BLOB_VERSION = "v1";

/** Additional data: a blob copied onto another user's row does not decrypt. */
function aad(userId: number): Buffer {
  return Buffer.from(`fh-totp:${userId}`);
}

export function sealTotpState(state: TotpState, userId: number, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad(userId));
  const body = Buffer.concat([cipher.update(JSON.stringify({ s: state.secret, l: state.lastStep }), "utf8"), cipher.final()]);
  return `${BLOB_VERSION}.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
}

/** Null when the blob is missing, tampered with, or sealed under another key or user. */
export function openTotpState(blob: string | null, userId: number, key: Buffer): TotpState | null {
  if (!blob || !blob.startsWith(`${BLOB_VERSION}.`)) return null;
  try {
    const raw = Buffer.from(blob.slice(BLOB_VERSION.length + 1), "base64url");
    if (raw.length < 12 + 16 + 2) return null;
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    decipher.setAAD(aad(userId));
    decipher.setAuthTag(raw.subarray(12, 28));
    const text = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(text) as { s?: unknown; l?: unknown };
    if (typeof parsed.s !== "string" || !base32Decode(parsed.s)) return null;
    return { secret: parsed.s, lastStep: typeof parsed.l === "number" ? parsed.l : null };
  } catch {
    return null;
  }
}

/* ────────────────────────────────────────────────────────────────────────────
   Recovery codes
   ──────────────────────────────────────────────────────────────────────────*/

export const RECOVERY_CODE_COUNT = 10;
/** No 0/O or 1/I: these get read off paper. 32 symbols, 12 of them: 60 bits. */
const RECOVERY_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

function newRecoveryCode(): string {
  let code = "";
  for (let index = 0; index < 12; index += 1) code += RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)];
  return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`;
}

function normaliseRecoveryCode(input: string): string | null {
  const clean = input.toUpperCase().replace(/[\s-]/g, "");
  return /^[2-9A-HJ-NP-Z]{12}$/.test(clean) ? clean : null;
}

function recoveryHash(code: string): string {
  return hashToken(`fh-recovery:${normaliseRecoveryCode(code) ?? code}`);
}

function newRecoverySet(): { codes: string[]; hashes: string } {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode);
  return { codes, hashes: JSON.stringify(codes.map(recoveryHash)) };
}

function parseHashes(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

/* ────────────────────────────────────────────────────────────────────────────
   Enrolment
   ──────────────────────────────────────────────────────────────────────────*/

/** `otpauth://` — what an authenticator app's "enter a setup key" or a QR code carries. */
export function totpUri(secret: string, accountEmail: string): string {
  const issuer = SHOP.operatingName;
  const label = encodeURIComponent(`${issuer}:${accountEmail}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/** "ABCD EFGH …" — a secret a person can type without losing their place. */
export function groupSecret(secret: string): string {
  return secret.replace(/(.{4})/g, "$1 ").trim();
}

async function loadFactor(userId: number, executor: Db | Tx = db) {
  const [row] = await executor
    .select({
      email: users.email,
      role: users.role,
      totpSecretEnc: users.totpSecretEnc,
      totpEnabledAt: users.totpEnabledAt,
      totpRecoveryHashes: users.totpRecoveryHashes,
      deletedAt: users.deletedAt,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row && row.deletedAt === null ? row : null;
}

export type EnrolmentStart =
  | { ok: true; secret: string; uri: string }
  | { ok: false; reason: "no_key" | "already_enabled" | "no_user" };

/**
 * Begin enrolment: a secret the person puts in their app. Not active until a
 * code from it is confirmed. Reloading the page shows the SAME pending secret
 * rather than minting a new one, so an app set up from the first load still
 * works.
 */
export async function startTotpEnrolment(userId: number): Promise<EnrolmentStart> {
  const key = encryptionKey();
  if (!key) return { ok: false, reason: "no_key" };

  const row = await loadFactor(userId);
  if (!row) return { ok: false, reason: "no_user" };
  if (row.totpEnabledAt !== null) return { ok: false, reason: "already_enabled" };

  const pending = openTotpState(row.totpSecretEnc, userId, key);
  if (pending) return { ok: true, secret: pending.secret, uri: totpUri(pending.secret, row.email) };

  const secret = base32Encode(randomBytes(20));
  const written = await db
    .update(users)
    .set({ totpSecretEnc: sealTotpState({ secret, lastStep: null }, userId, key), updatedAt: Date.now() })
    .where(and(eq(users.id, userId), isNull(users.totpEnabledAt)))
    .returning({ id: users.id });
  if (written.length === 0) return { ok: false, reason: "already_enabled" };

  return { ok: true, secret, uri: totpUri(secret, row.email) };
}

export type EnrolmentResult =
  | { ok: true; recoveryCodes: string[] }
  | { ok: false; reason: "no_key" | "not_started" | "already_enabled" | "bad_code" };

/**
 * Finish enrolment with a code from the app. On success the factor is live and
 * the ten recovery codes are returned — the only time they exist in plain text.
 */
export async function confirmTotpEnrolment(userId: number, code: string, now = Date.now()): Promise<EnrolmentResult> {
  const key = encryptionKey();
  if (!key) return { ok: false, reason: "no_key" };

  const row = await loadFactor(userId);
  if (!row) return { ok: false, reason: "not_started" };
  if (row.totpEnabledAt !== null) return { ok: false, reason: "already_enabled" };

  const state = openTotpState(row.totpSecretEnc, userId, key);
  if (!state) return { ok: false, reason: "not_started" };

  const step = matchTotp(base32Decode(state.secret)!, code.replace(/\s/g, ""), now, state.lastStep);
  if (step === null) return { ok: false, reason: "bad_code" };

  const recovery = newRecoverySet();
  const written = await db
    .update(users)
    .set({
      totpSecretEnc: sealTotpState({ secret: state.secret, lastStep: step }, userId, key),
      totpEnabledAt: now,
      totpRecoveryHashes: recovery.hashes,
      updatedAt: now,
    })
    .where(and(eq(users.id, userId), isNull(users.totpEnabledAt), eq(users.totpSecretEnc, row.totpSecretEnc!)))
    .returning({ id: users.id });
  if (written.length === 0) return { ok: false, reason: "already_enabled" };

  return { ok: true, recoveryCodes: recovery.codes };
}

/* ────────────────────────────────────────────────────────────────────────────
   Sign-in
   ──────────────────────────────────────────────────────────────────────────*/

export type SecondFactorResult =
  | { ok: true; method: "totp" | "recovery"; recoveryCodesLeft: number }
  | { ok: false; reason: "no_key" | "not_enrolled" | "bad_code" };

/**
 * Check a six-digit code, or a recovery code, for a user with a live factor.
 * Each code works once.
 */
export async function verifySecondFactor(userId: number, input: string, now = Date.now()): Promise<SecondFactorResult> {
  const key = encryptionKey();
  if (!key) return { ok: false, reason: "no_key" };

  const row = await loadFactor(userId);
  if (!row || row.totpEnabledAt === null || !row.totpSecretEnc) return { ok: false, reason: "not_enrolled" };

  const hashes = parseHashes(row.totpRecoveryHashes);
  const digits = input.replace(/[\s-]/g, "");

  if (/^\d{6}$/.test(digits)) {
    const state = openTotpState(row.totpSecretEnc, userId, key);
    if (!state) return { ok: false, reason: "no_key" };
    const step = matchTotp(base32Decode(state.secret)!, digits, now, state.lastStep);
    if (step === null) return { ok: false, reason: "bad_code" };

    // Conditional on the blob that was read: a replay, or a twin request with
    // the same code, finds the blob already rewritten and matches nothing.
    const written = await db
      .update(users)
      .set({ totpSecretEnc: sealTotpState({ secret: state.secret, lastStep: step }, userId, key), updatedAt: now })
      .where(and(eq(users.id, userId), eq(users.totpSecretEnc, row.totpSecretEnc)))
      .returning({ id: users.id });
    if (written.length === 0) return { ok: false, reason: "bad_code" };
    return { ok: true, method: "totp", recoveryCodesLeft: hashes.length };
  }

  const recovery = normaliseRecoveryCode(input);
  if (!recovery) return { ok: false, reason: "bad_code" };
  const candidate = recoveryHash(recovery);
  let index = -1;
  hashes.forEach((stored, position) => {
    if (digestsEqual(stored, candidate) && index === -1) index = position;
  });
  if (index === -1) return { ok: false, reason: "bad_code" };

  const remaining = hashes.filter((_, position) => position !== index);
  const written = await db
    .update(users)
    .set({ totpRecoveryHashes: JSON.stringify(remaining), updatedAt: now })
    .where(and(eq(users.id, userId), eq(users.totpRecoveryHashes, row.totpRecoveryHashes!)))
    .returning({ id: users.id });
  if (written.length === 0) return { ok: false, reason: "bad_code" };
  return { ok: true, method: "recovery", recoveryCodesLeft: remaining.length };
}

/** How many unused recovery codes an account has left. */
export async function recoveryCodesLeft(userId: number): Promise<number> {
  const row = await loadFactor(userId);
  return row ? parseHashes(row.totpRecoveryHashes).length : 0;
}

/**
 * A fresh set of ten recovery codes, replacing the old set, for someone who
 * proves they still hold the authenticator with a current code.
 */
export async function replaceRecoveryCodes(
  userId: number,
  code: string,
  now = Date.now(),
): Promise<{ ok: true; recoveryCodes: string[] } | { ok: false; reason: "no_key" | "not_enrolled" | "bad_code" }> {
  if (!/^\d{6}$/.test(code.replace(/\s/g, ""))) return { ok: false, reason: "bad_code" };
  const checked = await verifySecondFactor(userId, code, now);
  if (!checked.ok) return checked;
  const recovery = newRecoverySet();
  await db.update(users).set({ totpRecoveryHashes: recovery.hashes, updatedAt: now }).where(eq(users.id, userId));
  return { ok: true, recoveryCodes: recovery.codes };
}

/**
 * Remove an account's second factor and sign it out everywhere, so the next
 * sign-in enrols afresh. For the owner resetting a staff member who lost their
 * phone (the admin unit calls this behind ownerActor()). Pass `tx` to join a
 * transaction.
 */
export async function clearTwoFactor(userId: number, options: { tx?: Tx } = {}): Promise<void> {
  const executor = options.tx ?? db;
  const now = Date.now();
  await executor
    .update(users)
    .set({ totpSecretEnc: null, totpEnabledAt: null, totpRecoveryHashes: null, updatedAt: now })
    .where(eq(users.id, userId));
  await executor.delete(sessions).where(eq(sessions.userId, userId));
}

/**
 * Mark an account as enrolled directly, with a known secret. For TESTS and
 * operator scripts only — nothing in the app calls it. `key` defaults to
 * APP_ENCRYPTION_KEY (which a test sets itself); `secret` defaults to a fresh
 * one. Returns the secret, so a test can compute codes with totpCode().
 *
 * The /admin gate reads users.totp_enabled_at alone (see session.ts); this
 * also stores a real secret so the /login/verify step works end to end.
 */
export async function markTotpEnrolled(
  userId: number,
  options: { key?: string | Buffer; secret?: string; now?: number; executor?: Db | Tx } = {},
): Promise<{ secret: string; recoveryCodes: string[] }> {
  const key = parseEncryptionKey(options.key ?? process.env.APP_ENCRYPTION_KEY);
  if (!key) throw new Error("markTotpEnrolled: pass `key`, or set APP_ENCRYPTION_KEY to 32 bytes (64 hex characters).");
  const secret = options.secret ?? base32Encode(randomBytes(20));
  if (!base32Decode(secret)) throw new Error("markTotpEnrolled: `secret` is not base32.");
  const now = options.now ?? Date.now();
  const recovery = newRecoverySet();
  await (options.executor ?? db)
    .update(users)
    .set({
      totpSecretEnc: sealTotpState({ secret, lastStep: null }, userId, key),
      totpEnabledAt: now,
      totpRecoveryHashes: recovery.hashes,
      updatedAt: now,
    })
    .where(eq(users.id, userId));
  return { secret, recoveryCodes: recovery.codes };
}
