import "server-only";

import { and, eq, isNull, sql } from "drizzle-orm";

import { db, sessions, users } from "@/db";
import { log } from "@/lib/platform/log";

import { passwordResetLetter, sendLetter } from "./mail";
import { hashPassword } from "./password";
import { isPrivilegedRole } from "./session";
import { account as accountCaller, attempt } from "./throttle";
import { authLink, consumeAuthToken, issueAuthToken, resolveAuthToken, retireAuthTokens } from "./tokens";

/**
 * The forgotten-password flow, minus the forms (./reset-actions.ts).
 *
 * A reset link is a bearer credential: whoever holds it can take the account.
 * The token rules (hashed, single use, one hour, newest wins) live in
 * ./tokens.ts. This file adds the rules specific to resets:
 *
 *   - THE LINK IS NEVER PERSISTED. It goes out through sendAuthEmail, which
 *     stores a placeholder instead of the body, and the dedupe key is the
 *     token ROW id. A staff member reading /admin/emails sees that a reset was
 *     sent and nothing they could use (P-003).
 *   - OWNER AND STAFF ARE REFUSED. The public form is exactly the door a staff
 *     member would use against the owner, and an admin account is worth more
 *     than a customer's; it also has a second factor this flow cannot check.
 *     Nothing is sent, the refusal is logged (`auth.reset_refused_privileged`)
 *     and the visitor sees the same neutral message as everyone else. An
 *     owner or staff member who forgets their password is reset by another
 *     owner, or by `npm run db:create-owner -- --email ... --force` run by
 *     whoever holds the production database credentials.
 *   - A RECIPIENT CAP. Three reset emails per account per hour, whatever IP
 *     asks, so the form cannot be used to flood one customer's inbox.
 *   - SPENDING ONE ENDS EVERY SESSION and retires any other outstanding link;
 *     the commonest reason to reset is that somebody else is already in.
 */

/**
 * The work behind a reset request. The action runs this AFTER responding
 * (next/server `after()`), so the response is the same, in the same time,
 * whether or not the address has an account (P-045): the lookup, the token and
 * the provider call happen once the visitor already has their answer.
 */
export async function requestPasswordReset(email: string, ip: string | null, now = Date.now()): Promise<void> {
  const [account] = await db
    .select({ id: users.id, name: users.name, email: users.email, role: users.role })
    .from(users)
    .where(and(eq(sql`lower(${users.email})`, email.trim().toLowerCase()), isNull(users.deletedAt)))
    .limit(1);

  if (!account) return;

  if (isPrivilegedRole(account.role)) {
    log.warn("auth.reset_refused_privileged", { userId: account.id, role: account.role });
    return;
  }

  const cap = await attempt("reset-email", accountCaller(account.id), now);
  if (!cap.allowed) {
    log.info("auth.reset_capped", { userId: account.id });
    return;
  }

  const issued = await issueAuthToken({ userId: account.id, purpose: "password_reset", ip, now });
  const link = authLink("password_reset", issued.token);
  if (!link) {
    // Production without SITE_ORIGIN: a link to localhost helps nobody.
    log.error("auth.no_site_origin", undefined, { purpose: "password_reset", userId: account.id });
    return;
  }

  await sendLetter("password_reset", account.email, passwordResetLetter(account.name, link), {
    userId: account.id,
    // The row id, never the token: the outbox must not hold anything usable.
    dedupeKey: `password_reset:${issued.tokenId}`,
  });
}

/** For the page a link lands on: is this a live reset link? Does not spend it. */
export async function isLiveResetToken(token: unknown, now = Date.now()): Promise<boolean> {
  const resolved = await resolveAuthToken(token, "password_reset", now);
  return resolved !== null && !isPrivilegedRole(resolved.user.role);
}

export type ResetOutcome =
  | { ok: true; userId: number; email: string; name: string }
  | { ok: false; reason: "invalid" | "used" };

/**
 * Spend a reset token and set the new password, in one transaction with
 * everything that has to go with it: the token spent, every other reset link
 * retired, every session ended. The caller sends the "password changed"
 * notice and signs the person in.
 */
export async function completePasswordReset(token: string, password: string, now = Date.now()): Promise<ResetOutcome> {
  const resolved = await resolveAuthToken(token, "password_reset", now);
  if (!resolved) return { ok: false, reason: "invalid" };
  if (isPrivilegedRole(resolved.user.role)) {
    log.warn("auth.reset_refused_privileged", { userId: resolved.userId, stage: "consume" });
    return { ok: false, reason: "invalid" };
  }

  // Before the transaction: ~60 ms of CPU should not hold a connection.
  const credential = await hashPassword(password);

  const done = await db.transaction(async (tx) => {
    /* Spent BEFORE anything changes, conditionally: two simultaneous submits
       cannot both succeed, and the loser changes nothing. */
    if (!(await consumeAuthToken(resolved.tokenId, { tx, now }))) return false;

    await tx
      .update(users)
      .set({
        passwordHash: credential.passwordHash,
        passwordSalt: credential.passwordSalt,
        /* The link proves the mailbox, and the person holding it has just
           chosen the password: mailbox and password are now one person's,
           which is exactly what "confirmed" means (./links.ts). */
        emailVerifiedAt: sql`coalesce(${users.emailVerifiedAt}, ${now})`,
        updatedAt: now,
      })
      .where(and(eq(users.id, resolved.userId), isNull(users.deletedAt)));

    await retireAuthTokens(resolved.userId, { purposes: ["password_reset"], tx, now });
    await tx.delete(sessions).where(eq(sessions.userId, resolved.userId));
    return true;
  });

  if (!done) return { ok: false, reason: "used" };
  return { ok: true, userId: resolved.userId, email: resolved.user.email, name: resolved.user.name };
}
