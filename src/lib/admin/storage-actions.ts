"use server";

/**
 * The rack: seasonal storage, the shop's recurring-revenue line (P-029).
 *
 * Counter intake for a walk-in or phone customer, moving a set to another
 * shelf, the swap-and-renew into next season, editing what is stored, status
 * moves, and the swap reminder — a real queued email, not a timestamp.
 *
 * Every export is a public endpoint, so each one resolves the actor first
 * (owner or staff; anyone else is redirected before anything is read) and
 * does its work in one transaction that locks the contract row and writes the
 * audit line before it commits.
 *
 * ── ONE SET PER SHELF ───────────────────────────────────────────────────────
 * The database refuses two live contracts on one rack position: a partial
 * unique index on storage_contracts(bay) for awaiting_dropoff, active and
 * ready_for_swap. Every path that puts a contract on a shelf — intake,
 * reassignment, renewal, reactivating an expired contract — checks the shelf
 * inside its transaction for a readable refusal, and the index is the guard
 * when two counters race for the same shelf: the second write is refused,
 * never both landed.
 * ────────────────────────────────────────────────────────────────────────────
 */

import { randomBytes } from "node:crypto";

import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import {
  affected,
  db,
  firstRow,
  STORAGE_OCCUPYING_STATUSES,
  STORAGE_STATUSES,
  storageContracts,
  users,
  vehicles,
  type StorageStatus,
  type Tx,
} from "@/db";
import { storageSeasonOptions, torontoParts } from "@/components/shop/scheduling";
import { hashPassword } from "@/lib/auth/password";
import { mayContact, recordConsent, SERVICE_REMINDER_WORDING_V1 } from "@/lib/compliance/consent";
import { UnsubscribeUnavailableError } from "@/lib/compliance/unsubscribe";
import { queueEmail } from "@/lib/email/outbox";
import { REMIND_DAYS_AHEAD, storageReminderEmail } from "@/lib/jobs/storage-reminders";
import { sendLetter } from "@/lib/auth/mail";
import { account as accountCaller, attempt } from "@/lib/auth/throttle";
import { authLink, issueAuthToken } from "@/lib/auth/tokens";
import { SHOP } from "@/components/shop/shop-info";
import { log } from "@/lib/platform/log";
import { storageReference } from "@/lib/platform/references";

import { adminActor, ownerActor } from "./access";
import { diffFields, recordAudit } from "./audit";
import { isUniqueViolation, OrderRefusal, parseDollarsStrict } from "./order-effects";
import {
  isPlaceholderEmail,
  reminderOpensAt,
  renewalWindow,
  searchIntakeCustomers,
  standardStorageFee,
  type IntakeCustomer,
} from "./order-reads";
import {
  formatStoredCents,
  normaliseRackCode,
  STORAGE_STATUS_LABELS,
  STORAGE_TRANSITIONS,
} from "./status";
import { formatDay, nowMs } from "./time";
import type { ActionState, PromotionFormState } from "./types";

/**
 * A form with errors per field. Structurally the promotion editor's state
 * ({ ok, errors, message }), which the intake form reuses rather than adding
 * a second identical type.
 */
type FieldFormState = PromotionFormState;

const BAY_UNIQUE = "storage_contracts_bay_live_unique";
const OCCUPYING: readonly string[] = STORAGE_OCCUPYING_STATUSES;

/* ────────────────────────────────────────────────────────────────────────────
   Helpers
   ──────────────────────────────────────────────────────────────────────────*/

function failure(error: string): ActionState {
  return { ok: false, message: null, error };
}

function success(message: string): ActionState {
  return { ok: true, message, error: null };
}

function readId(formData: FormData, key: string): number | null {
  const raw = formData.get(key);
  if (typeof raw !== "string" || !/^\d{1,10}$/.test(raw.trim())) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647 ? parsed : null;
}

function readText(formData: FormData, key: string, max: number): string {
  const raw = formData.get(key);
  return typeof raw === "string" ? raw.trim().slice(0, max) : "";
}

function readFlag(formData: FormData, key: string): boolean {
  const raw = formData.get(key);
  return raw === "1" || raw === "on" || raw === "true";
}

/** 1 to 8 tires: a set, a set and spares, or a dually's rear. */
function parseTireCount(raw: string): number | null {
  if (!/^\d{1,2}$/.test(raw)) return null;
  const count = Number(raw);
  return count >= 1 && count <= 8 ? count : null;
}

/** "225/65R17", "LT265/70R17", "31X10.50R15". Upper-cased; blank is "not recorded". */
function parseSizeCode(raw: string): string | null | undefined {
  const code = raw.trim().toUpperCase().replace(/\s+/g, "");
  if (code === "") return null;
  return /^[A-Z0-9][A-Z0-9/.\-X]{3,19}$/.test(code) && /\d/.test(code) ? code : undefined;
}

/**
 * Tread depths in 32nds, one per tire, e.g. "9, 9, 8.5, 8". Blank is "not
 * taken". Each reading is 0–20 in steps of a half; the count must match the
 * number of tires, so a depth can always be read against a wheel position.
 */
function parseTreadDepths(raw: string, tireCount: number): number[] | null | undefined {
  const text = raw.trim();
  if (text === "") return null;
  const parts = text.split(/[\s,;/]+/).filter((part) => part !== "");
  if (parts.length !== tireCount) return undefined;
  const depths: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,2}(\.5|\.0)?$/.test(part)) return undefined;
    const value = Number(part);
    if (value < 0 || value > 20) return undefined;
    depths.push(value);
  }
  return depths;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The live contract already on `bay`, other than `exceptId`. */
async function shelfHolder(tx: Tx, bay: string, exceptId: number | null): Promise<{ reference: string } | null> {
  const [holder] = await tx
    .select({ reference: storageContracts.reference })
    .from(storageContracts)
    .where(
      and(
        eq(storageContracts.bay, bay),
        inArray(storageContracts.status, [...STORAGE_OCCUPYING_STATUSES]),
        exceptId == null ? undefined : ne(storageContracts.id, exceptId),
      ),
    )
    .limit(1);
  return holder ?? null;
}

async function nextStorageReference(tx: Tx, now: number): Promise<string> {
  const row = firstRow<{ value: number | string }>(await tx.execute(sql`select nextval('storage_reference_seq') as "value"`));
  const value = Number(row?.value);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("storage_reference_seq returned no value.");
  return storageReference(value, torontoParts(now).year);
}

function revalidateRack(contractId?: number): void {
  revalidatePath("/admin");
  revalidatePath("/admin/storage");
  if (contractId != null) revalidatePath(`/admin/storage/${contractId}`);
}

/** The contract row, held FOR UPDATE until `tx` ends. */
async function lockContract(tx: Tx, contractId: number) {
  const [contract] = await tx
    .select()
    .from(storageContracts)
    .where(eq(storageContracts.id, contractId))
    .limit(1)
    .for("update");
  return contract ?? null;
}

/* ════════════════════════════════════════════════════════════════════════════
   STATUS
   ══════════════════════════════════════════════════════════════════════════*/

/**
 * Move a contract along its state machine. Reactivating an expired contract
 * puts it back on its shelf, so the shelf is checked first: P-029 found that
 * expired → active could put two live sets on one rack position.
 */
export async function updateStorageStatus(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await adminActor();

  const contractId = readId(formData, "contractId");
  if (contractId == null) return failure("No contract was named.");
  const rawNext = String(formData.get("status") ?? "");
  if (!(STORAGE_STATUSES as readonly string[]).includes(rawNext)) return failure("That is not a contract state.");
  const next = rawNext as StorageStatus;

  const now = nowMs();
  let bay = "";
  try {
    const outcome = await db.transaction(async (tx) => {
      const contract = await lockContract(tx, contractId);
      if (!contract) return { kind: "missing" as const };
      bay = contract.bay;
      const current = contract.status as StorageStatus;
      if (!(STORAGE_TRANSITIONS[current] ?? []).includes(next)) return { kind: "illegal" as const, current };

      if (OCCUPYING.includes(next) && !OCCUPYING.includes(current)) {
        const holder = await shelfHolder(tx, contract.bay, contract.id);
        if (holder) {
          throw new OrderRefusal(
            `Rack ${contract.bay} is holding ${holder.reference} now. Move this contract to a free shelf before putting it back in the rack.`,
          );
        }
      }

      const moved = await tx
        .update(storageContracts)
        .set({ status: next, updatedAt: now })
        .where(and(eq(storageContracts.id, contractId), eq(storageContracts.status, current)))
        .returning({ id: storageContracts.id });
      if (affected(moved) === 0) throw new OrderRefusal("The contract changed while you were looking at it. Reload it.");

      await recordAudit(
        tx,
        actor,
        {
          action: "update",
          entity: "storage_contract",
          entityId: contractId,
          summary: `Rack ${contract.bay} (${contract.reference}) → ${STORAGE_STATUS_LABELS[next].toLowerCase()}`,
          before: { status: current },
          after: { status: next },
        },
        now,
      );
      return { kind: "ok" as const, reference: contract.reference };
    });

    if (outcome.kind === "missing") return failure("That contract no longer exists.");
    if (outcome.kind === "illegal") {
      return failure(`${STORAGE_STATUS_LABELS[outcome.current]} cannot move to ${STORAGE_STATUS_LABELS[next].toLowerCase()}.`);
    }
    revalidateRack(contractId);
    return success(`${outcome.reference} is ${STORAGE_STATUS_LABELS[next].toLowerCase()}.`);
  } catch (error) {
    if (error instanceof OrderRefusal) return failure(error.message);
    if (isUniqueViolation(error, BAY_UNIQUE)) {
      return failure(`Rack ${bay} was just given to another set. Move this contract to a free shelf first.`);
    }
    log.error("admin.storage_status_failed", error, { contractId });
    return failure("The change could not be saved. Nothing was written; try again.");
  }
}

/* ════════════════════════════════════════════════════════════════════════════
   THE SWAP REMINDER
   ══════════════════════════════════════════════════════════════════════════*/

/** Same key the daily job uses, so the job and a counter press never send one season twice. */
function reminderDedupeKey(contract: { id: number; season: string; endsAt: number }): string {
  return `storage_reminder:${contract.id}:${contract.season}-${new Date(contract.endsAt).getUTCFullYear()}`;
}

/**
 * Email the customer that their swap window is open, now (P-029, P-010).
 *
 * A real queued email (`storage_reminder`, transactional), written in the same
 * transaction as `reminder_sent_at` and the audit line, so the stamp never
 * says a customer was told when nothing was queued. Honours the customer's
 * choice exactly as the daily job does: the reminder box must be on and the
 * consent evidence must not say withdrawn (mayContact), and a closed account
 * or one with no address is never written to. The text is the job's own,
 * with its unsubscribe footer; when no unsubscribe link can be made, nothing
 * is sent. Once per season: a contract already reminded is refused, and the
 * dedupe key matches the daily job's.
 */
export async function sendStorageReminder(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await adminActor();

  const contractId = readId(formData, "contractId");
  if (contractId == null) return failure("No contract was named.");

  const now = nowMs();
  try {
    const outcome = await db.transaction(async (tx) => {
      const contract = await lockContract(tx, contractId);
      if (!contract) return { kind: "missing" as const };
      if (contract.status !== "active" && contract.status !== "ready_for_swap") {
        throw new OrderRefusal(`${contract.reference} has no set in the rack to swap, so there is nothing to remind about.`);
      }
      if (contract.reminderSentAt != null) {
        throw new OrderRefusal(`${contract.reference} was already reminded on ${formatDay(contract.reminderSentAt)}.`);
      }
      /* The season's one reminder goes in the window the daily job uses. Sent
         months early, it would be the season's reminder and the job would
         never send the one that matters. */
      if (now < reminderOpensAt(contract.endsAt)) {
        throw new OrderRefusal(
          `The swap window opens on ${formatDay(contract.endsAt)}. The reminder can go from ${formatDay(reminderOpensAt(contract.endsAt))}, ${REMIND_DAYS_AHEAD} days before.`,
        );
      }

      const [person] = await tx
        .select({
          email: users.email,
          name: users.name,
          phone: users.phone,
          deletedAt: users.deletedAt,
          remindersOn: users.marketingOptIn,
          emailVerifiedAt: users.emailVerifiedAt,
        })
        .from(users)
        .where(eq(users.id, contract.userId))
        .limit(1);
      if (!person || person.deletedAt != null) {
        throw new OrderRefusal("That account is closed, so it is not written to. Hand the set back when they call.");
      }
      if (isPlaceholderEmail(person.email) || !person.email.includes("@")) {
        throw new OrderRefusal(
          `There is no email address on file${person.phone ? `. Call them on ${person.phone}` : ""} and log the call instead.`,
        );
      }
      // An address nobody has proved may be a typo: a stranger's inbox.
      if (person.emailVerifiedAt == null) {
        throw new OrderRefusal(
          "Their email address has not been confirmed yet, so reminders do not go to it. Call them and log the call.",
        );
      }
      // The same two checks the daily job makes: the reminder box on the
      // account, and no withdrawal in the consent evidence for the address.
      if (!person.remindersOn || !(await mayContact(person.email, "service_reminders", tx))) {
        throw new OrderRefusal(
          "They have not asked for swap reminders by email, or have turned them off. Call them instead and log the call.",
        );
      }

      const stamped = await tx
        .update(storageContracts)
        .set({ reminderSentAt: now, updatedAt: now })
        .where(and(eq(storageContracts.id, contractId), isNull(storageContracts.reminderSentAt)))
        .returning({ id: storageContracts.id });
      if (affected(stamped) === 0) throw new OrderRefusal(`${contract.reference} was reminded a moment ago.`);

      // Throws UnsubscribeUnavailableError when no unsubscribe link can be
      // made; that rolls this transaction back, so nothing is stamped.
      const { subject, text } = storageReminderEmail(
        {
          reference: contract.reference,
          season: contract.season,
          endsAt: contract.endsAt,
          tireCount: contract.tireCount,
          tireDescription: contract.tireDescription,
          sizeCode: contract.sizeCode,
          email: person.email,
          name: person.name,
        },
        now,
      );
      const outboxId = await queueEmail(
        {
          kind: "storage_reminder",
          to: person.email,
          subject,
          text,
          relatedRef: contract.reference,
          dedupeKey: reminderDedupeKey(contract),
        },
        { tx },
      );

      await recordAudit(
        tx,
        actor,
        {
          action: "email",
          entity: "storage_contract",
          entityId: contractId,
          summary: `Emailed the swap reminder for ${contract.reference}`,
          before: { reminderSentAt: null },
          after: { reminderSentAt: now, outboxId },
        },
        now,
      );
      return { kind: "ok" as const, reference: contract.reference, queued: outboxId != null };
    });

    if (outcome.kind === "missing") return failure("That contract no longer exists.");
    revalidateRack(contractId);
    return success(
      outcome.queued
        ? `Swap reminder for ${outcome.reference} is on its way.`
        : `This season's reminder for ${outcome.reference} had already been queued; it is marked reminded.`,
    );
  } catch (error) {
    if (error instanceof OrderRefusal) return failure(error.message);
    if (error instanceof UnsubscribeUnavailableError) {
      log.error("admin.storage_reminder_no_unsubscribe_link", undefined, { contractId });
      return failure(
        "Reminder emails are switched off until the unsubscribe link is configured (APP_ENCRYPTION_KEY and SITE_ORIGIN). Call them and log the call.",
      );
    }
    log.error("admin.storage_reminder_failed", error, { contractId });
    return failure("The reminder could not be queued. Nothing was sent; try again.");
  }
}

/**
 * The customer was told some other way — a phone call, at the counter. Marks
 * the contract reminded for the season (the daily job then leaves it alone),
 * and says so honestly in the audit line: nothing was emailed.
 */
export async function logStorageReminderCall(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await adminActor();

  const contractId = readId(formData, "contractId");
  if (contractId == null) return failure("No contract was named.");

  const now = nowMs();
  try {
    const outcome = await db.transaction(async (tx) => {
      const contract = await lockContract(tx, contractId);
      if (!contract) return { kind: "missing" as const };
      if (contract.reminderSentAt != null) {
        throw new OrderRefusal(`${contract.reference} was already reminded on ${formatDay(contract.reminderSentAt)}.`);
      }
      await tx
        .update(storageContracts)
        .set({ reminderSentAt: now, updatedAt: now })
        .where(and(eq(storageContracts.id, contractId), isNull(storageContracts.reminderSentAt)));
      await recordAudit(
        tx,
        actor,
        {
          action: "update",
          entity: "storage_contract",
          entityId: contractId,
          summary: `Logged a phone or counter reminder for ${contract.reference} (no email sent)`,
          before: { reminderSentAt: null },
          after: { reminderSentAt: now },
        },
        now,
      );
      return { kind: "ok" as const, reference: contract.reference };
    });
    if (outcome.kind === "missing") return failure("That contract no longer exists.");
    revalidateRack(contractId);
    return success(`Logged: ${outcome.reference} has been told.`);
  } catch (error) {
    if (error instanceof OrderRefusal) return failure(error.message);
    log.error("admin.storage_reminder_log_failed", error, { contractId });
    return failure("That could not be saved. Try again.");
  }
}

/* ════════════════════════════════════════════════════════════════════════════
   CLAIMING A COUNTER ACCOUNT
   ══════════════════════════════════════════════════════════════════════════*/

/**
 * Email a counter-created account a link to set its password. It is a
 * password-reset token under the hood (hashed, single use, an hour), with a
 * letter that says what it is: the shop set up an account for their storage.
 * Opening it and choosing a password also marks the address confirmed
 * (auth/reset.ts), and reminders wait for that. A verification link would
 * not do: confirming an address asks for the account's password, and a
 * counter account has none anybody knows.
 *
 * Capped with the reset cap (three an hour per account). Never throws:
 * a link that did not go is logged, and the counter can resend it.
 */
async function sendClaimLink(userId: number, email: string, name: string, ip: string | null): Promise<boolean> {
  try {
    const cap = await attempt("reset-email", accountCaller(userId));
    if (!cap.allowed) return false;
    const issued = await issueAuthToken({ userId, purpose: "password_reset", ip });
    const link = authLink("password_reset", issued.token);
    if (!link) {
      log.error("auth.no_site_origin", undefined, { purpose: "storage_claim", userId });
      return false;
    }
    const first = name.trim().split(/\s+/)[0] || "there";
    return await sendLetter(
      "password_reset",
      email,
      {
        subject: `Your ${SHOP.operatingName} storage account`,
        text: [
          `Hello ${first},`,
          "",
          `The shop has set up an account for your tire storage at ${SHOP.operatingName}. To see your`,
          "storage contract online, and to confirm this is your email address, choose a password here:",
          "",
          link,
          "",
          "The link works once and lasts an hour. If it has run out, use \"Forgotten your password?\" on",
          "the sign-in page with this address. Swap-season reminders start once the address is confirmed.",
          "",
          `If you did not leave tires with us, ignore this email, or call the shop on ${SHOP.phone}.`,
        ].join("\n"),
      },
      { userId, dedupeKey: `password_reset:${issued.tokenId}` },
    );
  } catch (error) {
    log.error("admin.storage_claim_failed", error, { userId });
    return false;
  }
}

/**
 * Give a counter account its real email address (fix 7). OWNER ONLY, and only
 * for an account still holding a `…@counter.invalid` placeholder: a real
 * address is changed through the customer's own confirmed email-change flow,
 * never overwritten here. The address goes on the account unconfirmed; a
 * claim link goes to it, and reminders wait until it is opened. What the
 * customer said about reminders, with this address, is recorded as consent
 * evidence by this owner.
 */
export async function setCounterAccountEmail(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await ownerActor();

  const userId = readId(formData, "userId");
  if (userId == null) return failure("No customer was named.");
  const email = readText(formData, "email", 254).toLowerCase();
  if (!EMAIL_PATTERN.test(email) || email.endsWith(".invalid")) return failure("That is not an email address.");
  const reminders = readFlag(formData, "reminders");
  const contractId = readId(formData, "contractId");

  const now = nowMs();
  let person: { id: number; name: string };
  try {
    person = await db.transaction(async (tx) => {
      const [row] = await tx
        .select({ id: users.id, name: users.name, email: users.email, role: users.role, deletedAt: users.deletedAt })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1)
        .for("update");
      if (!row || row.role !== "customer" || row.deletedAt != null) {
        throw new OrderRefusal("That customer account is not open any more.");
      }
      if (!/@counter\.invalid$/i.test(row.email)) {
        throw new OrderRefusal(
          "This account already has a real address. Change it from the customer's page, which asks them to confirm it.",
        );
      }
      const moved = await tx
        .update(users)
        .set({ email, emailVerifiedAt: null, updatedAt: now })
        .where(and(eq(users.id, userId), eq(users.email, row.email)))
        .returning({ id: users.id });
      if (affected(moved) === 0) throw new OrderRefusal("The account changed while you were looking at it. Reload it.");

      await recordConsent(
        {
          userId,
          email,
          kind: "service_reminders",
          action: reminders ? "granted" : "withdrawn",
          source: "staff",
          wording: SERVICE_REMINDER_WORDING_V1,
          ip: actor.ip ?? null,
          recordedBy: actor.user.id,
        },
        tx,
      );
      // The address itself stays out of the audit trail: until it is confirmed it may be a typo.
      await recordAudit(
        tx,
        actor,
        {
          action: "update",
          entity: "user",
          entityId: userId,
          summary: `Added an email address to counter account #${userId}; a claim link was sent to it`,
          after: { emailVerified: false, reminders },
        },
        now,
      );
      return { id: row.id, name: row.name };
    });
  } catch (error) {
    if (error instanceof OrderRefusal) return failure(error.message);
    if (isUniqueViolation(error, "users_email_lower_unique")) {
      return failure("That address already belongs to another account. Search for that customer instead.");
    }
    log.error("admin.counter_email_failed", error, { userId });
    return failure("The address could not be saved. Nothing was changed; try again.");
  }

  const sent = await sendClaimLink(person.id, email, person.name, actor.ip ?? null);
  revalidatePath(`/admin/customers/${userId}`);
  if (contractId != null) revalidateRack(contractId);
  return sent
    ? success("Address saved. A link to claim the account and confirm the address is on its way; reminders start once it is opened.")
    : success("Address saved, but the claim link did not go out (email is not set up, or three were sent this hour). Try again later.");
}

/* ════════════════════════════════════════════════════════════════════════════
   COUNTER INTAKE
   ══════════════════════════════════════════════════════════════════════════*/

/** The intake form's customer picker: open customer accounts by name, email or phone. */
export async function findIntakeCustomers(query: unknown): Promise<IntakeCustomer[]> {
  await adminActor();
  if (typeof query !== "string") return [];
  return searchIntakeCustomers(query);
}

/**
 * A storage contract written at the counter, for a customer who walked in or
 * phoned (P-029). Contracts used to be created only by an online checkout.
 *
 * The customer is an existing account, or a new one created here: name, and
 * an email or a phone. A new account has no usable password (the customer can
 * claim it with "forgot password" from a real address), and the swap-reminder
 * choice they gave at the counter is recorded as a consent event with the
 * wording read to them, by this staff member. With no email, the account
 * carries a `.invalid` placeholder that is never mailed.
 *
 * Everything — account, vehicle, contract, consent, audit — is one
 * transaction. The shelf is the database's to refuse; a refused shelf writes
 * nothing at all. On success the counter lands on the new contract's page.
 */
export async function createStorageContract(_previous: FieldFormState, formData: FormData): Promise<FieldFormState> {
  const actor = await adminActor();
  const now = nowMs();
  const errors: Record<string, string> = {};

  // ── who ──
  const customerMode = formData.get("customerMode") === "new" ? "new" : "existing";
  const customerId = customerMode === "existing" ? readId(formData, "customerId") : null;
  const newName = readText(formData, "newName", 120);
  const rawEmail = readText(formData, "newEmail", 254).toLowerCase();
  const newPhone = readText(formData, "newPhone", 40);
  const reminders = readFlag(formData, "reminders");
  if (customerMode === "existing" && customerId == null) errors.customerId = "Find the customer, or add a new one.";
  if (customerMode === "new") {
    if (newName === "") errors.newName = "Their name, as it goes on the bay tag.";
    if (rawEmail !== "" && !EMAIL_PATTERN.test(rawEmail)) errors.newEmail = "That is not an email address.";
    if (rawEmail === "" && newPhone === "") errors.newPhone = "An email or a phone number, so the shop can reach them.";
    if (rawEmail.endsWith(".invalid")) errors.newEmail = "That is not an email address.";
  }

  // ── the car ──
  const vehicleMode = String(formData.get("vehicleMode") ?? "none");
  const vehicleId = vehicleMode === "existing" ? readId(formData, "vehicleId") : null;
  const vehicleYearRaw = readText(formData, "vehicleYear", 4);
  const vehicleMake = readText(formData, "vehicleMake", 40);
  const vehicleModel = readText(formData, "vehicleModel", 40);
  const vehiclePlate = readText(formData, "vehiclePlate", 12).toUpperCase();
  const currentYear = torontoParts(now).year;
  const vehicleYear = /^\d{4}$/.test(vehicleYearRaw) ? Number(vehicleYearRaw) : null;
  if (vehicleMode === "existing" && vehicleId == null) errors.vehicleId = "Pick one of their vehicles, or add it.";
  if (vehicleMode === "new") {
    if (vehicleYear == null || vehicleYear < 1950 || vehicleYear > currentYear + 1) errors.vehicleYear = "A model year.";
    if (vehicleMake === "") errors.vehicleMake = "The make.";
    if (vehicleModel === "") errors.vehicleModel = "The model.";
  }

  // ── the set ──
  const tireCount = parseTireCount(readText(formData, "tireCount", 2));
  if (tireCount == null) errors.tireCount = "Between 1 and 8 tires.";
  const sizeCode = parseSizeCode(readText(formData, "sizeCode", 24));
  if (sizeCode === undefined) errors.sizeCode = "A tire size like 225/65R17.";
  const tireDescription = readText(formData, "tireDescription", 160);
  const treadDepths = tireCount == null ? null : parseTreadDepths(readText(formData, "treadDepths", 120), tireCount);
  if (treadDepths === undefined) {
    errors.treadDepths = `One reading per tire in 32nds (${tireCount ?? 4} of them), e.g. 9, 9, 8.5, 8.`;
  }

  // ── where and when ──
  const seasonKey = readText(formData, "season", 40);
  const season = storageSeasonOptions(new Date(now)).find((option) => option.key === seasonKey) ?? null;
  if (season == null) errors.season = "Pick the season this set is stored for.";
  const status = formData.get("status") === "awaiting_dropoff" ? "awaiting_dropoff" : "active";
  const bay = normaliseRackCode(readText(formData, "bay", 12));
  if (bay == null) errors.bay = "A rack code like B-14-03: block, rack, shelf.";
  /* The fee (owner decision D1): the catalogue's standard season storage
     price, unless the OWNER enters another. A staff submission at any other
     figure is refused — otherwise a hand-back and re-intake would get round
     the renewal fee lock. */
  const standardFee = await standardStorageFee();
  const rawPrice = formData.get("price");
  const priceGiven = typeof rawPrice === "string" && rawPrice.trim() !== "";
  const priceCents = priceGiven ? parseDollarsStrict(rawPrice) : standardFee;
  if (priceGiven && priceCents == null) errors.price = "The season fee in dollars, e.g. 120.00.";
  else if (priceCents == null) errors.price = "There is no standard storage fee in the catalogue. The owner sets the fee.";
  else if (!actor.isOwner && priceCents !== standardFee) {
    errors.price =
      standardFee == null
        ? "There is no standard storage fee in the catalogue. The owner sets the fee."
        : `The season fee is ${formatStoredCents(standardFee)}. Only the owner can write a contract at another fee.`;
  }
  const autoRenew = readFlag(formData, "autoRenew");
  const notes = readText(formData, "notes", 500);

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors, message: "Nothing was saved — see the fields marked below." };
  }

  // A new account's password is 32 random bytes nobody is told: unusable until claimed.
  const credential = customerMode === "new" ? await hashPassword(randomBytes(32).toString("base64url")) : null;

  let created: { id: number; reference: string; claim: { userId: number; email: string } | null };
  try {
    created = await db.transaction(async (tx) => {
      // ── the customer ──
      let userId: number;
      let customerEmail: string;
      let createdAccount = false;
      if (customerMode === "existing") {
        const [person] = await tx
          .select({ id: users.id, role: users.role, deletedAt: users.deletedAt, email: users.email })
          .from(users)
          .where(eq(users.id, customerId!))
          .limit(1);
        if (!person || person.role !== "customer" || person.deletedAt != null) {
          throw new OrderRefusal("That customer account is not open any more. Search again.");
        }
        userId = person.id;
        customerEmail = person.email;
      } else {
        const existing =
          rawEmail === ""
            ? undefined
            : (
                await tx
                  .select({ id: users.id, role: users.role, deletedAt: users.deletedAt, email: users.email })
                  .from(users)
                  .where(eq(sql`lower(${users.email})`, rawEmail))
                  .limit(1)
              )[0];
        if (existing) {
          if (existing.role !== "customer" || existing.deletedAt != null) {
            throw new OrderRefusal("That email address belongs to an account that cannot hold a storage contract.");
          }
          // The address is already a customer: the contract goes on their account.
          userId = existing.id;
          customerEmail = existing.email;
        } else {
          customerEmail = rawEmail !== "" ? rawEmail : `walk-in-${randomBytes(9).toString("base64url").toLowerCase()}@counter.invalid`;
          const [row] = await tx
            .insert(users)
            .values({
              email: customerEmail,
              name: newName,
              passwordHash: credential!.passwordHash,
              passwordSalt: credential!.passwordSalt,
              // Hardcoded: a counter form never decides a role.
              role: "customer",
              accountType: "retail",
              phone: newPhone === "" ? null : newPhone,
              marketingOptIn: false,
              createdAt: now,
              updatedAt: now,
            })
            .returning({ id: users.id });
          userId = row.id;
          createdAccount = true;
        }
      }

      // ── the vehicle ──
      let contractVehicleId: number | null = null;
      if (vehicleMode === "existing") {
        const [vehicle] = await tx
          .select({ id: vehicles.id })
          .from(vehicles)
          .where(and(eq(vehicles.id, vehicleId!), eq(vehicles.userId, userId)))
          .limit(1);
        if (!vehicle) throw new OrderRefusal("That vehicle is not on this customer's account.");
        contractVehicleId = vehicle.id;
      } else if (vehicleMode === "new") {
        const [vehicle] = await tx
          .insert(vehicles)
          .values({
            userId,
            year: vehicleYear!,
            make: vehicleMake,
            model: vehicleModel,
            plate: vehiclePlate === "" ? null : vehiclePlate,
            sizeCode: sizeCode ?? null,
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: vehicles.id });
        contractVehicleId = vehicle.id;
      }

      // ── the shelf, then the contract ──
      const holder = await shelfHolder(tx, bay!, null);
      if (holder) throw new OrderRefusal(`Rack ${bay} is already holding ${holder.reference}. Pick a free shelf.`);

      const reference = await nextStorageReference(tx, now);
      const [contract] = await tx
        .insert(storageContracts)
        .values({
          reference,
          userId,
          vehicleId: contractVehicleId,
          orderId: null,
          bay: bay!,
          season: season!.season,
          tireCount: tireCount!,
          tireDescription: tireDescription === "" ? null : tireDescription,
          sizeCode: sizeCode ?? null,
          treadDepths: treadDepths == null ? null : JSON.stringify(treadDepths),
          startsAt: season!.startsAt,
          endsAt: season!.endsAt,
          status,
          priceCents: priceCents!,
          autoRenew,
          notes: notes === "" ? null : notes,
          createdAt: now,
          updatedAt: now,
        })
        // A shelf taken between the check and here comes back empty, not as an error.
        .onConflictDoNothing()
        .returning({ id: storageContracts.id });
      if (!contract) throw new OrderRefusal(`Rack ${bay} was just given to another set. Pick a free shelf.`);

      // ── what they said about reminders, as evidence ──
      if (createdAccount && !isPlaceholderEmail(customerEmail)) {
        await recordConsent(
          {
            userId,
            email: customerEmail,
            kind: "service_reminders",
            action: reminders ? "granted" : "withdrawn",
            source: "staff",
            wording: SERVICE_REMINDER_WORDING_V1,
            ip: actor.ip ?? null,
            recordedBy: actor.user.id,
          },
          tx,
        );
      }

      await recordAudit(
        tx,
        actor,
        {
          action: "create",
          entity: "storage_contract",
          entityId: contract.id,
          summary: `Took in ${tireCount} tires on rack ${bay} — ${reference}${createdAccount ? " (new counter account)" : ""}`,
          after: {
            reference,
            userId,
            bay,
            season: season!.season,
            status,
            tireCount,
            priceCents,
            createdAccount,
          },
        },
        now,
      );
      return {
        id: contract.id,
        reference,
        claim: createdAccount && !isPlaceholderEmail(customerEmail) ? { userId, email: customerEmail } : null,
      };
    });
  } catch (error) {
    if (error instanceof OrderRefusal) return { ok: false, errors: {}, message: error.message };
    if (isUniqueViolation(error, BAY_UNIQUE)) {
      return { ok: false, errors: { bay: "Just taken by another set." }, message: `Rack ${bay} was just given to another set. Pick a free shelf.` };
    }
    if (isUniqueViolation(error, "users_email_lower_unique")) {
      return { ok: false, errors: { newEmail: "Registered a moment ago." }, message: "That address was just registered. Search for the customer instead." };
    }
    log.error("admin.storage_intake_failed", error, {});
    return { ok: false, errors: {}, message: "The contract could not be saved. Nothing was written; try again." };
  }

  /* A new account with a real address gets a claim link (fix 10): opening it
     sets a password and proves the address, and until then no reminder goes
     to it — a typo'd address is a stranger's inbox. After the commit, and
     never allowed to fail the intake. */
  if (created.claim) await sendClaimLink(created.claim.userId, created.claim.email, newName, actor.ip ?? null);

  revalidateRack(created.id);
  redirect(`/admin/storage/${created.id}?created=1`);
}

/* ════════════════════════════════════════════════════════════════════════════
   MOVING A SET
   ══════════════════════════════════════════════════════════════════════════*/

/** Record that a set was moved to another shelf. The new shelf must be free. */
export async function reassignStorageBay(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await adminActor();

  const contractId = readId(formData, "contractId");
  if (contractId == null) return failure("No contract was named.");
  const bay = normaliseRackCode(readText(formData, "bay", 12));
  if (bay == null) return failure("A rack code like B-14-03: block, rack, shelf.");

  const now = nowMs();
  try {
    const outcome = await db.transaction(async (tx) => {
      const contract = await lockContract(tx, contractId);
      if (!contract) return { kind: "missing" as const };
      if (!OCCUPYING.includes(contract.status)) {
        throw new OrderRefusal(`${contract.reference} is not holding a shelf, so there is nothing to move.`);
      }
      if (contract.bay === bay) return { kind: "same" as const, reference: contract.reference };

      const holder = await shelfHolder(tx, bay, contract.id);
      if (holder) throw new OrderRefusal(`Rack ${bay} is already holding ${holder.reference}. Pick a free shelf.`);

      const moved = await tx
        .update(storageContracts)
        .set({ bay, updatedAt: now })
        .where(and(eq(storageContracts.id, contractId), eq(storageContracts.bay, contract.bay)))
        .returning({ id: storageContracts.id });
      if (affected(moved) === 0) throw new OrderRefusal("The contract changed while you were looking at it. Reload it.");

      await recordAudit(
        tx,
        actor,
        {
          action: "update",
          entity: "storage_contract",
          entityId: contractId,
          summary: `Moved ${contract.reference} from rack ${contract.bay} to ${bay}`,
          before: { bay: contract.bay },
          after: { bay },
        },
        now,
      );
      return { kind: "ok" as const, reference: contract.reference, from: contract.bay };
    });

    if (outcome.kind === "missing") return failure("That contract no longer exists.");
    if (outcome.kind === "same") return success(`${outcome.reference} is already on rack ${bay}.`);
    revalidateRack(contractId);
    return success(`${outcome.reference} moved from ${outcome.from} to ${bay}. Re-tag the set.`);
  } catch (error) {
    if (error instanceof OrderRefusal) return failure(error.message);
    if (isUniqueViolation(error, BAY_UNIQUE)) return failure(`Rack ${bay} was just given to another set. Pick a free shelf.`);
    log.error("admin.storage_reassign_failed", error, { contractId });
    return failure("The move could not be saved. Nothing was written; try again.");
  }
}

/* ════════════════════════════════════════════════════════════════════════════
   WHAT IS STORED
   ══════════════════════════════════════════════════════════════════════════*/

/**
 * Edit the description, size, count, tread depths, notes and auto-renew of a
 * contract — what the tech found when the set came in. The season fee is the
 * owner's to change. Only the fields that moved are audited, before and after.
 */
export async function updateStorageDetails(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await adminActor();

  const contractId = readId(formData, "contractId");
  if (contractId == null) return failure("No contract was named.");
  const tireCount = parseTireCount(readText(formData, "tireCount", 2));
  if (tireCount == null) return failure("Between 1 and 8 tires.");
  const sizeCode = parseSizeCode(readText(formData, "sizeCode", 24));
  if (sizeCode === undefined) return failure("A tire size like 225/65R17, or blank.");
  const treadDepths = parseTreadDepths(readText(formData, "treadDepths", 120), tireCount);
  if (treadDepths === undefined) {
    return failure(`Tread depths: one reading per tire in 32nds (${tireCount} of them), e.g. 9, 9, 8.5, 8 — or blank.`);
  }
  const tireDescription = readText(formData, "tireDescription", 160);
  const notes = readText(formData, "notes", 500);
  const autoRenew = readFlag(formData, "autoRenew");
  const rawPrice = formData.get("price");
  const priceGiven = typeof rawPrice === "string" && rawPrice.trim() !== "";
  const priceCents = priceGiven ? parseDollarsStrict(rawPrice) : null;
  if (priceGiven && priceCents == null) return failure("The season fee in dollars, e.g. 120.00.");
  if (priceGiven && !actor.isOwner) return failure("Only the owner can change the season fee.");

  const now = nowMs();
  try {
    const outcome = await db.transaction(async (tx) => {
      const contract = await lockContract(tx, contractId);
      if (!contract) return { kind: "missing" as const };

      const before = {
        tireCount: contract.tireCount,
        sizeCode: contract.sizeCode,
        tireDescription: contract.tireDescription,
        treadDepths: contract.treadDepths,
        notes: contract.notes,
        autoRenew: contract.autoRenew,
        ...(priceGiven ? { priceCents: contract.priceCents } : {}),
      };
      const after = {
        tireCount,
        sizeCode,
        tireDescription: tireDescription === "" ? null : tireDescription,
        treadDepths: treadDepths == null ? null : JSON.stringify(treadDepths),
        notes: notes === "" ? null : notes,
        autoRenew,
        ...(priceGiven ? { priceCents: priceCents! } : {}),
      };
      const diff = diffFields(before, after);
      if (diff.changed.length === 0) return { kind: "same" as const };

      await tx.update(storageContracts).set({ ...after, updatedAt: now }).where(eq(storageContracts.id, contractId));
      await recordAudit(
        tx,
        actor,
        {
          action: "update",
          entity: "storage_contract",
          entityId: contractId,
          summary: `Updated ${diff.changed.join(", ")} on ${contract.reference}`,
          before: diff.before,
          after: diff.after,
        },
        now,
      );
      return { kind: "ok" as const, reference: contract.reference };
    });

    if (outcome.kind === "missing") return failure("That contract no longer exists.");
    if (outcome.kind === "same") return success("Nothing changed.");
    revalidateRack(contractId);
    return success(`${outcome.reference} updated.`);
  } catch (error) {
    log.error("admin.storage_details_failed", error, { contractId });
    return failure("The changes could not be saved. Try again.");
  }
}

/* ════════════════════════════════════════════════════════════════════════════
   SWAP AND RENEW
   ══════════════════════════════════════════════════════════════════════════*/

/**
 * The seasonal swap, recorded as what physically happens: the stored set goes
 * back on the car (this contract is completed) and the set coming off goes
 * onto the rack for the next season (a new contract, other season, same
 * customer and vehicle, the same shelf unless another is given). Both, and
 * both audit lines, in one transaction: the shelf is never empty on paper
 * while it is full in the building, nor the reverse.
 */
export async function renewStorageContract(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await adminActor();

  const contractId = readId(formData, "contractId");
  if (contractId == null) return failure("No contract was named.");
  const rawBay = readText(formData, "bay", 12);
  const requestedBay = rawBay === "" ? null : normaliseRackCode(rawBay);
  if (rawBay !== "" && requestedBay == null) return failure("A rack code like B-14-03, or blank to keep the same shelf.");
  const tireCount = parseTireCount(readText(formData, "tireCount", 2));
  if (tireCount == null) return failure("Between 1 and 8 tires coming off the car.");
  const sizeCode = parseSizeCode(readText(formData, "sizeCode", 24));
  if (sizeCode === undefined) return failure("A tire size like 225/65R17, or blank.");
  const treadDepths = parseTreadDepths(readText(formData, "treadDepths", 120), tireCount);
  if (treadDepths === undefined) {
    return failure(`Tread depths: one reading per tire in 32nds (${tireCount} of them) — or blank.`);
  }
  const tireDescription = readText(formData, "tireDescription", 160);
  const priceCents = parseDollarsStrict(formData.get("price"));
  if (priceCents == null) return failure("The next season's fee in dollars, e.g. 120.00.");
  const status = formData.get("status") === "awaiting_dropoff" ? "awaiting_dropoff" : "active";

  const now = nowMs();
  let bay = requestedBay ?? "";
  let created: { id: number; reference: string; from: string } | null = null;
  try {
    const outcome = await db.transaction(async (tx) => {
      const contract = await lockContract(tx, contractId);
      if (!contract) return { kind: "missing" as const };
      if (contract.status !== "active" && contract.status !== "ready_for_swap") {
        throw new OrderRefusal(`${contract.reference} is ${STORAGE_STATUS_LABELS[contract.status as StorageStatus]?.toLowerCase() ?? contract.status}; only a set in the rack can be swapped and renewed.`);
      }
      if (contract.priceCents !== priceCents && !actor.isOwner) {
        throw new OrderRefusal(`Only the owner can change the season fee. Keep it at ${formatStoredCents(contract.priceCents)}.`);
      }
      bay = requestedBay ?? contract.bay;
      const window = renewalWindow(contract.season, contract.endsAt, now);

      const closed = await tx
        .update(storageContracts)
        .set({ status: "completed", updatedAt: now })
        .where(and(eq(storageContracts.id, contractId), eq(storageContracts.status, contract.status)))
        .returning({ id: storageContracts.id });
      if (affected(closed) === 0) throw new OrderRefusal("The contract changed while you were looking at it. Reload it.");

      const holder = await shelfHolder(tx, bay, null);
      if (holder) throw new OrderRefusal(`Rack ${bay} is already holding ${holder.reference}. Pick a free shelf.`);

      const reference = await nextStorageReference(tx, now);
      const [next] = await tx
        .insert(storageContracts)
        .values({
          reference,
          userId: contract.userId,
          vehicleId: contract.vehicleId,
          orderId: null,
          bay,
          season: window.season,
          tireCount,
          tireDescription: tireDescription === "" ? null : tireDescription,
          sizeCode: sizeCode ?? contract.sizeCode,
          treadDepths: treadDepths == null ? null : JSON.stringify(treadDepths),
          startsAt: window.startsAt,
          endsAt: window.endsAt,
          status,
          priceCents,
          autoRenew: contract.autoRenew,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: storageContracts.id });
      if (!next) throw new OrderRefusal(`Rack ${bay} was just given to another set. Pick a free shelf.`);

      await recordAudit(
        tx,
        actor,
        {
          action: "update",
          entity: "storage_contract",
          entityId: contractId,
          summary: `Swapped ${contract.reference}: set handed back, renewed as ${reference}`,
          before: { status: contract.status },
          after: { status: "completed", renewedAs: reference },
        },
        now,
      );
      await recordAudit(
        tx,
        actor,
        {
          action: "create",
          entity: "storage_contract",
          entityId: next.id,
          summary: `Renewed from ${contract.reference} — ${tireCount} tires on rack ${bay}, ${window.label}`,
          after: { reference, bay, season: window.season, status, priceCents, renewedFrom: contract.reference },
        },
        now,
      );
      created = { id: next.id, reference, from: contract.reference };
      return { kind: "ok" as const };
    });

    if (outcome.kind === "missing") return failure("That contract no longer exists.");
  } catch (error) {
    if (error instanceof OrderRefusal) return failure(error.message);
    if (isUniqueViolation(error, BAY_UNIQUE)) return failure(`Rack ${bay} was just given to another set. Pick a free shelf.`);
    log.error("admin.storage_renew_failed", error, { contractId });
    return failure("The renewal could not be saved. Nothing was written; try again.");
  }

  const done = created as { id: number; reference: string; from: string } | null;
  if (done == null) return failure("The renewal could not be saved. Nothing was written; try again.");
  revalidateRack(contractId);
  revalidatePath(`/admin/storage/${done.id}`);
  redirect(`/admin/storage/${done.id}?renewed=1`);
}
