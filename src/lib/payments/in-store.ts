import "server-only";

import { randomBytes } from "node:crypto";

import { and, asc, eq } from "drizzle-orm";

import { affected, orders, payments, type Tx } from "@/db";

import { PaymentError } from "./errors";
import {
  assertOwnedBy,
  assertPaymentId,
  checkRefundFits,
  isAmountCents,
  isPositiveInteger,
  paymentSnapshot,
  validateAuthorizeInput,
  validateRefundInput,
} from "./internal";
import type {
  Authorisation,
  AuthorizeInput,
  CounterPaymentInput,
  PaymentProvider,
  RefundInput,
  RefundOutcome,
} from "./types";

/**
 * Pay in store: the launch mode (PAYMENT_MODE=pay_in_store).
 *
 * The customer reserves online and pays at the counter. So at checkout this
 * provider holds nothing and RECORDS NOTHING — there is no payments row, no
 * paymentId, and the order's payment_status is `unpaid`. An unpaid
 * reservation is never recorded as paid; that was the old demo path's lie.
 *
 * Money enters the system only when staff take it: the owner's "mark paid"
 * action calls `recordCounterPayment`, which writes a `captured` row with
 * provider `in_store` AND moves the order's payment_status to `paid`, in the
 * caller's transaction. From then on that row behaves like any captured
 * payment: capture is a no-op, void is refused (the money was taken; giving
 * it back is a refund), and refund returns it at the counter.
 */

export class InStorePaymentProvider implements PaymentProvider {
  readonly id = "in_store" as const;
  readonly method = "pay_in_store" as const;
  readonly holdsFunds = false;
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Validates exactly as a card provider would — a bad amount or a missing
   * order is a bug the caller must hear about — and then does nothing else.
   */
  async authorize(input: AuthorizeInput, tx?: Tx): Promise<Authorisation> {
    await validateAuthorizeInput(input, tx);
    return { paymentId: null, reference: null, expiresAt: null, paymentStatus: "unpaid" };
  }

  /** Counter payments are recorded already taken, so capturing one is already true of it. */
  async capture(paymentId: number): Promise<void> {
    assertPaymentId(paymentId);
    const snapshot = await paymentSnapshot(paymentId);
    assertOwnedBy(snapshot, this.id, paymentId);
    switch (snapshot.state) {
      case "captured":
        return;
      case "refunded":
        throw new PaymentError("REFUNDED", "Capture refused: the payment was refunded.", paymentId);
      default:
        throw new PaymentError("FAILED", `Capture refused: the payment is ${snapshot.state}.`, paymentId);
    }
  }

  /**
   * There is never a hold to release. Money taken at the counter comes back
   * only through a refund, which has an amount, a reason and an owner behind
   * it — never through a void that would erase the payment quietly.
   */
  async void(paymentId: number): Promise<void> {
    assertPaymentId(paymentId);
    const snapshot = await paymentSnapshot(paymentId);
    assertOwnedBy(snapshot, this.id, paymentId);
    if (snapshot.state === "captured" && snapshot.amountCents === 0) return;
    if (snapshot.state === "refunded") {
      throw new PaymentError("REFUNDED", "Void refused: the payment was already refunded.", paymentId);
    }
    throw new PaymentError(
      "CAPTURED",
      "Void refused: money taken at the counter is returned with a refund, not a void.",
      paymentId,
    );
  }

  /** Money handed back across the counter. Nothing leaves the building electronically. */
  async refund(tx: Tx, input: RefundInput): Promise<RefundOutcome> {
    validateRefundInput(input);
    const snapshot = await paymentSnapshot(input.paymentId, tx, true);
    assertOwnedBy(snapshot, this.id, input.paymentId);
    if (snapshot.state === "refunded") {
      throw new PaymentError("REFUNDED", "Refund refused: the payment was already refunded in full.", input.paymentId);
    }
    if (snapshot.state !== "captured") {
      throw new PaymentError("NOT_REFUNDABLE", `Refund refused: the payment is ${snapshot.state}.`, input.paymentId);
    }
    const fullyRefunded = checkRefundFits(input, snapshot);

    if (fullyRefunded) {
      const moved = await tx
        .update(payments)
        .set({ state: "refunded", lastError: null, updatedAt: this.now() })
        .where(and(eq(payments.id, input.paymentId), eq(payments.state, "captured")))
        .returning({ id: payments.id });
      if (affected(moved) === 0) {
        throw new PaymentError("REFUNDED", "Refund refused: the payment was refunded meanwhile.", input.paymentId);
      }
    }

    return { providerRef: null, method: "in_store", fullyRefunded };
  }
}

/** The order's money column says nothing has been taken, or a hold did not survive. */
const COUNTER_PAYABLE_STATUSES = ["unpaid", "authorised", "voided"] as const;

/** Once staff settle a lapsed hold at the counter, the hold is closed with this reason. */
const LAPSED_HOLD_REASON = "The hold lapsed; the customer paid at the counter instead.";

/**
 * Staff took the money at the counter: write the payment that proves it, and
 * mark the order paid.
 *
 * Both happen in `tx`, the caller's transaction (which also writes the audit
 * row), so the order never says paid without a payment row behind it, nor
 * the reverse. The order row is locked first, then its payment rows, so two
 * "mark paid" clicks — two tabs, a double submit — queue on it and the
 * second is refused instead of recording the money twice. (Refunds lock in
 * the same order: order, then payment.)
 *
 * Payable at the counter:
 *   - an `unpaid` reservation (the pay-in-store launch path);
 *   - an order whose card hold was released (`voided`), or whose hold lapsed
 *     before it was captured (`authorised`, every hold past its expiry). This
 *     is what order-sync's "capture failed — take the money at the till" alert
 *     asks staff to do. A lapsed hold is closed (`voided`) in the same
 *     transaction, so it can never be captured on top of the counter payment.
 *
 * Refused (PaymentError, nothing written):
 *   ORDER_NOT_FOUND    no such order
 *   ORDER_NOT_PAYABLE  the order is cancelled or refunded; its payment status
 *                      is paid / partially refunded / refunded; money was
 *                      already taken against it (a captured or refunded
 *                      payment row); or a card hold is still live — capture
 *                      it, or void it first, never both
 *   AMOUNT_MISMATCH    the amount is not the order's total_cents
 *
 * Owner-only by policy; the CALLER enforces that, because this module has no
 * idea who is asking.
 */
export async function recordCounterPayment(
  tx: Tx,
  input: CounterPaymentInput,
): Promise<{ paymentId: number; reference: string }> {
  if (!isPositiveInteger(input.orderId)) {
    throw new PaymentError("INVALID_INPUT", "orderId must be a positive integer.");
  }
  if (!isAmountCents(input.amountCents)) {
    throw new PaymentError("INVALID_INPUT", "amountCents must be a whole number of cents, zero or more.");
  }
  const now = input.now ?? Date.now();

  const [order] = await tx
    .select({
      id: orders.id,
      reference: orders.reference,
      status: orders.status,
      paymentStatus: orders.paymentStatus,
      totalCents: orders.totalCents,
    })
    .from(orders)
    .where(eq(orders.id, input.orderId))
    .limit(1)
    .for("update");
  if (!order) throw new PaymentError("ORDER_NOT_FOUND", `There is no order ${input.orderId}.`);

  if (order.status === "cancelled" || order.status === "refunded") {
    throw new PaymentError("ORDER_NOT_PAYABLE", `${order.reference} is ${order.status}; there is nothing to pay.`);
  }
  if (!(COUNTER_PAYABLE_STATUSES as readonly string[]).includes(order.paymentStatus)) {
    throw new PaymentError(
      "ORDER_NOT_PAYABLE",
      `${order.reference} is already ${order.paymentStatus.replace("_", " ")}, so it cannot be paid again.`,
    );
  }

  // Every payment row the order has, locked: a capture racing this waits, then misses.
  const existing = await tx
    .select({
      id: payments.id,
      provider: payments.provider,
      state: payments.state,
      expiresAt: payments.expiresAt,
    })
    .from(payments)
    .where(eq(payments.orderId, order.id))
    .orderBy(asc(payments.id))
    .for("update");

  const taken = existing.find((row) => row.state === "captured" || row.state === "refunded");
  if (taken) {
    throw new PaymentError(
      "ORDER_NOT_PAYABLE",
      `${order.reference} already has a ${taken.provider} payment that is ${taken.state}.`,
    );
  }
  const holds = existing.filter((row) => row.state === "authorised");
  const liveHold = holds.find((row) => row.expiresAt == null || row.expiresAt > now);
  if (liveHold) {
    throw new PaymentError(
      "ORDER_NOT_PAYABLE",
      `${order.reference} has a live ${liveHold.provider} card hold. Capture it, or release it first; never both.`,
    );
  }
  if (input.amountCents !== order.totalCents) {
    throw new PaymentError(
      "AMOUNT_MISMATCH",
      `${order.reference} owes ${order.totalCents} cents online, not ${input.amountCents}. Reload the order and check the total.`,
    );
  }

  // Close every lapsed hold, so nothing can capture it after the counter took the money.
  for (const hold of holds) {
    const closed = await tx
      .update(payments)
      .set({ state: "voided", voidedAt: now, voidReason: LAPSED_HOLD_REASON, updatedAt: now })
      .where(and(eq(payments.id, hold.id), eq(payments.state, "authorised")))
      .returning({ id: payments.id });
    if (affected(closed) === 0) {
      throw new PaymentError("ORDER_NOT_PAYABLE", `${order.reference} changed while it was being paid.`, hold.id);
    }
  }

  const reference = `counter_${randomBytes(12).toString("base64url")}`;
  const [row] = await tx
    .insert(payments)
    .values({
      provider: "in_store",
      reference,
      orderId: order.id,
      amountCents: input.amountCents,
      currency: "CAD",
      state: "captured",
      authorisedAt: now,
      capturedAt: now,
      expiresAt: null,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: payments.id });

  // Conditional as well as locked: belt and braces on the one write that says "paid".
  const marked = await tx
    .update(orders)
    .set({ paymentStatus: "paid", paidAt: now, updatedAt: now })
    .where(and(eq(orders.id, order.id), eq(orders.paymentStatus, order.paymentStatus)))
    .returning({ id: orders.id });
  if (affected(marked) === 0) {
    throw new PaymentError("ORDER_NOT_PAYABLE", `${order.reference} changed while it was being paid.`);
  }

  return { paymentId: row.id, reference };
}
