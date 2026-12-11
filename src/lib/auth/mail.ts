import "server-only";

import { eq } from "drizzle-orm";

import { SHOP } from "@/components/shop/shop-info";
import { db, users } from "@/db";
import type { EmailKind } from "@/db/enums";
import { sendAuthEmail } from "@/lib/email/outbox";
import { log } from "@/lib/platform/log";

import { authLink, emailInUse, issueAuthToken } from "./tokens";

/**
 * Every email the auth area sends, and the three token flows other units
 * start (staff invite, email change, verification).
 *
 * All of it goes through sendAuthEmail: sent now, and the outbox row keeps a
 * placeholder instead of the body (P-003). Dedupe keys are built from the
 * auth_tokens row id or a random nonce, NEVER from the token or the address.
 * Plain text, because names and addresses in here were typed by customers.
 */

type Letter = { subject: string; text: string };

function greeting(name: string | null | undefined): string {
  const first = (name ?? "").trim().split(/\s+/)[0];
  return `Hello ${first || "there"},`;
}

function signOff(): string[] {
  return ["", `— ${SHOP.operatingName}`];
}

export function passwordResetLetter(name: string, link: string): Letter {
  return {
    subject: `Reset your ${SHOP.operatingName} password`,
    text: [
      greeting(name),
      "",
      "Somebody asked to reset the password on your account. If that was you, open this link:",
      "",
      link,
      "",
      "It works once and expires in an hour. Using it will also sign you out everywhere, which is deliberate.",
      "",
      "If it was not you, ignore this email — your password has not changed, and nobody can",
      `get in without this link. If you would rather talk to a person, the shop is on ${SHOP.phone}.`,
      ...signOff(),
    ].join("\n"),
  };
}

export function passwordChangedLetter(name: string, how: "reset" | "account"): Letter {
  return {
    subject: `Your ${SHOP.operatingName} password was changed`,
    text: [
      greeting(name),
      "",
      how === "reset"
        ? "Your password has just been changed using a reset link, and everything that was\nsigned in to your account has been signed out."
        : "Your password has just been changed from inside your account, and every other\ndevice that was signed in has been signed out.",
      "",
      `If this was not you, call the shop on ${SHOP.phone} straight away.`,
      ...signOff(),
    ].join("\n"),
  };
}

export function verifyEmailLetter(name: string, link: string): Letter {
  return {
    subject: `Confirm your email for ${SHOP.operatingName}`,
    text: [
      greeting(name),
      "",
      "To finish creating your account, open this link and enter the password you chose",
      "when you signed up:",
      "",
      link,
      "",
      "It lasts 48 hours. You can sign in once this is done. (If the link runs out, signing in",
      "with your password sends a fresh one.)",
      "",
      "If you did not create an account, ignore this email: without the password chosen at",
      "sign-up, nothing happens. If you would like an account of your own at this address,",
      "use \"Forgotten your password?\" on the sign-in page to set your own password.",
      ...signOff(),
    ].join("\n"),
  };
}

/**
 * Sent instead of a verification link when somebody registers with an address
 * that already has an account (P-045). The person at the form is told the same
 * thing either way; only the mailbox learns the difference.
 */
export function accountExistsLetter(name: string): Letter {
  return {
    subject: `You already have a ${SHOP.operatingName} account`,
    text: [
      greeting(name),
      "",
      "Somebody just tried to create an account with this email address, but you already",
      "have one. If it was you, sign in instead — or use \"Forgotten your password?\" on the",
      "sign-in page to set a new password.",
      "",
      "If it was not you, you do not need to do anything. Your account has not changed.",
      ...signOff(),
    ].join("\n"),
  };
}

export function staffInviteLetter(name: string, link: string): Letter {
  return {
    subject: `Your ${SHOP.operatingName} staff login`,
    text: [
      greeting(name),
      "",
      "You have been given a login to the shop's back office. Open this link to choose your",
      "password:",
      "",
      link,
      "",
      "It works once and lasts three days. Straight after, you will set up an authenticator",
      "app on your phone — every staff sign-in asks for a code from it.",
      "",
      "If you were not expecting this, ignore it and tell the shop.",
      ...signOff(),
    ].join("\n"),
  };
}

export function emailChangeLetter(name: string, link: string): Letter {
  return {
    subject: `Confirm your new email for ${SHOP.operatingName}`,
    text: [
      greeting(name),
      "",
      "The shop has been asked to move your account to this email address. Open this link",
      "and enter your account password to confirm it:",
      "",
      link,
      "",
      "It works once and lasts an hour. Until you confirm, nothing changes.",
      "",
      "If you did not ask for this, ignore this email.",
      ...signOff(),
    ].join("\n"),
  };
}

export function emailChangedNoticeLetter(name: string): Letter {
  return {
    subject: `Your ${SHOP.operatingName} account email was changed`,
    text: [
      greeting(name),
      "",
      "The email address on your account has just been changed, and this address will no",
      "longer receive anything from us. Everything signed in to the account was signed out.",
      "",
      `If you did not ask for this, call the shop on ${SHOP.phone} straight away.`,
      ...signOff(),
    ].join("\n"),
  };
}

export function accountClosedLetter(name: string): Letter {
  return {
    subject: `Your ${SHOP.operatingName} account has been closed`,
    text: [
      greeting(name),
      "",
      "Your account is closed. We have erased your saved addresses, saved vehicles and chat",
      "history. Your name, email address and phone number have been taken off your account,",
      "your past orders and appointments, and the emails and records we hold about them, and",
      "the notes you left with orders have been deleted.",
      "",
      "What we keep: the orders themselves — what was bought, when, and what it cost —",
      "because a business has to keep its sales records for six years, and the shop's own",
      "notes on the work it did, with your name, email address and phone number taken out.",
      "If an order went through the shop's till system, the shop removes your details there",
      "by hand.",
      "",
      `Anything you need, the shop is on ${SHOP.phone}.`,
      ...signOff(),
    ].join("\n"),
  };
}

/** One nonce per send, for dedupe keys that must never collide and must not name anyone. */
function nonce(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Send one auth letter. Never throws: a failed email must not fail the flow
 * that sent it (the caller already shows a neutral message). Returns whether
 * the provider accepted it.
 */
export async function sendLetter(
  kind: EmailKind,
  to: string,
  letter: Letter,
  meta: { userId?: number | null; dedupeKey?: string | null } = {},
): Promise<boolean> {
  try {
    const result = await sendAuthEmail({
      kind,
      to,
      subject: letter.subject,
      text: letter.text,
      userId: meta.userId ?? null,
      dedupeKey: meta.dedupeKey ?? `${kind}:${nonce()}`,
    });
    return result.sent;
  } catch (error) {
    log.error("auth.email_failed", error, { kind, userId: meta.userId ?? undefined });
    return false;
  }
}

/* ────────────────────────────────────────────────────────────────────────────
   Token flows other units start
   ──────────────────────────────────────────────────────────────────────────*/

export type LinkSendResult = { sent: boolean; reason?: "no_user" | "no_origin" | "in_use" | "invalid" };

async function account(userId: number) {
  const [row] = await db
    .select({ email: users.email, name: users.name, deletedAt: users.deletedAt, emailVerifiedAt: users.emailVerifiedAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row && row.deletedAt === null ? row : null;
}

/**
 * Email a customer a link to confirm their address. Registration calls it;
 * the account page's "send it again" calls it. Issuing retires the previous
 * link.
 */
export async function sendVerificationEmail(userId: number, options: { ip?: string | null } = {}): Promise<LinkSendResult> {
  const row = await account(userId);
  if (!row) return { sent: false, reason: "no_user" };

  const issued = await issueAuthToken({ userId, purpose: "verify_email", targetEmail: row.email, ip: options.ip });
  const link = authLink("verify_email", issued.token);
  if (!link) {
    log.error("auth.no_site_origin", undefined, { purpose: "verify_email", userId });
    return { sent: false, reason: "no_origin" };
  }
  const sent = await sendLetter("verify_email", row.email, verifyEmailLetter(row.name, link), {
    userId,
    dedupeKey: `verify_email:${issued.tokenId}`,
  });
  return { sent };
}

/**
 * Invite a staff member: a link to set their first password, after which
 * they enrol an authenticator. The ADMIN unit creates the user row (role
 * staff, an unusable password) and then calls this; it is the owner's action,
 * so the caller must have passed ownerActor(). Re-sending retires the last
 * invite.
 */
export async function issueStaffInvite(userId: number, email: string): Promise<LinkSendResult> {
  const row = await account(userId);
  if (!row) return { sent: false, reason: "no_user" };
  if (row.email.toLowerCase() !== email.trim().toLowerCase()) return { sent: false, reason: "invalid" };

  const issued = await issueAuthToken({ userId, purpose: "staff_invite", targetEmail: row.email });
  const link = authLink("staff_invite", issued.token);
  if (!link) {
    log.error("auth.no_site_origin", undefined, { purpose: "staff_invite", userId });
    return { sent: false, reason: "no_origin" };
  }
  const sent = await sendLetter("staff_invite", row.email, staffInviteLetter(row.name, link), {
    userId,
    dedupeKey: `staff_invite:${issued.tokenId}`,
  });
  return { sent };
}

const MAILBOX = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;

/**
 * Move an account to a new address, once the new mailbox proves itself: a
 * link goes to `newEmail`; the page it opens (/email-change/[token]) makes
 * the change only when the account's password is entered there too
 * (./links.ts says why), and then tells the OLD address. Nothing changes
 * until then. For the admin unit, behind the owner's own authorisation.
 */
export async function issueEmailChange(userId: number, newEmail: string): Promise<LinkSendResult> {
  const target = newEmail.trim().toLowerCase();
  if (target.length > 254 || !MAILBOX.test(target)) return { sent: false, reason: "invalid" };

  const row = await account(userId);
  if (!row) return { sent: false, reason: "no_user" };
  if (await emailInUse(target, userId)) return { sent: false, reason: "in_use" };

  const issued = await issueAuthToken({ userId, purpose: "email_change", targetEmail: target });
  const link = authLink("email_change", issued.token);
  if (!link) {
    log.error("auth.no_site_origin", undefined, { purpose: "email_change", userId });
    return { sent: false, reason: "no_origin" };
  }
  const sent = await sendLetter("email_change", target, emailChangeLetter(row.name, link), {
    userId,
    dedupeKey: `email_change:${issued.tokenId}`,
  });
  return { sent };
}
