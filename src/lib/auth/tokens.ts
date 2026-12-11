import "server-only";

import { and, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";

import { authTokens, db, users, type Tx } from "@/db";
import type { AuthTokenPurpose } from "@/db/enums";
import { siteOrigin } from "@/lib/platform/settings";
import { digestsEqual, hashToken, looksLikeToken, randomToken } from "@/lib/platform/tokens";

/**
 * One-time emailed tokens: password reset, email verification, staff invite,
 * email change. One table, one set of rules, so they cannot drift apart:
 *
 *   1. STORED HASHED. Only SHA-256 of the token is written; the plaintext
 *      exists in the email and nowhere else — not in email_outbox (the auth
 *      sender never stores a body, P-003), not in a log line, not in a
 *      dedupe key. A leaked backup yields no usable links.
 *   2. SINGLE USE. Spending one is a conditional UPDATE (`used_at IS NULL AND
 *      expires_at > now`) with RETURNING, so two simultaneous submissions
 *      cannot both succeed.
 *   3. SHORT LIVED, per purpose (TTL below).
 *   4. ONE AT A TIME. Issuing a token retires that user's outstanding tokens
 *      of the same purpose in the same transaction: a stolen older email is
 *      dead once the owner asks again.
 *   5. A CLOSED ACCOUNT RESOLVES NOTHING.
 */

const HOUR = 60 * 60_000;

export const AUTH_TOKEN_TTL_MS: Record<AuthTokenPurpose, number> = {
  password_reset: HOUR,
  verify_email: 48 * HOUR,
  staff_invite: 72 * HOUR,
  email_change: HOUR,
};

/** Where each kind of link lands. */
export const AUTH_TOKEN_PATHS: Record<AuthTokenPurpose, string> = {
  password_reset: "/reset/",
  verify_email: "/verify/",
  staff_invite: "/invite/",
  email_change: "/email-change/",
};

export type IssuedAuthToken = {
  /** The plaintext. Goes into one email and is then forgotten. */
  token: string;
  tokenId: number;
  expiresAt: number;
};

/**
 * Mint a token. Retires the user's outstanding tokens of the same purpose
 * first, in the same transaction (or the caller's, when `tx` is given).
 */
export async function issueAuthToken(
  input: {
    userId: number;
    purpose: AuthTokenPurpose;
    targetEmail?: string | null;
    ip?: string | null;
    now?: number;
  },
  tx?: Tx,
): Promise<IssuedAuthToken> {
  const now = input.now ?? Date.now();
  const token = randomToken();
  const expiresAt = now + AUTH_TOKEN_TTL_MS[input.purpose];

  const work = async (executor: Tx): Promise<IssuedAuthToken> => {
    await executor
      .update(authTokens)
      .set({ usedAt: now, updatedAt: now })
      .where(
        and(eq(authTokens.userId, input.userId), eq(authTokens.purpose, input.purpose), isNull(authTokens.usedAt)),
      );

    const [row] = await executor
      .insert(authTokens)
      .values({
        userId: input.userId,
        purpose: input.purpose,
        tokenHash: hashToken(token),
        targetEmail: input.targetEmail ? input.targetEmail.trim().toLowerCase() : null,
        expiresAt,
        requestedIp: input.ip ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: authTokens.id });

    return { token, tokenId: row!.id, expiresAt };
  };

  return tx ? work(tx) : db.transaction(work);
}

export type ResolvedAuthToken = {
  tokenId: number;
  userId: number;
  purpose: AuthTokenPurpose;
  targetEmail: string | null;
  expiresAt: number;
  /** The account as it is now, for the page the link lands on. */
  user: { email: string; name: string; role: string; emailVerifiedAt: number | null };
};

/**
 * Look a token up without spending it, for rendering the page it lands on.
 *
 * Null for anything that is not a live, unspent, unexpired token of this
 * purpose belonging to an open account — expired, used, closed, wrong purpose
 * or simply wrong. The caller must not tell the visitor which.
 */
export async function resolveAuthToken(
  token: unknown,
  purpose: AuthTokenPurpose,
  now = Date.now(),
): Promise<ResolvedAuthToken | null> {
  if (!looksLikeToken(token, 32, 128)) return null;

  const candidate = hashToken(token);
  const [row] = await db
    .select({
      id: authTokens.id,
      userId: authTokens.userId,
      purpose: authTokens.purpose,
      tokenHash: authTokens.tokenHash,
      targetEmail: authTokens.targetEmail,
      expiresAt: authTokens.expiresAt,
      usedAt: authTokens.usedAt,
      email: users.email,
      name: users.name,
      role: users.role,
      emailVerifiedAt: users.emailVerifiedAt,
      deletedAt: users.deletedAt,
    })
    .from(authTokens)
    .innerJoin(users, eq(users.id, authTokens.userId))
    .where(eq(authTokens.tokenHash, candidate))
    .limit(1);

  if (!row) return null;
  /* The lookup is already by exact hash; this makes the equality that
     authorises the change constant-time by construction. */
  if (!digestsEqual(row.tokenHash, candidate)) return null;
  if (row.purpose !== purpose) return null;
  if (row.usedAt !== null || row.expiresAt <= now || row.deletedAt !== null) return null;

  return {
    tokenId: row.id,
    userId: row.userId,
    purpose,
    targetEmail: row.targetEmail,
    expiresAt: row.expiresAt,
    user: { email: row.email, name: row.name, role: row.role, emailVerifiedAt: row.emailVerifiedAt },
  };
}

/**
 * Spend a token. False if it was already spent or has expired — which is how
 * a double submit, or a replay, is refused. Pass `tx` so the spend and the
 * change it authorises commit together.
 */
export async function consumeAuthToken(tokenId: number, options: { tx?: Tx; now?: number } = {}): Promise<boolean> {
  const now = options.now ?? Date.now();
  const spent = await (options.tx ?? db)
    .update(authTokens)
    .set({ usedAt: now, updatedAt: now })
    .where(and(eq(authTokens.id, tokenId), isNull(authTokens.usedAt), gt(authTokens.expiresAt, now)))
    .returning({ id: authTokens.id });
  return spent.length > 0;
}

/**
 * Retire a user's unspent tokens — all of them, or the purposes named. A
 * password change retires outstanding reset links (P-077); closing an account
 * retires everything. Returns how many were live.
 */
export async function retireAuthTokens(
  userId: number,
  options: { purposes?: AuthTokenPurpose[]; tx?: Tx; now?: number } = {},
): Promise<number> {
  const now = options.now ?? Date.now();
  const conditions = [eq(authTokens.userId, userId), isNull(authTokens.usedAt)];
  if (options.purposes?.length) conditions.push(inArray(authTokens.purpose, options.purposes));
  const retired = await (options.tx ?? db)
    .update(authTokens)
    .set({ usedAt: now, updatedAt: now })
    .where(and(...conditions))
    .returning({ id: authTokens.id });
  return retired.length;
}

/**
 * Retention: drop tokens spent or expired more than `olderThanDays` ago
 * (default 7). Nothing depends on them after that, and a token table is not
 * somewhere to keep a history of who forgot their password from which IP.
 */
export async function purgeSpentAuthTokens(options: { olderThanDays?: number; now?: number } = {}): Promise<number> {
  const now = options.now ?? Date.now();
  const cutoff = now - (options.olderThanDays ?? 7) * 24 * HOUR;
  const removed = await db
    .delete(authTokens)
    .where(or(lt(authTokens.usedAt, cutoff), lt(authTokens.expiresAt, cutoff)))
    .returning({ id: authTokens.id });
  return removed.length;
}

/**
 * The link a token goes out in, or null when this deployment has no public
 * origin (production without SITE_ORIGIN). A link to nowhere is never sent.
 */
export function authLink(purpose: AuthTokenPurpose, token: string): string | null {
  const origin = siteOrigin();
  return origin ? `${origin}${AUTH_TOKEN_PATHS[purpose]}${token}` : null;
}

/** Case-insensitive "is this address already an account's", for the email-change flow. */
export async function emailInUse(address: string, exceptUserId?: number): Promise<boolean> {
  const target = address.trim().toLowerCase();
  const [row] = await db
    .select({ id: users.id })
    .from(users)
    .where(
      exceptUserId === undefined
        ? eq(sql`lower(${users.email})`, target)
        : and(eq(sql`lower(${users.email})`, target), sql`${users.id} <> ${exceptUserId}`),
    )
    .limit(1);
  return Boolean(row);
}
