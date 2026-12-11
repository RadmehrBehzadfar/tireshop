"use server";

/**
 * Helping a customer who phones in or stands at the counter (P-027): a reset
 * link, a move to a new email address, a corrected phone number, a note on
 * the account, and — owner only — closing the account on their behalf.
 *
 * Every action here works on CUSTOMER accounts and nothing else. The checks
 * are `role = 'customer'` on the row itself, not on the page: an owner or
 * staff login is never reset, re-addressed or closed from the customer
 * screen, because that screen is exactly the door a staff member would use
 * against the owner. Staff logins are managed on /admin/staff, by the owner.
 *
 * Nothing here ever shows a link. Reset and email-change links go to a
 * mailbox and nowhere else (the outbox stores a placeholder, P-003), so staff
 * can start the flow but can never use it themselves.
 *
 * Who may do what:
 *   owner or staff   reset link · phone and note · (marketing opt-out, which
 *                    lives in lib/compliance/staff-actions.ts)
 *   owner            email change · account closure
 * The email change is the owner's because it moves the account to a mailbox
 * the shop was merely told about; closure because it cannot be undone.
 */

import { and, eq, isNull } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { z } from "zod";

import { db, users } from "@/db";
import { closeAccount, closureBlockers, isBlocked } from "@/lib/account/closure";
import { accountClosedLetter, issueEmailChange, passwordResetLetter, sendLetter } from "@/lib/auth/mail";
import { account as accountCaller, attempt, retryWording } from "@/lib/auth/throttle";
import { authLink, issueAuthToken } from "@/lib/auth/tokens";
import { eraseEmailsTo } from "@/lib/email/outbox";
import { log } from "@/lib/platform/log";

import { adminActor, ownerActor, type AdminActor } from "./access";
import { diffFields, recordAudit } from "./audit";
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

function text(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
}

const NOT_A_CUSTOMER = "That is not an open customer account. Staff logins are managed on the staff page.";
const THREW = "That did not go through, and nothing was changed. Try again; if it keeps failing, check the server log.";

type Customer = { id: number; email: string; name: string; phone: string | null; notes: string | null };

/** The open CUSTOMER account with this id, or null — owner and staff rows never qualify. */
async function openCustomer(userId: number): Promise<Customer | null> {
  const [row] = await db
    .select({ id: users.id, email: users.email, name: users.name, phone: users.phone, notes: users.notes })
    .from(users)
    .where(and(eq(users.id, userId), eq(users.role, "customer"), isNull(users.deletedAt)))
    .limit(1);
  return row ?? null;
}

function pathFor(userId: number): string {
  return `/admin/customers/${userId}`;
}

/** An audit line for a send that has already happened. A failed write is logged, never shown as the send failing. */
async function auditSend(actor: AdminActor, userId: number, action: string, summary: string): Promise<void> {
  try {
    await recordAudit(db, actor, { action, entity: "user", entityId: userId, summary }, nowMs());
  } catch (error) {
    log.error("admin.customer_audit_failed", error, { actorId: actor.user.id, userId });
  }
}

/* ────────────────────────────────────────────────────────────────────────────
   Reset link
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Email the customer a password reset link at the address on file. The same
 * link, letter and rules as the public "forgotten password" form (auth/reset.ts):
 * one hour, single use, newest wins, and it shares that form's cap of three
 * reset emails per account per hour — so neither door can be used to flood a
 * customer's inbox. Staff see that it went, never the link.
 */
export async function sendCustomerResetLinkAction(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await adminActor();
  const userId = readId(formData, "userId");
  if (userId === null) return failure("No customer was named.");

  const customer = await openCustomer(userId);
  if (!customer) return failure(NOT_A_CUSTOMER);
  // A counter account created without an email carries a `.invalid`
  // placeholder: there is nobody to send a link to (the outbox refuses it too).
  if (customer.email.toLowerCase().endsWith(".invalid")) {
    return failure("There is no email address on file for this customer. The owner can add their real address on their storage contract page.");
  }

  const cap = await attempt("reset-email", accountCaller(customer.id));
  if (!cap.allowed) {
    return failure(`Three reset emails have gone to this account in the last hour. Try again ${retryWording(cap.retryAfterSeconds)}.`);
  }

  try {
    const issued = await issueAuthToken({ userId: customer.id, purpose: "password_reset", ip: actor.ip ?? null });
    const link = authLink("password_reset", issued.token);
    if (!link) {
      log.error("auth.no_site_origin", undefined, { purpose: "password_reset", userId: customer.id });
      return failure("No link could be sent: SITE_ORIGIN is not set on the server, so it would point nowhere.");
    }
    const sent = await sendLetter("password_reset", customer.email, passwordResetLetter(customer.name, link), {
      userId: customer.id,
      // The token row id, never the token: the outbox must hold nothing usable.
      dedupeKey: `password_reset:${issued.tokenId}`,
    });
    await auditSend(
      actor,
      customer.id,
      "customer.reset_link_sent",
      sent ? `Sent customer #${customer.id} a password reset link` : `Tried to send customer #${customer.id} a password reset link; the email did not go out`,
    );
    revalidatePath(pathFor(customer.id));
    return sent
      ? success("Reset link sent to the address on file. It works once, for an hour. The customer chooses the new password themselves.")
      : failure("The reset email did not go out (the email provider refused it or is not set up). Check the outbox.");
  } catch (error) {
    log.error("admin.customer_reset_failed", error, { actorId: actor.user.id, userId: customer.id });
    return failure(THREW);
  }
}

/* ────────────────────────────────────────────────────────────────────────────
   Email change (owner)
   ──────────────────────────────────────────────────────────────────────────*/

const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254, "That address is too long.")
  .pipe(z.email("That is not an email address."));

/**
 * Start moving the account to a new address. Nothing changes here: a link
 * goes to the NEW address, and the change happens only when someone opens it
 * and enters the account's password (auth/links.ts completeEmailChange, which
 * also signs the account out everywhere; the confirm action then tells the
 * old address). So a mistyped address, or one a caller lied about, changes
 * nothing — the person at that mailbox does not have the password.
 */
export async function startCustomerEmailChangeAction(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await ownerActor();
  const userId = readId(formData, "userId");
  if (userId === null) return failure("No customer was named.");

  const parsed = emailSchema.safeParse(text(formData, "email"));
  if (!parsed.success) return failure(parsed.error.issues[0]?.message ?? "That is not an email address.");
  const target = parsed.data;

  const customer = await openCustomer(userId);
  if (!customer) return failure(NOT_A_CUSTOMER);
  if (customer.email.toLowerCase() === target) return failure("That is already the address on the account.");

  let result;
  try {
    result = await issueEmailChange(customer.id, target);
  } catch (error) {
    log.error("admin.customer_email_change_failed", error, { actorId: actor.user.id, userId: customer.id });
    return failure(THREW);
  }

  if (result.reason === "in_use") return failure("That address already belongs to another account. Nothing was changed.");
  if (result.reason === "invalid") return failure("That is not an email address.");
  if (result.reason === "no_user") return failure(NOT_A_CUSTOMER);
  if (result.reason === "no_origin") {
    return failure("No link could be sent: SITE_ORIGIN is not set on the server, so it would point nowhere.");
  }

  // The new address is deliberately not copied into the audit trail: until it
  // is confirmed it may be a typo, i.e. a stranger's address.
  await auditSend(
    actor,
    customer.id,
    "customer.email_change_started",
    result.sent
      ? `Sent customer #${customer.id} a link to confirm a new email address`
      : `Started an email change for customer #${customer.id}; the link did not go out`,
  );
  revalidatePath(pathFor(customer.id));
  return result.sent
    ? success(
        "A confirmation link is on its way to the new address. Nothing changes until the customer opens it and enters their password; then they are signed out everywhere and the old address is told.",
      )
    : failure("The confirmation email did not go out (the email provider refused it or is not set up). Check the outbox.");
}

/* ────────────────────────────────────────────────────────────────────────────
   Phone and note
   ──────────────────────────────────────────────────────────────────────────*/

const PHONE = /^[0-9+().\-\s]*(?:(?:ext|x)\.?\s*[0-9]{1,6})?$/i;

const contactSchema = z.object({
  phone: z
    .string()
    .trim()
    .max(40, "Keep the phone number under 40 characters.")
    .refine((value) => PHONE.test(value), "A phone number is digits, spaces, + ( ) - and an extension."),
  notes: z.string().trim().max(1000, "Keep the note under 1,000 characters."),
});

/**
 * Correct the phone number and edit the shop's note on the account. The note
 * is staff-visible only (schema.ts) and is erased with the rest of the
 * account on closure.
 *
 * The audit line names the fields that changed and never their values. A
 * closure erases these columns, but it only cuts the account's CURRENT
 * identifiers out of the audit trail — an old phone number or a note quoting
 * a gate code would survive there as a second copy. Who changed what, and
 * when, is the record; the values live on the row, where erasure reaches them.
 * The read and the write share a row lock, so "changed" is exact.
 */
export async function saveCustomerContactAction(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await adminActor();
  const userId = readId(formData, "userId");
  if (userId === null) return failure("No customer was named.");

  const parsed = contactSchema.safeParse({ phone: text(formData, "phone"), notes: text(formData, "notes") });
  if (!parsed.success) return failure(parsed.error.issues[0]?.message ?? "Check the phone number and note.");
  const next = { phone: parsed.data.phone || null, notes: parsed.data.notes || null };

  const now = nowMs();
  let outcome: "missing" | "unchanged" | string[];
  try {
    outcome = await db.transaction(async (tx) => {
      const [current] = await tx
        .select({ phone: users.phone, notes: users.notes })
        .from(users)
        .where(and(eq(users.id, userId), eq(users.role, "customer"), isNull(users.deletedAt)))
        .limit(1)
        .for("update");
      if (!current) return "missing" as const;

      const diff = diffFields(current, next);
      if (diff.changed.length === 0) return "unchanged" as const;

      await tx.update(users).set({ ...next, updatedAt: now }).where(eq(users.id, userId));
      await recordAudit(
        tx,
        actor,
        {
          action: "customer.contact_updated",
          entity: "user",
          entityId: userId,
          summary: `Updated the ${diff.changed.map((key) => (key === "notes" ? "note" : "phone number")).join(" and ")} on customer #${userId}`,
          // Names only, never values (see above).
          after: { changed: diff.changed },
        },
        now,
      );
      return diff.changed;
    });
  } catch (error) {
    log.error("admin.customer_contact_failed", error, { actorId: actor.user.id, userId });
    return failure(THREW);
  }

  if (outcome === "missing") return failure(NOT_A_CUSTOMER);
  if (outcome === "unchanged") return success("Nothing had changed.");
  revalidatePath(pathFor(userId));
  return success("Saved.");
}

/* ────────────────────────────────────────────────────────────────────────────
   Closure (owner)
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Close the account on the customer's behalf — the same erasure the customer
 * runs from their own account (lib/account/closure.ts closeAccount, P-011),
 * with the same refusals: tires still in the rack, an order or appointment
 * still in progress. It cannot be undone, so the owner types the account's
 * email address to confirm, and the closing notice goes to that address
 * afterwards — if the request did not come from the account's owner, they
 * hear about it. closeAccount writes the closure's audit line in its own
 * transaction, attributed to the owner who did it (`closedBy`).
 */
export async function closeCustomerAccountAction(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await ownerActor();
  const userId = readId(formData, "userId");
  if (userId === null) return failure("No customer was named.");

  const customer = await openCustomer(userId);
  if (!customer) return failure(NOT_A_CUSTOMER);
  if (text(formData, "confirm").trim().toLowerCase() !== customer.email.toLowerCase()) {
    return failure("Type the account’s email address exactly to confirm. Nothing was changed.");
  }

  let result;
  try {
    const blockers = await closureBlockers(customer.id);
    if (blockers.storageSets > 0) {
      return failure(
        `The shop is still holding ${blockers.storageSets === 1 ? "a set" : `${blockers.storageSets} sets`} of this customer’s tires. Hand them back or end the storage contract first.`,
      );
    }
    if (isBlocked(blockers)) {
      const which = blockers.openOrderReferences[0];
      return failure(
        `${which ? `Order ${which} is` : "An appointment is"} still in progress and needs the customer’s details. Finish or cancel it first.`,
      );
    }
    result = await closeAccount(customer.id, nowMs(), {
      closedBy: { id: actor.user.id, email: actor.user.email, role: actor.user.role },
    });
  } catch (error) {
    log.error("admin.customer_close_failed", error, { actorId: actor.user.id, userId: customer.id });
    return failure(THREW);
  }
  if (!result.ok) {
    return failure(
      result.reason === "gone"
        ? NOT_A_CUSTOMER
        : "Something on the account is still in progress (an order, an appointment or tires in the rack). Nothing was changed.",
    );
  }

  const { formerEmail, formerName } = result;
  after(async () => {
    await sendLetter("account_closed", formerEmail, accountClosedLetter(formerName), { userId: customer.id });
    try {
      // The notice's own outbox row still names the address. Not for long.
      await eraseEmailsTo(formerEmail);
    } catch (error) {
      log.error("admin.closure_notice_erase_failed", error, { userId: customer.id });
    }
  });

  revalidatePath(pathFor(customer.id));
  revalidatePath("/admin/customers");
  return success(
    "The account is closed and its personal details are erased. The orders stay on the books under “Closed account”. A closing notice went to the old address.",
  );
}
