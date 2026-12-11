"use server";

/**
 * Where the work on an order stands, and the shop's own note on it.
 *
 * Every export here is a live endpoint, so each one resolves the actor
 * itself (owner or staff; a customer or nobody is redirected before anything
 * is read) and re-checks the move against the transition map on the server.
 * Money moves — marking paid, refunding, cancelling — are not made here at
 * all: each needs a payment row, an amount or a release of stock and
 * bookings, and lives in ./money-actions.
 */

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";

import { affected, db, ORDER_STATUSES, orders, type OrderStatus } from "@/db";
import { log } from "@/lib/platform/log";

import { adminActor } from "./access";
import { recordAudit } from "./audit";
import { kaissaOwnsOrder, lockOrder } from "./order-effects";
import { AdminReadError, kaissaOrderFor } from "./queries";
import { ORDER_STATUS_LABELS, ORDER_TRANSITIONS, ORDER_WORK_MOVES, orderTransitionNeedsOwner } from "./status";
import { nowMs } from "./time";
import type { ActionState } from "./types";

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

const MONEY_MOVE_HINT: Partial<Record<OrderStatus, string>> = {
  paid: "Use “Mark paid at the counter”: it records the payment, which a status label cannot.",
  refunded: "Use “Refund”: it records how much went back and why.",
  cancelled: "Use “Cancel order”: it releases the booking and the stock as well.",
};

/**
 * Move an order's work along: booked in, on the ramp, done.
 *
 * Inside one transaction that holds the order row:
 *   1. Kaissa is asked whether it holds the order, through the same `tx`.
 *      If the question cannot be answered (a database blip), the move is
 *      REFUSED (P-056): "not known to be Kaissa's" is not "known not to be".
 *      If Kaissa holds it, Kaissa owns its status (spec section 1); a
 *      pay-in-store reservation that was held and never sent is ours.
 *   2. The move must be on the transition map from the status just read.
 *   3. A move that is the owner's (orderTransitionNeedsOwner) is refused for
 *      staff, whatever the page offered.
 *   4. The write is conditional on that status, and audited before commit.
 */
export async function advanceOrderStatus(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await adminActor();

  const orderId = readId(formData, "orderId");
  if (orderId == null) return failure("No order was named.");
  const rawNext = formData.get("status");
  const next = (ORDER_STATUSES as readonly string[]).includes(String(rawNext)) ? (String(rawNext) as OrderStatus) : null;
  if (next == null) return failure("That is not a status an order can have.");

  const now = nowMs();
  try {
    const outcome = await db.transaction(async (tx) => {
      const order = await lockOrder(tx, orderId);
      if (!order) return { kind: "missing" as const };

      // Throws AdminReadError when it cannot tell; that refuses the move below.
      // A pay-in-store reservation Kaissa was never sent is the website's own.
      const kaissa = await kaissaOrderFor(orderId, tx);
      if (kaissaOwnsOrder(kaissa, order.paymentMethod)) {
        return { kind: "kaissa" as const, reference: order.reference, orderNumber: kaissa?.orderNumber ?? null };
      }

      const current = order.status as OrderStatus;
      if (!(ORDER_TRANSITIONS[current] ?? []).includes(next)) {
        return { kind: "illegal" as const, current };
      }
      if (!actor.isOwner && orderTransitionNeedsOwner(next, order.paymentStatus)) {
        return { kind: "owner" as const, reference: order.reference };
      }
      if (!ORDER_WORK_MOVES.includes(next)) return { kind: "money" as const };

      const moved = await tx
        .update(orders)
        .set({ status: next, updatedAt: now, ...(next === "fulfilled" ? { fulfilledAt: now } : {}) })
        .where(and(eq(orders.id, orderId), eq(orders.status, current)))
        .returning({ id: orders.id });
      if (affected(moved) === 0) return { kind: "raced" as const };

      await recordAudit(
        tx,
        actor,
        {
          action: "update",
          entity: "order",
          entityId: orderId,
          summary: `Marked ${order.reference} ${ORDER_STATUS_LABELS[next].toLowerCase()}`,
          before: { status: current },
          after: { status: next },
        },
        now,
      );
      return { kind: "ok" as const, reference: order.reference, paymentStatus: order.paymentStatus };
    });

    switch (outcome.kind) {
      case "missing":
        return failure("That order no longer exists.");
      case "kaissa":
        return failure(
          `${outcome.reference} is a Kaissa order${outcome.orderNumber == null ? "" : ` (${outcome.orderNumber})`}. Its status is changed in Kaissa, not here.`,
        );
      case "illegal":
        return failure(
          `An order that is ${ORDER_STATUS_LABELS[outcome.current]?.toLowerCase() ?? outcome.current} cannot move to ${ORDER_STATUS_LABELS[next].toLowerCase()}.`,
        );
      case "owner":
        return failure(`That move on ${outcome.reference} is the owner's: it records money taken or given back.`);
      case "money":
        return failure(MONEY_MOVE_HINT[next] ?? "That move has its own form on the order page.");
      case "raced":
        return failure("The order changed while you were looking at it. Reload and try again.");
      case "ok": {
        revalidatePath("/admin");
        revalidatePath("/admin/orders");
        revalidatePath(`/admin/orders/${orderId}`);
        const owed = next === "fulfilled" && (outcome.paymentStatus === "unpaid" || outcome.paymentStatus === "voided");
        return success(
          `${outcome.reference} is now ${ORDER_STATUS_LABELS[next].toLowerCase()}.${owed ? " It has not been paid for yet." : ""}`,
        );
      }
    }
  } catch (error) {
    if (error instanceof AdminReadError) {
      return failure("Could not confirm this order is not held by Kaissa, so nothing was changed. Try again in a moment.");
    }
    log.error("admin.order_status_failed", error, { orderId });
    return failure("The change could not be saved. Nothing was written; try again.");
  }
}

/**
 * The shop's internal note on an order (P-021). Writes `orders.staff_note`
 * and never `orders.notes`, which is what the customer typed at checkout and
 * is shown back to them on their order page. Staff may write it; it is
 * audited, because "who wrote that" is the first question when a note is wrong.
 */
export async function updateOrderNotes(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await adminActor();

  const orderId = readId(formData, "orderId");
  if (orderId == null) return failure("No order was named.");
  const raw = formData.get("notes");
  if (typeof raw !== "string") return failure("No note was sent.");
  const note = raw.trim().slice(0, 1000);
  const next = note === "" ? null : note;

  const now = nowMs();
  try {
    const outcome = await db.transaction(async (tx) => {
      const [order] = await tx
        .select({ id: orders.id, reference: orders.reference, staffNote: orders.staffNote })
        .from(orders)
        .where(eq(orders.id, orderId))
        .limit(1)
        .for("update");
      if (!order) return { kind: "missing" as const };
      if ((order.staffNote ?? null) === next) return { kind: "same" as const };

      await tx.update(orders).set({ staffNote: next, updatedAt: now }).where(eq(orders.id, orderId));
      await recordAudit(
        tx,
        actor,
        {
          action: "update",
          entity: "order",
          entityId: orderId,
          summary: `Updated the internal note on ${order.reference}`,
          before: { staffNote: order.staffNote },
          after: { staffNote: next },
        },
        now,
      );
      return { kind: "ok" as const };
    });

    if (outcome.kind === "missing") return failure("That order no longer exists.");
    if (outcome.kind === "same") return success("Nothing changed.");
    revalidatePath(`/admin/orders/${orderId}`);
    return success("Note saved.");
  } catch (error) {
    log.error("admin.order_note_failed", error, { orderId });
    return failure("The note could not be saved. Try again.");
  }
}
