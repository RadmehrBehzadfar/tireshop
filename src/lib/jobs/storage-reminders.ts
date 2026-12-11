import "server-only";

import { and, asc, eq, gte, inArray, isNull, lte, isNotNull } from "drizzle-orm";

import { affected, db, storageContracts, users } from "@/db";
import { commercialFooter } from "@/lib/compliance/commercial";
import { mayContact } from "@/lib/compliance/consent";
import { UnsubscribeUnavailableError } from "@/lib/compliance/unsubscribe";
import { queueEmail, sellerParticulars } from "@/lib/email/outbox";
import { log } from "@/lib/platform/log";
import { siteOrigin } from "@/lib/platform/settings";

import type { JobContext, JobResult } from "./run";

/**
 * Seasonal swap reminders — the recurring-revenue product's one email.
 *
 * A contract's swap window opens at its `ends_at` (the account page shows it
 * as "Next swap window"). Daily, every live contract whose window opens within
 * REMIND_DAYS_AHEAD days and has not been reminded gets one email, and
 * `reminder_sent_at` is stamped in the SAME transaction as the email is
 * queued: the stamp and the email exist together or not at all, and the
 * conditional stamp means two runs cannot both send. The dedupe key is per
 * contract per season, so a contract that is renewed is reminded again next
 * season and never twice in one.
 *
 * ── WHO GETS ONE ────────────────────────────────────────────────────────────
 * Two checks, both required:
 *   users.marketing_opt_in   the reminder box on the account (the flag is the
 *                            reminder's cache, see compliance/consent.ts), and
 *   mayContact(…)            the consent EVIDENCE for the address, read inside
 *                            the transaction that queues the email: an
 *                            unsubscribe link, a request to staff, or a closed
 *                            account's suppression all stop it, whatever the
 *                            flag says. A contract the evidence refuses has its
 *                            stale flag cleared, so it is not looked at again.
 * Closed accounts are never written to.
 *
 * ── WHAT IT SAYS ────────────────────────────────────────────────────────────
 * Factual information about tires the customer already has in the shop's
 * rack, and nothing else — the moment it carries an offer it becomes
 * marketing under CASL. It ends with commercialFooter(): who the shop is, its
 * mailing address, and an unsubscribe link that works without signing in.
 * A link that cannot be made (no APP_ENCRYPTION_KEY or SITE_ORIGIN) stops the
 * send: a reminder the customer cannot stop is not sent at all. The outbox
 * re-checks consent at send time and adds the RFC 8058 one-click headers.
 *
 * Staff can still log a reminder they made by phone from the admin; that
 * stamps the same column, and this job then leaves the contract alone.
 */

/** Tell them this far ahead of the window opening. */
export const REMIND_DAYS_AHEAD = 14;
/**
 * And still tell them if the window opened this recently: a job that did not
 * run for a few days must not skip a season. Older than this, the shop has
 * surely been in touch already.
 */
export const REMIND_DAYS_LATE = 7;
const BATCH = 100;
const DAY_MS = 86_400_000;

const dateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Toronto",
  weekday: "long",
  month: "long",
  day: "numeric",
  year: "numeric",
});

function oneLine(value: string | null | undefined, max: number): string {
  return (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

/** What the reminder is written from. */
export type ReminderContract = {
  reference: string;
  season: string;
  endsAt: number;
  tireCount: number;
  tireDescription: string | null;
  sizeCode: string | null;
  email: string;
  name: string;
};

type Due = ReminderContract & { id: number; userId: number };

/**
 * The reminder text. Factual only: which tires, when, and how to book — then
 * the sender identification and this address's unsubscribe link. Throws
 * UnsubscribeUnavailableError when the link cannot be made; the caller lets
 * that stop the send.
 */
export function storageReminderEmail(contract: ReminderContract, now: number): { subject: string; text: string } {
  const seller = sellerParticulars();
  const first = oneLine(contract.name, 80).split(" ")[0] || "there";
  const stored = contract.season === "winter" ? "winter" : contract.season === "summer" ? "summer" : "stored";
  const opensIn = Math.round((contract.endsAt - now) / DAY_MS);
  const when =
    opensIn > 0 ? `opens on ${dateFormatter.format(new Date(contract.endsAt))}` : "is open now";
  const what = [
    `${contract.tireCount} ${stored} tire${contract.tireCount === 1 ? "" : "s"}`,
    oneLine(contract.sizeCode, 30),
    oneLine(contract.tireDescription, 120) ? `(${oneLine(contract.tireDescription, 120)})` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const origin = siteOrigin();

  const text = [
    `Hello ${first},`,
    "",
    `Your seasonal swap window ${when}. Your ${what} are in our storage rack under`,
    `contract ${oneLine(contract.reference, 40)}.`,
    "",
    `To book the changeover, call ${seller.phone} or reply to ${seller.email}.`,
    ...(origin ? [`Your storage details: ${origin}/account/storage`] : []),
    "",
    "You are getting this because you asked to be told when your swap window opens.",
    "",
    commercialFooter(contract.email, "service_reminders"),
  ].join("\n");

  return { subject: `Your swap window ${when} — ${oneLine(contract.reference, 40)}`, text };
}

export type StorageReminderReport = {
  due: number;
  sent: number;
  alreadyHandled: number;
  /** The address has turned the reminder off (link, staff, closed account). Nothing queued; the stale flag cleared. */
  optedOut: number;
  failed: number;
  stoppedEarly: boolean;
};

export async function sendStorageReminders(
  options: { now?: number; deadline?: number } = {},
): Promise<StorageReminderReport> {
  const now = options.now ?? Date.now();
  const deadline = options.deadline ?? Number.POSITIVE_INFINITY;
  const report: StorageReminderReport = { due: 0, sent: 0, alreadyHandled: 0, optedOut: 0, failed: 0, stoppedEarly: false };

  const due: Due[] = await db
    .select({
      id: storageContracts.id,
      userId: users.id,
      reference: storageContracts.reference,
      season: storageContracts.season,
      endsAt: storageContracts.endsAt,
      tireCount: storageContracts.tireCount,
      tireDescription: storageContracts.tireDescription,
      sizeCode: storageContracts.sizeCode,
      email: users.email,
      name: users.name,
    })
    .from(storageContracts)
    .innerJoin(users, eq(users.id, storageContracts.userId))
    .where(
      and(
        // Tires physically in the rack. awaiting_dropoff has nothing to swap yet.
        inArray(storageContracts.status, ["active", "ready_for_swap"]),
        isNull(storageContracts.reminderSentAt),
        lte(storageContracts.endsAt, now + REMIND_DAYS_AHEAD * DAY_MS),
        gte(storageContracts.endsAt, now - REMIND_DAYS_LATE * DAY_MS),
        isNull(users.deletedAt),
        /* Only to an address the customer has proved is theirs: a walk-in typed
           in at the counter stays unconfirmed until they claim it, and a typo
           must not send their rack and plate to a stranger. */
        isNotNull(users.emailVerifiedAt),
        eq(users.marketingOptIn, true),
      ),
    )
    .orderBy(asc(storageContracts.endsAt), asc(storageContracts.id))
    .limit(BATCH);
  report.due = due.length;

  for (const contract of due) {
    if (Date.now() >= deadline) {
      report.stoppedEarly = true;
      break;
    }
    if (!contract.email.includes("@")) continue;
    const season = `${contract.season}-${new Date(contract.endsAt).getUTCFullYear()}`;

    // Built before the transaction: it is pure, and the one way it fails (no
    // unsubscribe link can be made) must stop this send without a stamp.
    let message: { subject: string; text: string };
    try {
      message = storageReminderEmail(contract, now);
    } catch (error) {
      report.failed += 1;
      if (error instanceof UnsubscribeUnavailableError) {
        log.error("storage_reminder.no_unsubscribe_link", undefined, { contractId: contract.id });
      } else {
        log.error("storage_reminder.failed", error, { contractId: contract.id });
      }
      continue;
    }

    try {
      const outcome = await db.transaction(async (tx) => {
        /* Read inside the transaction that queues, immediately before it: an
           unsubscribe that has committed by now is honoured. One that lands
           after is caught by the outbox's own check at send time. */
        if (!(await mayContact(contract.email, "service_reminders", tx))) {
          await tx
            .update(users)
            .set({ marketingOptIn: false, updatedAt: Date.now() })
            .where(and(eq(users.id, contract.userId), eq(users.marketingOptIn, true)));
          return "opted_out" as const;
        }
        const stamped = await tx
          .update(storageContracts)
          .set({ reminderSentAt: now, updatedAt: now })
          .where(and(eq(storageContracts.id, contract.id), isNull(storageContracts.reminderSentAt)))
          .returning({ id: storageContracts.id });
        if (affected(stamped) === 0) return "handled" as const;
        await queueEmail(
          {
            kind: "storage_reminder",
            to: contract.email,
            subject: message.subject,
            text: message.text,
            relatedRef: contract.reference,
            dedupeKey: `storage_reminder:${contract.id}:${season}`,
          },
          { tx },
        );
        return "sent" as const;
      });
      if (outcome === "sent") report.sent += 1;
      else if (outcome === "opted_out") report.optedOut += 1;
      else report.alreadyHandled += 1;
    } catch (error) {
      report.failed += 1;
      log.error("storage_reminder.failed", error, { contractId: contract.id });
    }
  }
  return report;
}

export async function storageRemindersJob(context: JobContext): Promise<JobResult> {
  const report = await sendStorageReminders({ deadline: context.deadline });
  return {
    status: report.failed > 0 ? "failed" : "ok",
    detail:
      `due ${report.due}, sent ${report.sent}, already handled ${report.alreadyHandled}, opted out ${report.optedOut}, ` +
      `failed ${report.failed}` +
      (report.stoppedEarly ? ", stopped early" : ""),
    data: { ...report },
  };
}
