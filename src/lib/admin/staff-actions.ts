"use server";

/**
 * Who has a back-office login: inviting, promoting, demoting, removing and
 * reinstating staff, and the two recoveries an owner does for a colleague
 * (a fresh set-password link, a lost authenticator). OWNER ONLY (P-026).
 *
 * Four rules hold for every action here:
 *
 *  1. **The owner check is here, not on the page.** Every export of a
 *     "use server" module is a live endpoint anyone can POST to, so each one
 *     starts with `ownerActor()` — and then re-checks INSIDE a transaction,
 *     holding the owner rows' locks, that the caller is still a live owner,
 *     because another owner may have demoted or removed them a moment ago.
 *     (The set-password link is the one action whose work — minting the
 *     token and sending the email — happens after that transaction commits:
 *     auth/mail.ts reads through the global db. The re-check still runs first;
 *     a demotion landing in the milliseconds between is the remaining gap.)
 *
 *  2. **There is always an owner who can sign in.** Demoting or removing an
 *     owner locks every live owner row first (in id order, so two of these
 *     never deadlock) and counts what would be left — counting only owners
 *     who have proved their address, i.e. taken up their invitation or been
 *     set up by db:create-owner. An owner row behind an invitation nobody
 *     accepted (a typo'd address) is not a way into the shop, so it never
 *     keeps the guard satisfied, and a login cannot be MADE an owner until
 *     its invitation is accepted. Two owners demoting each other at the same
 *     instant: the second transaction waits for the first, re-reads the rows
 *     the first changed, finds itself the last owner (or no longer an owner at
 *     all), and refuses. A conditional UPDATE with a `count(*)` subquery would
 *     not do: each statement would see the other owner still in place.
 *
 *  3. **A changed login is signed out everywhere, in the same commit.** The
 *     role is never in the cookie (session.ts re-reads it per request), so a
 *     role change already takes effect at once; ending the sessions as well
 *     means a demoted owner's open tab cannot finish what it was doing.
 *
 *  4. **Removal is soft.** A removed login keeps its row, so the audit trail,
 *     the stock ledger and every order it touched still say who. What makes it
 *     unusable is `users.deleted_at`: the one column every way in already
 *     refuses — sign-in (actions.ts), session lookup (session.ts), reset and
 *     invite links (tokens.ts), password checks (links.ts) and the second
 *     factor (totp.ts). On top of that the password is replaced with one
 *     nobody knows, the authenticator is cleared and every outstanding emailed
 *     link is spent, so reinstating starts from a fresh invite and a fresh
 *     enrolment rather than reviving old credentials. The name and email stay:
 *     this is an employment record, not a customer's erasure.
 */

import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";

import { db, users, type Tx } from "@/db";
import { issueStaffInvite, type LinkSendResult } from "@/lib/auth/mail";
import { hashPassword } from "@/lib/auth/password";
import { destroyCurrentSession, destroySessionsForUser } from "@/lib/auth/session";
import { retireAuthTokens } from "@/lib/auth/tokens";
import { clearTwoFactor } from "@/lib/auth/totp";
import { log } from "@/lib/platform/log";
import { randomToken } from "@/lib/platform/tokens";

import { ownerActor, type AdminActor } from "./access";
import { recordAudit } from "./audit";
import { nowMs } from "./time";
import type { ActionState } from "./types";

/* ────────────────────────────────────────────────────────────────────────────
   Helpers (not exported: every export of this file is an endpoint)
   ──────────────────────────────────────────────────────────────────────────*/

function failure(error: string): ActionState {
  return { ok: false, message: null, error };
}

function success(message: string): ActionState {
  return { ok: true, message, error: null };
}

function readId(formData: FormData, key: string): number | null {
  const raw = formData.get(key);
  if (typeof raw !== "string") return null;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647 ? parsed : null;
}

const STAFF_PATH = "/admin/staff";

const NOT_AN_OWNER =
  "You are no longer an owner on this system, so nothing was changed. Another owner changed your access a moment ago.";
const LAST_OWNER =
  "That is the last owner who can sign in. Make someone else an owner first — someone who has accepted their invitation: the shop must always have one.";
const NOT_SET_UP =
  "They have not accepted their invitation yet, so they cannot sign in. Only a login that has chosen its password can be made an owner.";
const NO_LOGIN = "That person does not have a live back-office login.";
const THREW = "That did not go through, and nothing was changed. Try again; if it keeps failing, check the server log.";

type Refusal = { refused: string };

function refuse(reason: string): Refusal {
  return { refused: reason };
}

function isRefusal(value: unknown): value is Refusal {
  return typeof value === "object" && value !== null && "refused" in value;
}

type LockedUser = {
  id: number;
  email: string;
  name: string;
  role: string;
  deletedAt: number | null;
  emailVerifiedAt: number | null;
  totpEnabledAt: number | null;
};

function isPrivileged(role: string): role is "owner" | "staff" {
  return role === "owner" || role === "staff";
}

/**
 * Locks every live owner row, then the target, and says whether the actor is
 * still one of those owners. Owners first and in id order, always: every
 * transaction here takes its locks in the same sequence, so two of them can
 * queue behind each other but never deadlock.
 *
 * `usableOwnerIds` is the subset the last-owner guard counts: owners who have
 * proved their address (rule 2 in the file comment).
 */
async function lockForChange(
  tx: Tx,
  actor: AdminActor,
  targetId: number | null,
): Promise<{ ownerIds: number[]; usableOwnerIds: number[]; target: LockedUser | null; actorIsOwner: boolean }> {
  const owners = await tx
    .select({ id: users.id, emailVerifiedAt: users.emailVerifiedAt })
    .from(users)
    .where(and(eq(users.role, "owner"), isNull(users.deletedAt)))
    .orderBy(asc(users.id))
    .for("update");
  const ownerIds = owners.map((row) => row.id);
  const usableOwnerIds = owners.filter((row) => row.emailVerifiedAt !== null).map((row) => row.id);

  let target: LockedUser | null = null;
  if (targetId !== null) {
    const [row] = await tx
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        role: users.role,
        deletedAt: users.deletedAt,
        emailVerifiedAt: users.emailVerifiedAt,
        totpEnabledAt: users.totpEnabledAt,
      })
      .from(users)
      .where(eq(users.id, targetId))
      .limit(1)
      .for("update");
    target = row ?? null;
  }

  return { ownerIds, usableOwnerIds, target, actorIsOwner: ownerIds.includes(actor.user.id) };
}

/** Would the shop still have an owner who can sign in without `targetId`? */
function anotherUsableOwner(lock: { usableOwnerIds: number[] }, targetId: number): boolean {
  return lock.usableOwnerIds.some((id) => id !== targetId);
}

/** A password nobody knows, structurally valid so a sign-in against it costs the usual scrypt. */
async function unusablePassword(label: string) {
  return hashPassword(`${label}:${randomToken()}`);
}

/** Postgres unique violation: somebody took the address between the check and the insert. */
function isUniqueViolation(error: unknown): boolean {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  const code = (error as { code?: unknown } | null)?.code ?? cause?.code;
  return code === "23505";
}

/** What to tell the owner about an invite email, after the account change has committed. */
function inviteNotice(result: LinkSendResult, name: string, email: string): { ok: boolean; text: string } {
  if (result.sent) {
    return {
      ok: true,
      text: `A set-password link is on its way to ${email}. It works once and lasts three days; ${name} then sets up an authenticator app.`,
    };
  }
  if (result.reason === "no_origin") {
    return {
      ok: false,
      text: "No link could be sent: SITE_ORIGIN is not set on the server, so it would point nowhere. Set it, then use “Send set-password link”.",
    };
  }
  return {
    ok: false,
    text: `The email to ${email} did not go out (the email provider refused it or is not set up). Check the outbox, then use “Send set-password link”.`,
  };
}

const ROLE_WORDS: Record<"owner" | "staff", string> = { owner: "an owner", staff: "staff" };

/* ────────────────────────────────────────────────────────────────────────────
   Invite
   ──────────────────────────────────────────────────────────────────────────*/

const inviteSchema = z.object({
  name: z.string().trim().min(1, "Give their name.").max(120, "Keep the name under 120 characters."),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(254, "That address is too long.")
    .pipe(z.email("That is not an email address.")),
});

/**
 * A new staff login: the row is created with role `staff`, a password nobody
 * knows and no authenticator, then a one-time set-password link goes to the
 * address (auth/mail.ts issueStaffInvite). Nothing here can sign in until the
 * person opens that link, chooses a password and enrols an authenticator.
 *
 * An address that already has an account is refused rather than converted: a
 * customer's own shopping login is theirs, and turning it into a back-office
 * login would hand admin access to whatever password they chose as a
 * customer. A removed staff login is reinstated, not re-invited.
 */
export async function inviteStaffAction(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await ownerActor();

  const parsed = inviteSchema.safeParse({ name: formData.get("name") ?? "", email: formData.get("email") ?? "" });
  if (!parsed.success) return failure(parsed.error.issues[0]?.message ?? "Check the name and email.");
  const { name, email } = parsed.data;

  // Outside the transaction: ~60 ms of CPU should not hold the connection.
  const credential = await unusablePassword("invite");
  const now = nowMs();

  let created: { id: number } | Refusal;
  try {
    created = await db.transaction(async (tx) => {
      const lock = await lockForChange(tx, actor, null);
      if (!lock.actorIsOwner) return refuse(NOT_AN_OWNER);

      const [existing] = await tx
        .select({ id: users.id, role: users.role, deletedAt: users.deletedAt })
        .from(users)
        .where(sql`lower(${users.email}) = ${email}`)
        .limit(1)
        .for("update");
      if (existing) {
        if (existing.deletedAt !== null && existing.role === "staff") {
          return refuse("That address belongs to a removed staff login. Reinstate it from the list below instead.");
        }
        if (isPrivileged(existing.role)) return refuse("That address already has a back-office login.");
        return refuse(
          "That address already has a customer account. Use a different address (a work one) for the back-office login.",
        );
      }

      const [row] = await tx
        .insert(users)
        .values({
          email,
          name,
          role: "staff",
          accountType: "retail",
          marketingOptIn: false,
          passwordHash: credential.passwordHash,
          passwordSalt: credential.passwordSalt,
          emailVerifiedAt: null,
          totpSecretEnc: null,
          totpEnabledAt: null,
          totpRecoveryHashes: null,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: users.id });

      await recordAudit(
        tx,
        actor,
        {
          action: "staff.invited",
          entity: "user",
          entityId: row!.id,
          summary: `Invited ${name} as staff`,
          after: { role: "staff", email, secondFactor: "enrolment required" },
        },
        now,
      );
      return { id: row!.id };
    });
  } catch (error) {
    if (isUniqueViolation(error)) return failure("That address already has an account.");
    log.error("admin.staff_invite_failed", error, { actorId: actor.user.id });
    return failure(THREW);
  }
  if (isRefusal(created)) return failure(created.refused);

  // After the commit: the invite reads the row through the global db.
  const notice = inviteNotice(await issueStaffInvite(created.id, email), name, email);
  revalidatePath(STAFF_PATH);
  return notice.ok
    ? success(`${name} is on the staff list. ${notice.text}`)
    : failure(`${name} is on the staff list, but: ${notice.text}`);
}

/**
 * Send a live owner or staff login a fresh set-password link — the invite
 * again for someone who lost it, or the way back for a colleague who forgot
 * their password (the public reset form refuses privileged accounts on
 * purpose, reset.ts). Their authenticator is untouched: the link replaces
 * the password, not the second factor. Not for your own login: change your
 * password from your account's security page.
 */
export async function resendStaffInviteAction(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await ownerActor();
  const userId = readId(formData, "userId");
  if (userId === null) return failure("No one was named.");
  if (userId === actor.user.id) {
    return failure("That is your own login. Change your password from your account’s security page.");
  }

  // Re-checked under the owner rows' locks, like every other action here (rule 1).
  let target: LockedUser | Refusal;
  try {
    target = await db.transaction(async (tx) => {
      const lock = await lockForChange(tx, actor, userId);
      if (!lock.actorIsOwner) return refuse(NOT_AN_OWNER);
      const row = lock.target;
      if (!row || row.deletedAt !== null || !isPrivileged(row.role)) return refuse(NO_LOGIN);
      return row;
    });
  } catch (error) {
    log.error("admin.staff_resend_failed", error, { actorId: actor.user.id, userId });
    return failure(THREW);
  }
  if (isRefusal(target)) return failure(target.refused);

  const result = await issueStaffInvite(target.id, target.email);
  // A link was minted unless the account vanished or the address no longer matched.
  if (result.reason !== "no_user" && result.reason !== "invalid") {
    try {
      await recordAudit(
        db,
        actor,
        {
          action: "staff.password_link_sent",
          entity: "user",
          entityId: target.id,
          summary: `Sent ${target.name} a set-password link`,
          after: { delivered: result.sent },
        },
        nowMs(),
      );
    } catch (error) {
      log.error("admin.staff_audit_failed", error, { actorId: actor.user.id, userId: target.id });
    }
  }
  revalidatePath(STAFF_PATH);

  if (result.reason === "no_user" || result.reason === "invalid") return failure(NO_LOGIN);
  const notice = inviteNotice(result, target.name, target.email);
  return notice.ok ? success(notice.text) : failure(notice.text);
}

/* ────────────────────────────────────────────────────────────────────────────
   Role
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Staff to owner, or owner to staff. Demoting is refused when it would leave
 * no owner. An owner may demote themselves while another owner remains; they
 * are then signed out like anyone else whose role changed.
 */
export async function changeStaffRoleAction(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await ownerActor();
  const userId = readId(formData, "userId");
  const role = formData.get("role");
  if (userId === null || (role !== "owner" && role !== "staff")) return failure("Choose a person and a role.");

  const now = nowMs();
  let outcome: { name: string; self: boolean; from: string } | Refusal;
  try {
    outcome = await db.transaction(async (tx) => {
      const lock = await lockForChange(tx, actor, userId);
      if (!lock.actorIsOwner) return refuse(NOT_AN_OWNER);
      const target = lock.target;
      if (!target || target.deletedAt !== null || !isPrivileged(target.role)) return refuse(NO_LOGIN);
      if (target.role === role) return refuse(`${target.name} is already ${ROLE_WORDS[role]}.`);
      if (role === "owner" && target.emailVerifiedAt === null) return refuse(NOT_SET_UP);
      if (target.role === "owner" && !anotherUsableOwner(lock, target.id)) return refuse(LAST_OWNER);

      await tx.update(users).set({ role, updatedAt: now }).where(eq(users.id, target.id));
      const ended = await destroySessionsForUser(target.id, { tx });
      await recordAudit(
        tx,
        actor,
        {
          action: "staff.role_changed",
          entity: "user",
          entityId: target.id,
          summary: `Made ${target.name} ${ROLE_WORDS[role]}`,
          before: { role: target.role },
          after: { role, sessionsEnded: ended },
        },
        now,
      );
      return { name: target.name, self: target.id === actor.user.id, from: target.role };
    });
  } catch (error) {
    log.error("admin.staff_role_failed", error, { actorId: actor.user.id, userId });
    return failure(THREW);
  }
  if (isRefusal(outcome)) return failure(outcome.refused);

  revalidatePath(STAFF_PATH);
  if (outcome.self) {
    // This browser's session row went with the rest; clear the cookie and say why.
    await destroyCurrentSession();
    redirect("/login");
  }
  return success(`${outcome.name} is now ${ROLE_WORDS[role]}. They have been signed out and sign in again as ${role}.`);
}

/* ────────────────────────────────────────────────────────────────────────────
   Remove and reinstate
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Take away a back-office login (a leaver, a lost trust). Soft: see the file
 * comment. An owner being removed is demoted to staff in the same write, so a
 * removed row never counts as an owner anywhere. Your own login is refused —
 * another owner removes it, which also means the last owner can never remove
 * themselves.
 */
export async function deactivateStaffAction(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await ownerActor();
  const userId = readId(formData, "userId");
  if (userId === null) return failure("No one was named.");
  if (userId === actor.user.id) {
    return failure("You cannot remove your own login. Another owner can — make someone else an owner first.");
  }

  const credential = await unusablePassword("removed");
  const now = nowMs();

  let outcome: { name: string; ended: number } | Refusal;
  try {
    outcome = await db.transaction(async (tx) => {
      const lock = await lockForChange(tx, actor, userId);
      if (!lock.actorIsOwner) return refuse(NOT_AN_OWNER);
      const target = lock.target;
      if (!target || target.deletedAt !== null || !isPrivileged(target.role)) return refuse(NO_LOGIN);
      if (target.role === "owner" && !anotherUsableOwner(lock, target.id)) return refuse(LAST_OWNER);

      await tx
        .update(users)
        .set({
          role: "staff",
          deletedAt: now,
          passwordHash: credential.passwordHash,
          passwordSalt: credential.passwordSalt,
          totpSecretEnc: null,
          totpEnabledAt: null,
          totpRecoveryHashes: null,
          updatedAt: now,
        })
        .where(eq(users.id, target.id));
      const ended = await destroySessionsForUser(target.id, { tx });
      const links = await retireAuthTokens(target.id, { tx, now });

      await recordAudit(
        tx,
        actor,
        {
          action: "staff.removed",
          entity: "user",
          entityId: target.id,
          summary: `Removed ${target.name}’s back-office login`,
          before: { role: target.role, active: true, secondFactor: target.totpEnabledAt !== null },
          after: { role: "staff", active: false, secondFactor: false, sessionsEnded: ended, linksRetired: links },
        },
        now,
      );
      return { name: target.name, ended };
    });
  } catch (error) {
    log.error("admin.staff_remove_failed", error, { actorId: actor.user.id, userId });
    return failure(THREW);
  }
  if (isRefusal(outcome)) return failure(outcome.refused);

  revalidatePath(STAFF_PATH);
  return success(
    `${outcome.name} can no longer sign in${
      outcome.ended > 0 ? ` and was signed out of ${outcome.ended} ${outcome.ended === 1 ? "session" : "sessions"}` : ""
    }. Their history stays on every record they touched.`,
  );
}

/**
 * Give a removed staff login back: the row is re-opened as staff with no
 * usable password and no authenticator, and a fresh invite goes out. Only a
 * login this page removed qualifies — a closed customer account is an
 * erasure, and is never re-opened.
 */
export async function reinstateStaffAction(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await ownerActor();
  const userId = readId(formData, "userId");
  if (userId === null) return failure("No one was named.");

  const now = nowMs();
  let outcome: { id: number; name: string; email: string } | Refusal;
  try {
    outcome = await db.transaction(async (tx) => {
      const lock = await lockForChange(tx, actor, userId);
      if (!lock.actorIsOwner) return refuse(NOT_AN_OWNER);
      const target = lock.target;
      if (!target || target.deletedAt === null || target.role !== "staff" || target.email.endsWith("@account.invalid")) {
        return refuse("Only a removed staff login can be reinstated.");
      }

      await tx
        .update(users)
        // Unconfirmed again until the new invite is taken up (links.ts sets it).
        .set({ deletedAt: null, emailVerifiedAt: null, updatedAt: now })
        .where(eq(users.id, target.id));
      /* Removal ended every session, but a sign-in racing the removal can
         land a (pending) session row after it; while removed it resolves to
         nothing (session.ts checks deleted_at), and clearing deleted_at would
         bring it back. The fresh invite is the only way in. */
      await destroySessionsForUser(target.id, { tx });
      await recordAudit(
        tx,
        actor,
        {
          action: "staff.reinstated",
          entity: "user",
          entityId: target.id,
          summary: `Reinstated ${target.name} as staff`,
          before: { active: false },
          after: { active: true, role: "staff", secondFactor: "enrolment required" },
        },
        now,
      );
      return { id: target.id, name: target.name, email: target.email };
    });
  } catch (error) {
    log.error("admin.staff_reinstate_failed", error, { actorId: actor.user.id, userId });
    return failure(THREW);
  }
  if (isRefusal(outcome)) return failure(outcome.refused);

  const notice = inviteNotice(await issueStaffInvite(outcome.id, outcome.email), outcome.name, outcome.email);
  revalidatePath(STAFF_PATH);
  return notice.ok
    ? success(`${outcome.name} is back on the staff list. ${notice.text}`)
    : failure(`${outcome.name} is back on the staff list, but: ${notice.text}`);
}

/* ────────────────────────────────────────────────────────────────────────────
   Lost authenticator
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * A colleague's phone is lost: clear their authenticator and recovery codes
 * and sign them out (totp.ts clearTwoFactor), so their next sign-in — with
 * their existing password — goes straight to enrolling a new one. Not for
 * your own login: an owner who can still sign in manages their own factor
 * from the account page, and one who cannot is recovered by another owner.
 */
export async function resetStaffTwoFactorAction(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await ownerActor();
  const userId = readId(formData, "userId");
  if (userId === null) return failure("No one was named.");
  if (userId === actor.user.id) {
    return failure("That is your own login. Another owner resets your authenticator if you lose it.");
  }

  const now = nowMs();
  let outcome: { name: string } | Refusal;
  try {
    outcome = await db.transaction(async (tx) => {
      const lock = await lockForChange(tx, actor, userId);
      if (!lock.actorIsOwner) return refuse(NOT_AN_OWNER);
      const target = lock.target;
      if (!target || target.deletedAt !== null || !isPrivileged(target.role)) return refuse(NO_LOGIN);
      if (target.totpEnabledAt === null) {
        return refuse(`${target.name} has no authenticator set up yet; their next sign-in asks them to enrol one.`);
      }

      await clearTwoFactor(target.id, { tx });
      await recordAudit(
        tx,
        actor,
        {
          action: "staff.second_factor_reset",
          entity: "user",
          entityId: target.id,
          summary: `Reset ${target.name}’s authenticator`,
          before: { secondFactor: true },
          after: { secondFactor: false, sessions: "ended" },
        },
        now,
      );
      return { name: target.name };
    });
  } catch (error) {
    log.error("admin.staff_totp_reset_failed", error, { actorId: actor.user.id, userId });
    return failure(THREW);
  }
  if (isRefusal(outcome)) return failure(outcome.refused);

  revalidatePath(STAFF_PATH);
  return success(
    `${outcome.name}’s authenticator is cleared and they are signed out. Their next sign-in, with their usual password, sets up a new one.`,
  );
}
