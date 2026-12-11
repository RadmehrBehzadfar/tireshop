import "server-only";

import { eq, lt, sql } from "drizzle-orm";

import { db, rateLimits } from "@/db";

/**
 * A fixed-window attempt counter that holds across every copy of the app.
 *
 * ── WHY THE DATABASE ────────────────────────────────────────────────────────
 * A serverless deployment runs many copies of the app at once, and each one
 * used to keep its own in-memory count. "Ten sign-in attempts" was ten per
 * copy — with a dozen warm instances, no limit at all. The count now lives in
 * one row per caller, and each attempt is ONE atomic statement: an upsert that
 * either starts a fresh window or increments the current one, and returns the
 * new count. Two requests arriving together cannot both read "9" and both
 * write "10".
 * ────────────────────────────────────────────────────────────────────────────
 *
 * Keys are namespaced by the caller: "login:acct:42", "login:ip:1.2.3.4",
 * "chat:ip:...". Keep personal data out of them — an account id, not an email.
 */

export type RateVerdict = {
  allowed: boolean;
  /** Attempts counted in the current window, including this one. */
  count: number;
  resetAt: number;
  /** Zero when allowed. */
  retryAfterSeconds: number;
};

/**
 * Count one attempt against `key` and say whether it is within `limit` for a
 * window of `windowMs`. Counts the attempt either way: a caller already over
 * the line does not earn a fresh allowance by trying again.
 */
export async function hit(key: string, limit: number, windowMs: number, now = Date.now()): Promise<RateVerdict> {
  const fresh = now + windowMs;

  /* In ON CONFLICT DO UPDATE every column reference in SET reads the EXISTING
     row, and all SET expressions see the same old values — so both CASEs agree
     on whether the window has expired. */
  const [row] = await db
    .insert(rateLimits)
    .values({ key, count: 1, resetAt: fresh, updatedAt: now })
    .onConflictDoUpdate({
      target: rateLimits.key,
      set: {
        count: sql`case when ${rateLimits.resetAt} <= ${now} then 1 else ${rateLimits.count} + 1 end`,
        resetAt: sql`case when ${rateLimits.resetAt} <= ${now} then ${fresh} else ${rateLimits.resetAt} end`,
        updatedAt: now,
      },
    })
    .returning({ count: rateLimits.count, resetAt: rateLimits.resetAt });

  const count = row?.count ?? 1;
  const resetAt = row?.resetAt ?? fresh;
  const allowed = count <= limit;
  return {
    allowed,
    count,
    resetAt,
    retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((resetAt - now) / 1000)),
  };
}

/** Forget a caller's count. For a genuine success that should not count against them. */
export async function clear(key: string): Promise<void> {
  await db.delete(rateLimits).where(eq(rateLimits.key, key));
}

/** Housekeeping: drop windows that have ended. Called by the retention job. */
export async function purgeExpired(now = Date.now()): Promise<number> {
  const removed = await db
    .delete(rateLimits)
    .where(lt(rateLimits.resetAt, now))
    .returning({ key: rateLimits.key });
  return removed.length;
}

/** "in a minute", "in 12 minutes", "in 2 hours" — for a message a person reads. */
export function retryWording(retryAfterSeconds: number): string {
  if (retryAfterSeconds <= 90) return "in a minute";
  const minutes = Math.ceil(retryAfterSeconds / 60);
  if (minutes < 60) return `in ${minutes} minutes`;
  const hours = Math.ceil(minutes / 60);
  return `in ${hours} hour${hours === 1 ? "" : "s"}`;
}
