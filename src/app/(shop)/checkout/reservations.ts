import "server-only";

import { and, asc, eq, ne } from "drizzle-orm";

import {
  appointments,
  kaissaOrders,
  orders,
  storageContracts,
  type Tx,
} from "@/db";
import {
  cancelOrderSideEffects,
  lockOrderProducts,
  restockableLines,
  restockOrderLines,
} from "@/lib/admin/order-effects";

/**
 * Cancelling an unpaid reservation the website owns: by the customer from
 * their account, or by the no-show expiry job. One rule set and one
 * transaction shape for both, so the two can never disagree about what a
 * cancellation gives back.
 *
 * ── WHAT "THE WEBSITE OWNS IT" MEANS ────────────────────────────────────────
 * Nothing has been paid (payment_status `unpaid`), the work status is still
 * `pending` or `scheduled`, and Kaissa does not have the order: there is no
 * Kaissa record, or there is one that is still `pending` with no payment —
 * a pay-in-store reservation the shop writes up at the till, never sent.
 *
 * ── LOCK ORDER ──────────────────────────────────────────────────────────────
 * The order row, then its products (lockOrderProducts), then its bookings and
 * racks, then — inside cancelOrderSideEffects — its promotions: the order
 * checkout takes them in (products, bay, coupon), so a cancel and a checkout
 * racing for the same SKU and the same slot queue instead of deadlocking.
 * ────────────────────────────────────────────────────────────────────────────
 */

/** The work statuses a reservation can still be cancelled from. */
export const RESERVATION_OPEN_STATUSES = ["pending", "scheduled"] as const;

export type BookingState = { status: string; startsAt: number };
export type RackState = { status: string };

/**
 * Nothing has started (C): every live booking is still booked or confirmed
 * and in the future, and no set has gone onto a rack. A car checked in, a
 * fitting completed, a set dropped off — any of those makes cancelling a
 * person's decision, because tires may be on the car or on the shelf.
 */
export function workNotStarted(
  bookings: readonly BookingState[],
  racks: readonly RackState[],
  now: number = Date.now(),
): boolean {
  const live = bookings.filter((booking) => booking.status !== "cancelled");
  if (live.some((booking) => booking.status !== "booked" && booking.status !== "confirmed")) return false;
  if (live.some((booking) => booking.startsAt <= now)) return false;
  return racks.filter((rack) => rack.status !== "cancelled").every((rack) => rack.status === "awaiting_dropoff");
}

/** How long after a missed appointment an unpaid reservation is released. */
export const NO_SHOW_GRACE_MS = 24 * 60 * 60 * 1000;
/** How long a reservation with no appointment (collected at the counter) is held. */
export const PICKUP_HOLD_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The customer never came (J): every live booking is more than a day past
 * and was never checked in, or — with no booking at all — the order has
 * waited a week at the counter. No set ever reached a rack.
 */
export function reservationLapsed(
  placedAt: number,
  bookings: readonly BookingState[],
  racks: readonly RackState[],
  now: number = Date.now(),
): boolean {
  const live = bookings.filter((booking) => booking.status !== "cancelled");
  if (live.some((booking) => !["booked", "confirmed", "no_show"].includes(booking.status))) return false;
  if (racks.filter((rack) => rack.status !== "cancelled").some((rack) => rack.status !== "awaiting_dropoff")) {
    return false;
  }
  if (live.length === 0) return placedAt < now - PICKUP_HOLD_MS;
  return live.every((booking) => booking.startsAt < now - NO_SHOW_GRACE_MS);
}

export type ReservationCancellation =
  | {
      kind: "cancelled";
      reference: string;
      email: string;
      name: string;
      erased: boolean;
      /** A pay-in-store reservation the shop was told to write up at the till. */
      heldForTill: boolean;
      /** The first live booking, for the customer's note. */
      appointmentAt: number | null;
      restocked: number;
    }
  | { kind: "missing" }
  | { kind: "refused"; reason: "settled" | "paid" | "kaissa" | "started" };

/**
 * Cancels one reservation in `tx` if, and only if, the website owns it and
 * `mayCancel` agrees from the locked rows. Gives back, in checkout's lock
 * order, the tires its sale took (exactly what the ledger says left the
 * shelf), its bay and rack, and its coupon uses; a held Kaissa record is
 * moved to `abandoned` so nothing ever sends it.
 *
 * `ownerId` restricts it to that customer's own order: anyone else's id is
 * indistinguishable from an order that does not exist.
 */
export async function cancelReservation(
  tx: Tx,
  input: {
    orderId: number;
    ownerId?: number;
    /** Decides from the locked bookings and racks whether this cancel may proceed. */
    mayCancel: (order: { placedAt: number }, bookings: BookingState[], racks: RackState[]) => boolean;
    /** Kaissa record code and message when a held reservation is given up. */
    kaissaCode: string;
    kaissaMessage: string;
    /** The ledger note on the restock. */
    note: string;
    now: number;
  },
): Promise<ReservationCancellation> {
  const [order] = await tx
    .select({
      id: orders.id,
      reference: orders.reference,
      userId: orders.userId,
      email: orders.email,
      name: orders.name,
      status: orders.status,
      paymentStatus: orders.paymentStatus,
      placedAt: orders.placedAt,
      erasedAt: orders.personalDataErasedAt,
    })
    .from(orders)
    .where(eq(orders.id, input.orderId))
    .limit(1)
    .for("update");
  if (!order || (input.ownerId !== undefined && order.userId !== input.ownerId)) return { kind: "missing" };
  if (!(RESERVATION_OPEN_STATUSES as readonly string[]).includes(order.status)) return { kind: "refused", reason: "settled" };
  if (order.paymentStatus !== "unpaid") return { kind: "refused", reason: "paid" };

  const [kaissaRow] = await tx
    .select({ id: kaissaOrders.id, state: kaissaOrders.state, paymentId: kaissaOrders.paymentId })
    .from(kaissaOrders)
    .where(eq(kaissaOrders.orderId, order.id))
    .limit(1);
  if (kaissaRow && !(kaissaRow.state === "pending" && kaissaRow.paymentId == null)) {
    return { kind: "refused", reason: "kaissa" };
  }

  // Products first, then the bookings and racks, read under their locks.
  await lockOrderProducts(tx, order.id);
  const bookings = await tx
    .select({ status: appointments.status, startsAt: appointments.startsAt })
    .from(appointments)
    .where(and(eq(appointments.orderId, order.id), ne(appointments.status, "cancelled")))
    .orderBy(asc(appointments.startsAt), asc(appointments.id))
    .for("update");
  const racks = await tx
    .select({ status: storageContracts.status })
    .from(storageContracts)
    .where(and(eq(storageContracts.orderId, order.id), ne(storageContracts.status, "cancelled")))
    .orderBy(asc(storageContracts.id))
    .for("update");
  if (!input.mayCancel({ placedAt: order.placedAt }, bookings, racks)) return { kind: "refused", reason: "started" };

  const moved = await tx
    .update(orders)
    .set({ status: "cancelled", cancelledAt: input.now, updatedAt: input.now })
    .where(and(eq(orders.id, order.id), eq(orders.status, order.status), eq(orders.paymentStatus, "unpaid")))
    .returning({ id: orders.id });
  if (moved.length === 0) return { kind: "refused", reason: "settled" };

  const restockable = await restockableLines(tx, order.id);
  const restocked = await restockOrderLines(tx, {
    orderId: order.id,
    reference: order.reference,
    requests: restockable.map((line) => ({ lineId: line.lineId, qty: line.restockable })),
    userId: null,
    note: input.note,
    now: input.now,
  });
  await cancelOrderSideEffects(tx, order.id, input.now);

  if (kaissaRow) {
    await tx
      .update(kaissaOrders)
      .set({
        state: "abandoned",
        nextAttemptAt: null,
        lastErrorCode: input.kaissaCode,
        lastUserMessage: input.kaissaMessage,
        updatedAt: input.now,
      })
      .where(and(eq(kaissaOrders.id, kaissaRow.id), eq(kaissaOrders.state, "pending")));
  }

  return {
    kind: "cancelled",
    reference: order.reference,
    email: order.email,
    name: order.name,
    erased: order.erasedAt != null,
    heldForTill: kaissaRow != null,
    appointmentAt: bookings[0]?.startsAt ?? null,
    restocked: restocked.units,
  };
}
