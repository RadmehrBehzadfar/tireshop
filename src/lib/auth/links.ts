import "server-only";

import { and, eq, isNull, sql } from "drizzle-orm";

import { db, sessions, users } from "@/db";
import { log } from "@/lib/platform/log";

import { burnPasswordTiming, hashPassword, verifyPassword } from "./password";
import { consumeAuthToken, resolveAuthToken, retireAuthTokens } from "./tokens";

/**
 * What happens when an emailed link is opened: confirming an address, taking
 * up a staff invite, moving an account to a new address. The rules every
 * token obeys (hashed, single use, expiry, newest wins) are in ./tokens.ts;
 * each function here spends its token in the SAME transaction as the change
 * it authorises, so a crash cannot leave a spent link and no change, or a
 * change and a live link.
 */

/** Postgres unique violation, e.g. the new address was taken since the link went out. */
function isUniqueViolation(error: unknown): boolean {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  const code = (error as { code?: unknown } | null)?.code ?? cause?.code;
  return code === "23505";
}

/* ──────────────────────────────────────────────────────── verify email ── */

/**
 * WHY A CONFIRMATION NEEDS THE PASSWORD TOO
 *
 * "Verified" is what lets an account see the guest orders placed under its
 * address (export.ts, closure.ts). So it has to mean "the person who holds
 * this account's password also holds this mailbox" — not merely "somebody
 * opened the link". Otherwise: an attacker registers a stranger's address
 * with a password of their own; the stranger (or their mail scanner, which
 * follows every link) opens the confirmation; the attacker signs in and reads
 * the stranger's guest orders. So opening the link does nothing by itself:
 * the page asks for the password chosen at sign-up, and only both together
 * confirm the address. The stranger cannot finish it (they do not know the
 * attacker's password); the attacker cannot (they do not have the link).
 *
 * The same rule makes registration unable to leak membership (P-045): an
 * unconfirmed customer account cannot sign in (actions.ts), so "register X
 * with password P, then sign in as X with P" fails the same way whether X
 * was free or taken.
 */

/** For the page the link lands on: is this a live link for the address the account has now? Spends nothing. */
export async function verificationLinkIsLive(token: unknown, now = Date.now()): Promise<boolean> {
  const resolved = await resolveAuthToken(token, "verify_email", now);
  return resolved !== null && (resolved.targetEmail ?? "") === resolved.user.email.toLowerCase();
}

export type VerificationOutcome =
  | { ok: true; userId: number; role: string }
  | { ok: false; reason: "invalid" | "wrong_password" };

/**
 * Confirm an address: the link's token AND the account's password. A wrong
 * password spends nothing (the link still works for the person who knows
 * it); the caller rate-limits guesses per account BEFORE calling this. A link issued for an
 * address the account no longer has confirms nothing.
 */
export async function confirmEmailVerification(
  token: unknown,
  password: string,
  now = Date.now(),
): Promise<VerificationOutcome> {
  const resolved = await resolveAuthToken(token, "verify_email", now);
  if (!resolved) return { ok: false, reason: "invalid" };
  if ((resolved.targetEmail ?? "") !== resolved.user.email.toLowerCase()) return { ok: false, reason: "invalid" };

  if (!(await passwordMatches(resolved.userId, password))) {
    return { ok: false, reason: "wrong_password" };
  }

  const done = await db.transaction(async (tx) => {
    if (!(await consumeAuthToken(resolved.tokenId, { tx, now }))) return false;
    const confirmed = await tx
      .update(users)
      .set({ emailVerifiedAt: sql`coalesce(${users.emailVerifiedAt}, ${now})`, updatedAt: now })
      .where(and(eq(users.id, resolved.userId), isNull(users.deletedAt)))
      .returning({ id: users.id });
    return confirmed.length > 0;
  });
  if (!done) return { ok: false, reason: "invalid" };
  log.info("auth.email_verified", { userId: resolved.userId });
  return { ok: true, userId: resolved.userId, role: resolved.user.role };
}

/** The account's current password, checked in constant work whether or not it matches. */
async function passwordMatches(userId: number, password: unknown): Promise<boolean> {
  // The actions validate the form first; this guards every other caller.
  if (typeof password !== "string" || password.length === 0) return false;
  const [row] = await db
    .select({ passwordHash: users.passwordHash, passwordSalt: users.passwordSalt })
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .limit(1);
  if (!row) {
    await burnPasswordTiming(password);
    return false;
  }
  return verifyPassword(password, row);
}

/* ────────────────────────────────────────────────────────── staff invite ── */

export type InviteOutcome = { ok: true; userId: number } | { ok: false };

/**
 * Take up a staff invite: set the first password. Opening the invite proved
 * the mailbox, so the address is confirmed too. The caller then issues a
 * PENDING session — the next stop is enrolling an authenticator, not /admin.
 */
export async function acceptStaffInvite(token: string, password: string, now = Date.now()): Promise<InviteOutcome> {
  const resolved = await resolveAuthToken(token, "staff_invite", now);
  if (!resolved) return { ok: false };

  const credential = await hashPassword(password);
  const done = await db.transaction(async (tx) => {
    if (!(await consumeAuthToken(resolved.tokenId, { tx, now }))) return false;
    await tx
      .update(users)
      .set({
        passwordHash: credential.passwordHash,
        passwordSalt: credential.passwordSalt,
        emailVerifiedAt: sql`coalesce(${users.emailVerifiedAt}, ${now})`,
        updatedAt: now,
      })
      .where(and(eq(users.id, resolved.userId), isNull(users.deletedAt)));
    await tx.delete(sessions).where(eq(sessions.userId, resolved.userId));
    return true;
  });
  if (!done) return { ok: false };
  log.info("auth.invite_accepted", { userId: resolved.userId });
  return { ok: true, userId: resolved.userId };
}

/* ────────────────────────────────────────────────────────── email change ── */

export type EmailChangeOutcome =
  | { ok: true; userId: number; formerEmail: string; name: string }
  | { ok: false; reason: "invalid" | "in_use" | "wrong_password" };

/**
 * Move the account to the address the link was sent to — once the person at
 * the new mailbox also gives the account's password. The move marks the new
 * address confirmed, so it follows the rule above: a mistyped or malicious
 * address given to the shop must not let the account holder read the guest
 * orders of whoever owns that mailbox, nor let that mailbox's owner take the
 * account by clicking. Everything signed in is signed out and outstanding
 * reset and verification links die with the old address; the caller tells the
 * OLD address what happened.
 */
export async function completeEmailChange(token: string, password: string, now = Date.now()): Promise<EmailChangeOutcome> {
  const resolved = await resolveAuthToken(token, "email_change", now);
  if (!resolved || !resolved.targetEmail) return { ok: false, reason: "invalid" };
  const target = resolved.targetEmail;

  if (!(await passwordMatches(resolved.userId, password))) {
    return { ok: false, reason: "wrong_password" };
  }

  try {
    const done = await db.transaction(async (tx) => {
      if (!(await consumeAuthToken(resolved.tokenId, { tx, now }))) return false;
      await tx
        .update(users)
        .set({ email: target, emailVerifiedAt: now, updatedAt: now })
        .where(and(eq(users.id, resolved.userId), isNull(users.deletedAt)));
      await retireAuthTokens(resolved.userId, { purposes: ["password_reset", "verify_email"], tx, now });
      await tx.delete(sessions).where(eq(sessions.userId, resolved.userId));
      return true;
    });
    if (!done) return { ok: false, reason: "invalid" };
  } catch (error) {
    // Somebody registered the new address after the link went out.
    if (isUniqueViolation(error)) return { ok: false, reason: "in_use" };
    throw error;
  }

  log.info("auth.email_changed", { userId: resolved.userId });
  return { ok: true, userId: resolved.userId, formerEmail: resolved.user.email, name: resolved.user.name };
}
