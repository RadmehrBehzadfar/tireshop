import "server-only";

import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";

import {
  cancelReservation,
  NO_SHOW_GRACE_MS,
  PICKUP_HOLD_MS,
  reservationLapsed,
} from "@/app/(shop)/checkout/reservations";
import { SHOP } from "@/components/shop/shop-info";
import { appointments, db, orders } from "@/db";
import { queueEmail } from "@/lib/email/outbox";
import { shopSettings } from "@/lib/kaissa/config";
import { log } from "@/lib/platform/log";

import type { JobContext, JobResult } from "./run";

/**
 * Releasing reservations nobody came for (J).
 *
 * Pay in store means a reservation costs the customer nothing until they turn
 * up — so a customer who never turns up, or a script, leaves a bay booked and
 * a set of tires off the shelf indefinitely. Daily, every unpaid pay-in-store
 * reservation whose appointment is more than a day past and was never checked
 * in, or which has no appointment and has waited a week at the counter, is
 * cancelled exactly the way a customer cancels one (cancelReservation): in one
 * transaction, its unfitted tires go back on the shelf, its bay and rack are
 * freed and its coupon uses are reversed. The customer gets a short note, and
 * for a Kaissa reservation the shop is told not to write it up at the till.
 *
 * Anything a person has touched is left alone: a car checked in, a set on the
 * rack, money taken, a status moved on. The rule is re-checked under the row
 * locks, so a check-in landing while the job runs wins.
 */

const BATCH = 50;

const dateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Toronto",
  weekday: "long",
  month: "long",
  day: "numeric",
});

export type ReservationExpiryReport = {
  /** Reservations the query found past their hold. */
  due: number;
  expired: number;
  /** Found, but on re-checking under the locks not ours to release (checked in, paid, moved on). */
  leftAlone: number;
  failed: number;
  stoppedEarly: boolean;
};

/** The customer's note. Plain, short, and says nothing was charged. */
function expiryNote(input: { name: string; reference: string; appointmentAt: number | null }): { subject: string; text: string } {
  const first = input.name.replace(/\s+/g, " ").trim().split(" ")[0] || "there";
  return {
    subject: `Your reservation ${input.reference} has been released`,
    text: [
      `Hello ${first},`,
      "",
      input.appointmentAt != null
        ? `Your appointment was on ${dateFormatter.format(new Date(input.appointmentAt))} and we did not see you, so we have released reservation ${input.reference}: the bay and the tires have gone back for other customers.`
        : `Reservation ${input.reference} waited a week at the counter without being collected, so we have released it and the tires have gone back on the shelf.`,
      "",
      "Nothing was charged, and you owe nothing.",
      "",
      `If you still want them, order again on the website or call the shop on ${SHOP.phone} and quote ${input.reference}.`,
      "",
      SHOP.legalName,
      SHOP.phone,
    ].join("\n"),
  };
}

export async function expireReservations(
  options: { now?: number; deadline?: number } = {},
): Promise<ReservationExpiryReport> {
  const now = options.now ?? Date.now();
  const deadline = options.deadline ?? Number.POSITIVE_INFINITY;
  const report: ReservationExpiryReport = { due: 0, expired: 0, leftAlone: 0, failed: 0, stoppedEarly: false };

  const liveBooking = sql`select 1 from ${appointments} where ${appointments.orderId} = ${orders.id} and ${appointments.status} <> 'cancelled'`;
  const candidates = await db
    .select({ id: orders.id })
    .from(orders)
    .where(
      and(
        eq(orders.paymentStatus, "unpaid"),
        eq(orders.paymentMethod, "pay_in_store"),
        inArray(orders.status, ["pending", "scheduled"]),
        sql`(
          exists (${liveBooking} and ${appointments.startsAt} < ${now - NO_SHOW_GRACE_MS})
          or (not exists (${liveBooking}) and ${lt(orders.placedAt, now - PICKUP_HOLD_MS)})
        )`,
      ),
    )
    .orderBy(asc(orders.placedAt), asc(orders.id))
    .limit(BATCH);
  report.due = candidates.length;

  for (const { id } of candidates) {
    if (Date.now() >= deadline) {
      report.stoppedEarly = true;
      break;
    }
    let outcome;
    try {
      outcome = await db.transaction((tx) =>
        cancelReservation(tx, {
          orderId: id,
          mayCancel: (order, bookings, racks) => reservationLapsed(order.placedAt, bookings, racks, now),
          kaissaCode: "RESERVATION_EXPIRED",
          kaissaMessage: "The customer never came in, so the website released this reservation.",
          note: "Reservation expired: the customer never came in",
          now,
        }),
      );
    } catch (error) {
      report.failed += 1;
      log.error("jobs.reservation_expiry_failed", error, { orderId: id });
      continue;
    }
    if (outcome.kind !== "cancelled") {
      report.leftAlone += 1;
      continue;
    }
    report.expired += 1;

    try {
      if (!outcome.erased && outcome.email.includes("@")) {
        const note = expiryNote({ name: outcome.name, reference: outcome.reference, appointmentAt: outcome.appointmentAt });
        await queueEmail({
          kind: "customer_order_not_placed",
          to: outcome.email,
          subject: note.subject,
          text: note.text,
          orderId: id,
          relatedRef: outcome.reference,
          dedupeKey: `reservation-expired:${id}`,
        });
      }
      if (outcome.heldForTill) {
        await queueEmail({
          kind: "order_cancelled",
          to: shopSettings().notifyEmail,
          subject: `Pay-in-store reservation ${outcome.reference} expired — do not write it up`,
          text: [
            `The customer never came in for pay-in-store reservation ${outcome.reference}, so the website released it.`,
            "It was never sent to Kaissa: do NOT write it up at the till. Its bay booking was freed.",
            "Nothing had been paid.",
          ].join("\n"),
          orderId: id,
          relatedRef: outcome.reference,
          dedupeKey: `reservation-expired:shop:${id}`,
        });
      }
    } catch (error) {
      // The reservation is released either way; a missing note is logged.
      log.error("jobs.reservation_expiry_note_failed", error, { orderId: id });
    }
  }
  return report;
}

export async function reservationExpiryJob(context: JobContext): Promise<JobResult> {
  const report = await expireReservations({ deadline: context.deadline });
  return {
    status: report.failed > 0 ? "failed" : "ok",
    detail:
      `due ${report.due}, expired ${report.expired}, left alone ${report.leftAlone}, failed ${report.failed}` +
      (report.stoppedEarly ? ", stopped early" : ""),
    data: { ...report },
  };
}
