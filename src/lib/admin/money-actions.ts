"use server";

/**
 * The order's money: take it at the counter, give it back, or call the sale
 * off. OWNER ONLY for anything that records money moving (owner decision:
 * refund, mark-paid and cancel-after-paid authority is the owner's), checked
 * here on the server — the order page leaves the forms off a staff session,
 * but every export of this file is a public endpoint and a hidden button
 * enforces nothing.
 *
 * Each action is one transaction that locks the order row first, then lets
 * the payments module lock the payment rows (always that order, so two clicks
 * queue instead of deadlocking), and writes its audit line before it commits.
 * Nothing here ever says an order is paid without a payment row behind it, or
 * refunded without a refunds row: those rows are written by
 * `recordCounterPayment` and `refundPayment`, in the same transaction as the
 * status and the audit line.
 *
 * Orders Kaissa holds are refused for anything but returning money the
 * website itself took: Kaissa owns their status and their stock (spec
 * section 1), and money taken at Kaissa's till is refunded at Kaissa's till.
 * A pay-in-store reservation that was held and never sent to Kaissa is the
 * website's own (kaissaOwnsOrder) and is handled like any other order.
 */

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";

import { affected, db, orders, payments, type OrderStatus, type Tx } from "@/db";
import { PaymentError, recordCounterPayment, refundPayment, voidPaymentById } from "@/lib/payments";
import { log } from "@/lib/platform/log";

import { adminActor, ownerActor } from "./access";
import { recordAudit } from "./audit";
import {
  cancelOrderSideEffects,
  kaissaOwnsOrder,
  lockOrder,
  OrderRefusal,
  parseDollarsStrict,
  readRestockRequests,
  restockOrderLines,
  type CancelEffects,
} from "./order-effects";
import { AdminReadError, kaissaOrderFor } from "./queries";
import {
  counterCollection,
  formatStoredCents,
  ORDER_STATUS_LABELS,
  ORDER_TRANSITIONS,
  orderTransitionNeedsOwner,
  paymentTaken,
} from "./status";
import { nowMs } from "./time";
import type { ActionState } from "./types";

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
  return typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

const KAISSA_UNKNOWN =
  "Could not confirm this order is not held by Kaissa, so nothing was changed. Reload and try again in a moment.";

/** Every PaymentError, said for the counter rather than for a developer. */
function paymentMessage(error: PaymentError, reference: string): string {
  switch (error.code) {
    case "AMOUNT_MISMATCH":
      return `The total on ${reference} has changed since this page loaded. Reload it and check the amount before taking the money.`;
    case "ORDER_NOT_PAYABLE":
      return error.message;
    case "REFUND_EXCEEDS_PAYMENT":
      return `That is more than is left to refund on ${reference}. Reload to see what has already gone back.`;
    case "REFUNDED":
      return `${reference} has already been refunded in full.`;
    case "NOT_REFUNDABLE":
      return error.message;
    case "INVALID_INPUT":
      return "The amount or the reason was not usable. Check both and try again.";
    case "PROVIDER_MISMATCH":
    case "PROVIDER_UNAVAILABLE":
      return "The payment on this order was taken by a provider this site cannot refund through. Refund it there and note it on the order.";
    default:
      return `The payment system refused that (${error.code}). Nothing was recorded.`;
  }
}

function revalidateOrder(orderId: number): void {
  revalidatePath("/admin");
  revalidatePath("/admin/orders");
  revalidatePath(`/admin/orders/${orderId}`);
  revalidatePath("/admin/reports");
}

/** The one settled payment a refund comes out of, locked. Null when there is none. */
async function refundablePayment(tx: Tx, orderId: number): Promise<number | null> {
  const found = await tx
    .select({ id: payments.id, state: payments.state })
    .from(payments)
    .where(and(eq(payments.orderId, orderId), inArray(payments.state, ["captured", "refunded"])))
    .orderBy(asc(payments.id));
  const captured = found.filter((row) => row.state === "captured");
  if (captured.length === 0) return null;
  // More than one settled payment is refused by refundPayment itself, by name.
  return captured[0].id;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function describeEffects(effects: CancelEffects): string[] {
  const parts: string[] = [];
  if (effects.appointments.length > 0) parts.push(`${plural(effects.appointments.length, "booking", "bookings")} freed`);
  if (effects.bays.length > 0) parts.push(`rack ${effects.bays.join(", ")} released`);
  if (effects.redemptions > 0) parts.push(`${plural(effects.redemptions, "promotion use", "promotion uses")} handed back`);
  return parts;
}

/* ════════════════════════════════════════════════════════════════════════════
   MARK PAID AT THE COUNTER
   ══════════════════════════════════════════════════════════════════════════*/

/**
 * The customer paid at the till: record the payment and mark the order paid.
 *
 * `amountCents` is the total the owner was shown when they pressed the
 * button. `recordCounterPayment` refuses it unless it is still the order's
 * total, so an order whose total moved since the page loaded is never
 * recorded at a figure nobody confirmed. Two presses (two tabs, a double
 * submit) queue on the order lock and the second is refused: one payment.
 *
 * A reservation still `pending` moves to `paid`; one already booked in or
 * fitted keeps its work status — only the money column changes.
 */
export async function markOrderPaid(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await ownerActor();

  const orderId = readId(formData, "orderId");
  if (orderId == null) return failure("No order was named.");
  const rawAmount = formData.get("amountCents");
  const amountCents = typeof rawAmount === "string" && /^\d{1,10}$/.test(rawAmount) ? Number(rawAmount) : null;
  if (amountCents == null || !Number.isSafeInteger(amountCents)) {
    return failure("The amount taken was missing. Reload the order and try again.");
  }
  if (formData.get("confirm") !== "1") {
    return failure(`Tick the box to confirm ${formatStoredCents(amountCents)} was taken at the counter.`);
  }

  const now = nowMs();
  let reference = `order ${orderId}`;
  try {
    const outcome = await db.transaction(async (tx) => {
      const order = await lockOrder(tx, orderId);
      if (!order) return { kind: "missing" as const };
      reference = order.reference;

      if (kaissaOwnsOrder(await kaissaOrderFor(orderId, tx), order.paymentMethod)) return { kind: "kaissa" as const };

      const payment = await recordCounterPayment(tx, { orderId, amountCents, now });

      // The recycling fee the till takes on top when the web order did not
      // charge it: not part of the payment row (the order total), but said in
      // the audit line so the counter sale is on record beside it.
      const [fee] = await tx
        .select({
          ecoFeeCents: orders.ecoFeeCents,
          tireQty: sql<number>`coalesce((select sum(l.qty) from order_lines l where l.order_id = ${orders.id} and l.kind = 'tire'), 0)::int`,
        })
        .from(orders)
        .where(eq(orders.id, orderId))
        .limit(1);
      const collected = counterCollection(amountCents, fee?.ecoFeeCents ?? 0, Number(fee?.tireQty ?? 0));

      let status = order.status;
      if (order.status === "pending") {
        const moved = await tx
          .update(orders)
          .set({ status: "paid", updatedAt: now })
          .where(and(eq(orders.id, orderId), eq(orders.status, "pending")))
          .returning({ id: orders.id });
        if (affected(moved) === 1) status = "paid";
      }

      await recordAudit(
        tx,
        actor,
        {
          action: "payment",
          entity: "order",
          entityId: orderId,
          summary:
            collected.feeCents > 0
              ? `Took ${formatStoredCents(collected.collectCents)} at the counter for ${order.reference}: the ${formatStoredCents(amountCents)} order total plus the ${formatStoredCents(collected.feeCents)} recycling fee and ${formatStoredCents(collected.feeTaxCents)} HST on it`
              : `Took ${formatStoredCents(amountCents)} at the counter for ${order.reference}`,
          before: { paymentStatus: order.paymentStatus, status: order.status },
          after: {
            paymentStatus: "paid",
            status,
            paymentId: payment.paymentId,
            paymentReference: payment.reference,
            ecoFeeCollectedCents: collected.feeCents,
            ecoFeeTaxCollectedCents: collected.feeTaxCents,
            collectedAtCounterCents: collected.collectCents,
          },
        },
        now,
      );
      return { kind: "ok" as const, reference: order.reference, collected };
    });

    if (outcome.kind === "missing") return failure("That order no longer exists.");
    if (outcome.kind === "kaissa") {
      return failure(`${reference} is a Kaissa order. Take the payment at the Kaissa till; it is recorded there.`);
    }
    revalidateOrder(orderId);
    return success(
      outcome.collected.feeCents > 0
        ? `${outcome.reference} is paid: ${formatStoredCents(outcome.collected.collectCents)} taken at the counter, recycling fee included.`
        : `${outcome.reference} is paid: ${formatStoredCents(amountCents)} taken at the counter.`,
    );
  } catch (error) {
    if (error instanceof PaymentError) return failure(paymentMessage(error, reference));
    if (error instanceof AdminReadError) return failure(KAISSA_UNKNOWN);
    log.error("admin.mark_paid_failed", error, { orderId });
    return failure("The payment could not be recorded. Nothing was written; try again.");
  }
}

/* ════════════════════════════════════════════════════════════════════════════
   REFUND
   ══════════════════════════════════════════════════════════════════════════*/

/**
 * Give money back, in full or in part, with a reason — and, separately, say
 * which tires physically came back to the shelf.
 *
 * "Refund money" and "return goods" are different facts (P-038): a fitted set
 * that is refunded as a goodwill gesture does not go back on sale. So the
 * restock is per line and opt-in, capped at what the ledger shows left the
 * shelf for this order, and refused outright where nothing did. The refund,
 * the restock, the status and the audit line are one transaction: a refused
 * restock means no refund was recorded either.
 *
 * Two refunds that each fit alone cannot both land: `refundPayment` reads
 * what has already gone back under the order's row lock.
 *
 * A full refund closes the order (`refunded`) and releases what it was
 * holding — bookings, an empty rack position, the coupon use. A partial one
 * leaves the work status alone.
 */
export async function refundOrder(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await ownerActor();

  const orderId = readId(formData, "orderId");
  if (orderId == null) return failure("No order was named.");
  const amountCents = parseDollarsStrict(formData.get("amount"));
  if (amountCents == null || amountCents <= 0) {
    return failure("Enter the amount to refund in dollars and cents, more than zero.");
  }
  const reason = readText(formData, "reason", 500);
  if (reason === "") return failure("Say why the money is going back. It is printed on the refund record.");
  const restock = readRestockRequests(formData);

  const now = nowMs();
  let reference = `order ${orderId}`;
  try {
    const outcome = await db.transaction(async (tx) => {
      const order = await lockOrder(tx, orderId);
      if (!order) return { kind: "missing" as const };
      reference = order.reference;

      const kaissa = kaissaOwnsOrder(await kaissaOrderFor(orderId, tx), order.paymentMethod);
      if (kaissa && restock.some((request) => request.qty !== 0)) {
        throw new OrderRefusal(
          `${order.reference} is a Kaissa order, so its stock lives in Kaissa. Refund the money here and record the return in Kaissa.`,
        );
      }

      const paymentId = await refundablePayment(tx, orderId);
      if (paymentId == null) {
        throw new OrderRefusal(
          paymentTaken(order.paymentStatus)
            ? `${order.reference} says it was paid, but no payment is recorded behind it, so there is nothing here to refund from. Refund it by hand and add a counter note.`
            : `No money has been taken on ${order.reference}, so there is nothing to refund.`,
        );
      }

      const refund = await refundPayment(tx, {
        paymentId,
        amountCents,
        reason,
        recordedBy: actor.user.id,
        restocked: restock.some((request) => request.qty > 0),
        now,
      });

      const restocked = kaissa
        ? { units: 0, movements: [] }
        : await restockOrderLines(tx, {
            orderId,
            reference: order.reference,
            requests: restock,
            userId: actor.user.id,
            note: `Refund: ${reason}`,
            now,
          });

      let status = order.status;
      let effects: CancelEffects | null = null;
      if (refund.fullyRefunded && !kaissa && order.status !== "cancelled" && order.status !== "refunded") {
        const moved = await tx
          .update(orders)
          .set({ status: "refunded", cancelledAt: now, updatedAt: now })
          .where(and(eq(orders.id, orderId), eq(orders.status, order.status)))
          .returning({ id: orders.id });
        if (affected(moved) === 1) status = "refunded";
        effects = await cancelOrderSideEffects(tx, orderId, now);
      }

      await recordAudit(
        tx,
        actor,
        {
          action: "refund",
          entity: "order",
          entityId: orderId,
          summary: `Refunded ${formatStoredCents(amountCents)} on ${order.reference} — ${reason}${
            restocked.units > 0 ? ` (${plural(restocked.units, "tire", "tires")} back on the shelf)` : ""
          }`,
          before: { status: order.status, paymentStatus: order.paymentStatus, refundedCents: order.refundedCents },
          after: {
            status,
            paymentStatus: refund.paymentStatus,
            refundedCents: refund.refundedCents,
            refundId: refund.refundId,
            restocked: restocked.movements,
            ...(effects ? { released: effects } : {}),
          },
        },
        now,
      );

      return { kind: "ok" as const, refund, restocked, effects, reference: order.reference, totalCents: order.totalCents };
    });

    if (outcome.kind === "missing") return failure("That order no longer exists.");
    revalidateOrder(orderId);
    const parts = [`${formatStoredCents(amountCents)} refunded on ${outcome.reference}`];
    if (outcome.restocked.units > 0) parts.push(`${plural(outcome.restocked.units, "tire", "tires")} back on the shelf`);
    if (outcome.effects) parts.push(...describeEffects(outcome.effects));
    const left = outcome.totalCents - outcome.refund.refundedCents;
    if (!outcome.refund.fullyRefunded) parts.push(`${formatStoredCents(left)} still kept`);
    return success(`${parts.join(" · ")}.`);
  } catch (error) {
    if (error instanceof OrderRefusal) return failure(error.message);
    if (error instanceof PaymentError) return failure(paymentMessage(error, reference));
    if (error instanceof AdminReadError) return failure(KAISSA_UNKNOWN);
    log.error("admin.refund_failed", error, { orderId });
    return failure("The refund could not be recorded. Nothing was written; try again.");
  }
}

/* ════════════════════════════════════════════════════════════════════════════
   CANCEL
   ══════════════════════════════════════════════════════════════════════════*/

/**
 * Call the sale off.
 *
 * Staff may cancel an order nothing has been taken on. Once money has been
 * taken (or a card hold placed), cancelling is a refund decision and the
 * owner's (orderTransitionNeedsOwner, read under the order lock — not from
 * the page). In one transaction:
 *   - the order moves to `cancelled`, conditional on the status it was read in;
 *   - any refund the owner entered is recorded through `refundPayment`;
 *   - bookings, an empty rack position and coupon uses are released (P-037);
 *   - tires the person confirms never left the shop go back on the shelf,
 *     capped by the ledger (P-034, P-038);
 *   - the audit line is written.
 * A live card hold is released after the commit (the provider is called
 * outside the transaction); if that fails, the hold lapses on its own and
 * the message says so.
 */
export async function cancelOrder(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await adminActor();

  const orderId = readId(formData, "orderId");
  if (orderId == null) return failure("No order was named.");
  const reason = readText(formData, "reason", 500);
  if (reason === "") return failure("Say why the order is being cancelled. It goes on the order's history.");
  const rawRefund = formData.get("refund");
  const wantsRefund = typeof rawRefund === "string" && rawRefund.trim() !== "";
  const refundCents = wantsRefund ? parseDollarsStrict(rawRefund) : 0;
  if (refundCents == null) return failure("Enter the refund in dollars and cents, or leave it blank to refund nothing.");
  if (refundCents > 0 && !actor.isOwner) return failure("Only the owner can refund money.");
  if (formData.get("confirm") !== "1") return failure("Tick the box to confirm the cancellation.");
  const restock = readRestockRequests(formData);

  const now = nowMs();
  let reference = `order ${orderId}`;
  try {
    const outcome = await db.transaction(async (tx) => {
      const order = await lockOrder(tx, orderId);
      if (!order) return { kind: "missing" as const };
      reference = order.reference;

      if (kaissaOwnsOrder(await kaissaOrderFor(orderId, tx), order.paymentMethod)) return { kind: "kaissa" as const };

      const current = order.status as OrderStatus;
      if (!(ORDER_TRANSITIONS[current] ?? []).includes("cancelled")) {
        return { kind: "illegal" as const, current };
      }
      if (!actor.isOwner && orderTransitionNeedsOwner("cancelled", order.paymentStatus)) {
        return { kind: "owner" as const };
      }

      let refund: Awaited<ReturnType<typeof refundPayment>> | null = null;
      if (refundCents > 0) {
        const paymentId = await refundablePayment(tx, orderId);
        if (paymentId == null) {
          throw new OrderRefusal(`No payment is recorded on ${order.reference}, so there is nothing to refund. Leave the refund blank.`);
        }
        refund = await refundPayment(tx, {
          paymentId,
          amountCents: refundCents,
          reason: `Cancelled: ${reason}`,
          recordedBy: actor.user.id,
          restocked: restock.some((request) => request.qty > 0),
          now,
        });
      }

      /* Restock first: products, then bookings, then promotions — checkout's
         lock order. And before the status moves, so the fitted-tires check
         (restockOrderLines) sees the order as it stood: an order on the ramp
         must not read as merely "cancelled". */
      const restocked = await restockOrderLines(tx, {
        orderId,
        reference: order.reference,
        requests: restock,
        userId: actor.user.id,
        note: `Cancelled: ${reason}`,
        now,
      });

      const moved = await tx
        .update(orders)
        .set({ status: "cancelled", cancelledAt: now, updatedAt: now })
        .where(and(eq(orders.id, orderId), eq(orders.status, current)))
        .returning({ id: orders.id });
      if (affected(moved) === 0) throw new OrderRefusal(`${order.reference} changed while it was being cancelled. Reload it.`);

      const effects = await cancelOrderSideEffects(tx, orderId, now);

      // Card holds still live are released once this commits.
      const holds = await tx
        .select({ id: payments.id })
        .from(payments)
        .where(and(eq(payments.orderId, orderId), eq(payments.state, "authorised")));

      const refundedCents = refund?.refundedCents ?? order.refundedCents;
      await recordAudit(
        tx,
        actor,
        {
          action: "cancel",
          entity: "order",
          entityId: orderId,
          summary: `Cancelled ${order.reference} — ${reason}${
            refund ? ` · refunded ${formatStoredCents(refundCents)}` : ""
          }${restocked.units > 0 ? ` · ${plural(restocked.units, "tire", "tires")} back on the shelf` : ""}`,
          before: { status: current, paymentStatus: order.paymentStatus, refundedCents: order.refundedCents },
          after: {
            status: "cancelled",
            paymentStatus: refund?.paymentStatus ?? order.paymentStatus,
            refundedCents,
            released: effects,
            restocked: restocked.movements,
            ...(refund ? { refundId: refund.refundId } : {}),
          },
        },
        now,
      );

      const stillTaken = paymentTaken(refund?.paymentStatus ?? order.paymentStatus)
        ? order.totalCents - refundedCents
        : 0;
      return {
        kind: "ok" as const,
        reference: order.reference,
        effects,
        restocked,
        refund,
        holds: holds.map((row) => row.id),
        stillTaken,
      };
    });

    if (outcome.kind === "missing") return failure("That order no longer exists.");
    if (outcome.kind === "kaissa") {
      return failure(`${reference} is a Kaissa order. Cancel it in Kaissa; the website reads the status back.`);
    }
    if (outcome.kind === "illegal") {
      return failure(`An order that is ${ORDER_STATUS_LABELS[outcome.current]?.toLowerCase() ?? outcome.current} cannot be cancelled.`);
    }
    if (outcome.kind === "owner") {
      return failure(`Money has been taken on ${reference}, so cancelling it is the owner's call.`);
    }

    const unreleased: number[] = [];
    for (const paymentId of outcome.holds) {
      try {
        await voidPaymentById(paymentId, `Order cancelled: ${reason}`);
      } catch (error) {
        unreleased.push(paymentId);
        log.error("admin.cancel_void_failed", error, { orderId, paymentId });
      }
    }
    /* The provider is called after the commit, so its outcome gets its own
       audit line (P-090): who released the hold, or that it could not be. No
       transaction to join; a failure to write it is logged, never thrown,
       because the cancellation itself has already happened. */
    if (outcome.holds.length > 0) {
      try {
        await recordAudit(
          db,
          actor,
          {
            action: "void",
            entity: "order",
            entityId: orderId,
            summary:
              unreleased.length === 0
                ? `Released the card hold on ${outcome.reference} after cancelling it`
                : `Could not release the card hold on ${outcome.reference}; it lapses on its own`,
            after: { released: outcome.holds.filter((id) => !unreleased.includes(id)), unreleased },
          },
          nowMs(),
        );
      } catch (error) {
        log.error("admin.cancel_void_audit_failed", error, { orderId });
      }
    }

    revalidateOrder(orderId);
    revalidatePath("/admin/appointments");
    revalidatePath("/admin/storage");
    const parts = [`${outcome.reference} is cancelled`];
    if (outcome.refund) parts.push(`${formatStoredCents(outcome.refund.refundedCents)} refunded in all`);
    if (outcome.restocked.units > 0) parts.push(`${plural(outcome.restocked.units, "tire", "tires")} back on the shelf`);
    parts.push(...describeEffects(outcome.effects));
    if (outcome.holds.length > unreleased.length) parts.push("card hold released");
    let message = `${parts.join(" · ")}.`;
    if (unreleased.length > 0) message += " The card hold could not be released just now; it lapses on its own.";
    if (outcome.stillTaken > 0) {
      message += ` ${formatStoredCents(outcome.stillTaken)} taken on it has not been refunded — refund it below if it is owed.`;
    }
    return success(message);
  } catch (error) {
    if (error instanceof OrderRefusal) return failure(error.message);
    if (error instanceof PaymentError) return failure(paymentMessage(error, reference));
    if (error instanceof AdminReadError) return failure(KAISSA_UNKNOWN);
    log.error("admin.cancel_failed", error, { orderId });
    return failure("The cancellation could not be saved. Nothing was written; try again.");
  }
}

/* ════════════════════════════════════════════════════════════════════════════
   RETURN GOODS TO STOCK — on a closed order
   ══════════════════════════════════════════════════════════════════════════*/

/**
 * Put tires from a refunded or cancelled order back on the shelf after the
 * fact. A full refund or a cancel closes the order and nothing can move out
 * of `refunded` or `cancelled`, so a restock forgotten at the time would
 * otherwise strand the stock for good.
 *
 * Owner only, audited, and held to exactly the same rules as a restock at
 * refund or cancel time (restockOrderLines): only what the ledger shows left
 * the shelf for this order and has not come back, never tires that may have
 * been fitted, never a Kaissa order's stock. Takes no money and changes no
 * status: this is goods, not a refund.
 */
export async function returnOrderGoods(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await ownerActor();

  const orderId = readId(formData, "orderId");
  if (orderId == null) return failure("No order was named.");
  const reason = readText(formData, "reason", 500);
  if (reason === "") return failure("Say what came back and why. It goes on the order's history.");
  const restock = readRestockRequests(formData);
  if (!restock.some((request) => request.qty !== 0)) return failure("Enter how many tires came back.");

  const now = nowMs();
  try {
    const outcome = await db.transaction(async (tx) => {
      const order = await lockOrder(tx, orderId);
      if (!order) return { kind: "missing" as const };
      if (order.status !== "refunded" && order.status !== "cancelled") {
        throw new OrderRefusal(
          `${order.reference} is still open. Restock it with its refund or its cancellation instead.`,
        );
      }
      if (kaissaOwnsOrder(await kaissaOrderFor(orderId, tx), order.paymentMethod)) {
        throw new OrderRefusal(`${order.reference} is a Kaissa order, so its stock lives in Kaissa. Record the return there.`);
      }

      const restocked = await restockOrderLines(tx, {
        orderId,
        reference: order.reference,
        requests: restock,
        userId: actor.user.id,
        note: `Returned after closing: ${reason}`,
        now,
      });

      await recordAudit(
        tx,
        actor,
        {
          action: "restock",
          entity: "order",
          entityId: orderId,
          summary: `Returned ${plural(restocked.units, "tire", "tires")} from ${order.reference} to stock — ${reason}`,
          after: { restocked: restocked.movements },
        },
        now,
      );
      return { kind: "ok" as const, reference: order.reference, units: restocked.units };
    });

    if (outcome.kind === "missing") return failure("That order no longer exists.");
    revalidateOrder(orderId);
    return success(`${plural(outcome.units, "tire", "tires")} from ${outcome.reference} back on the shelf.`);
  } catch (error) {
    if (error instanceof OrderRefusal) return failure(error.message);
    if (error instanceof AdminReadError) return failure(KAISSA_UNKNOWN);
    log.error("admin.return_goods_failed", error, { orderId });
    return failure("The return could not be recorded. Nothing was written; try again.");
  }
}
