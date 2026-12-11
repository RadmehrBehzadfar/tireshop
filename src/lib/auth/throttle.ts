import "server-only";

import { hkdfSync, createHmac, randomBytes } from "node:crypto";

import { log } from "@/lib/platform/log";
import { hit, retryWording, type RateVerdict } from "@/lib/platform/rate-limit";

import { encryptionKey } from "./totp";

/**
 * The named attempt limits for every endpoint in the auth area.
 *
 * A thin layer over the shared, database-backed counter in
 * src/lib/platform/rate-limit.ts: one atomic upsert per attempt, so a limit
 * holds across every copy of the app instead of per warm instance (P-043).
 * This file only decides the buckets, their windows and their keys.
 *
 * Buckets are separate on purpose: a shared counter would let somebody lock a
 * victim out of password resets by hammering the sign-in form.
 *
 * KEYS HOLD IDS, NEVER EMAILS. A caller passes `ip(...)` or `account(id)`. A
 * sign-in for an address with no account still needs an account-shaped key —
 * otherwise "locked out" would only ever appear for real accounts, which is a
 * membership oracle — so `unknownAccount(email)` uses a KEYED digest of the
 * address (HMAC-SHA-256 under a key derived from APP_ENCRYPTION_KEY): the same
 * row for the same address, and not something anyone reading rate_limits can
 * test a guessed address against. A plain SHA-256 could be (review of P-043).
 *
 * AN UNKNOWN IP IS NOT A BUCKET. When no trusted header names the caller
 * (self-hosting without a proxy that sets one, or local development), every
 * visitor would share one "unknown" key and one person could spend the limit
 * for everybody. `attemptFromIp` skips the per-IP bucket instead, and says so
 * once in the log; the per-account and per-recipient buckets still hold. On
 * Vercel the edge always sets the header, so this never happens there.
 */

export type ThrottleRule = {
  /** How many attempts are allowed inside the window. */
  limit: number;
  windowMs: number;
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Wrong second-factor codes in a day, after a correct password, before the shop is told. */
export const TOTP_FAILURE_ALERT_AT = 5;

/**
 * The buckets, and why each one is set where it is.
 *
 * `register` is tight: a real person signs up once ever, so five in an hour
 * from one address is somebody running a script, and successes count too
 * (P-044) — only counting failures let one IP create unlimited accounts.
 * `reset-request` is per IP; `reset-email` is per RECIPIENT, so the reset form
 * cannot be used to mail-bomb one customer from many addresses.
 * `register-notice` is the same cap for the "you already have an account"
 * email a sign-up with a taken address sends (P-045).
 * `login-ip` spans every email tried from one address (password spraying);
 * `login-account` spans every address trying one account (P-043). Both count
 * every attempt, so a burst of parallel guesses cannot overshoot. A customer
 * locked out of their own account by somebody else can still reset their
 * password, which signs them straight in.
 * `totp` is per account: six digits and a ±30 s window is three live codes in
 * a million. Ten guesses per fifteen minutes alone would still allow 960 a day
 * (about 8% over a month for somebody who already has the password), so
 * `totp-day` caps the same attempts at 30 a day — about 0.3% over a month —
 * and `totp-failures` counts only WRONG codes, so the shop can be told when
 * somebody who knows a staff password is guessing codes (mfa-actions.ts).
 */
export const THROTTLES = {
  register: { limit: 5, windowMs: HOUR },
  "reset-request": { limit: 5, windowMs: HOUR },
  "reset-email": { limit: 3, windowMs: HOUR },
  "register-notice": { limit: 3, windowMs: HOUR },
  "reset-consume": { limit: 10, windowMs: 15 * MINUTE },
  "password-change": { limit: 10, windowMs: 15 * MINUTE },
  "account-delete": { limit: 5, windowMs: HOUR },
  "login-ip": { limit: 30, windowMs: 15 * MINUTE },
  "login-account": { limit: 20, windowMs: HOUR },
  totp: { limit: 10, windowMs: 15 * MINUTE },
  "totp-day": { limit: 30, windowMs: 24 * HOUR },
  "totp-failures": { limit: TOTP_FAILURE_ALERT_AT, windowMs: 24 * HOUR },
  "verify-resend": { limit: 3, windowMs: HOUR },
  "invite-accept": { limit: 10, windowMs: 15 * MINUTE },
  "email-change": { limit: 10, windowMs: 15 * MINUTE },
} satisfies Record<string, ThrottleRule>;

export type ThrottleName = keyof typeof THROTTLES;

export type ThrottleVerdict = RateVerdict;

/** A caller identified by IP. */
export function ip(address: string): string {
  return `ip:${address}`;
}

/** A caller identified by account id. */
export function account(userId: number): string {
  return `acct:${userId}`;
}

let fallbackKey: Buffer | null = null;

/**
 * The key the unknown-account digest is made under: a sub-key of
 * APP_ENCRYPTION_KEY (HKDF, so the TOTP key itself is never used for anything
 * else). Without that setting — development, tests — a random per-process key:
 * still not reversible, only not shared between instances.
 */
function digestKey(): Buffer {
  const master = encryptionKey();
  if (master) return Buffer.from(hkdfSync("sha256", master, "fahrenheit", "rate-limit-keys:v1", 32));
  if (!fallbackKey) {
    fallbackKey = randomBytes(32);
    log.warn("auth.rate_limit_key_ephemeral", { reason: "APP_ENCRYPTION_KEY unset" });
  }
  return fallbackKey;
}

/** An address with no account, as a key that is not the address. See the file comment. */
export function unknownAccount(email: string): string {
  const digest = createHmac("sha256", digestKey()).update(email.trim().toLowerCase()).digest("hex");
  return `acct:none:${digest.slice(0, 32)}`;
}

/** The rate_limits key a bucket and a caller make. Exported for tests. */
export function throttleKey(name: ThrottleName, caller: string): string {
  return `${name}:${caller}`;
}

/**
 * Record one attempt against a named bucket and say whether it may proceed.
 *
 * Counts the attempt either way, so a caller already over the line does not
 * get a fresh allowance every time they press the button — which is exactly
 * what a script does.
 */
export async function attempt(name: ThrottleName, caller: string, now = Date.now()): Promise<ThrottleVerdict> {
  const rule = THROTTLES[name];
  return hit(throttleKey(name, caller), rule.limit, rule.windowMs, now);
}

/**
 * One second-factor code attempt (verify, enrol, or replacing recovery codes),
 * counted against both the fifteen-minute and the daily per-account budget.
 * Refused if either is spent; the longer wait is the one reported.
 */
export async function attemptSecondFactor(userId: number, now = Date.now()): Promise<ThrottleVerdict> {
  const [short, daily] = await Promise.all([
    attempt("totp", account(userId), now),
    attempt("totp-day", account(userId), now),
  ]);
  if (!daily.allowed) return daily;
  return short;
}

let warnedUnknownIp = false;

/**
 * `attempt` for a per-IP bucket, given the caller's IP from requestClientIp()
 * (null when no trusted header names it). An unknown caller is not counted at
 * all rather than pooled with every other unknown caller — see the file
 * comment. Always allowed in that case.
 */
export async function attemptFromIp(
  name: ThrottleName,
  address: string | null,
  now = Date.now(),
): Promise<ThrottleVerdict> {
  if (address) return attempt(name, ip(address), now);
  if (!warnedUnknownIp) {
    warnedUnknownIp = true;
    log.warn("auth.client_ip_unknown", { bucket: name });
  }
  return { allowed: true, count: 0, resetAt: now, retryAfterSeconds: 0 };
}

/** Turn a refusal into something a person can read. */
export { retryWording };
