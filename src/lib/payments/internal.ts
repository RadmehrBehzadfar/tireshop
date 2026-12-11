import "server-only";

import { eq } from "drizzle-orm";

import { db, orders, payments, type Db, type Tx } from "@/db";

import { PaymentError } from "./errors";
import type { AuthorizeInput, RefundInput } from "./types";

/**
 * Checks and reads every provider shares. Not exported from ./index: the
 * public surface is the providers and the selector.
 */

/** The global database, or a transaction that must be used for every query inside it. */
export type Handle = Db | Tx;

const REASON_MAX = 500;

export function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Zero is a legitimate amount to settle; a negative one never is. */
export function isAmountCents(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function assertPaymentId(value: unknown): asserts value is number {
  if (!isPositiveInteger(value)) {
    throw new PaymentError("INVALID_INPUT", "paymentId must be a positive integer.");
  }
}

/** A free-text reason, trimmed and bounded, or null when there is none. */
export function cleanReason(reason: unknown): string | null {
  return typeof reason === "string" && reason.trim() !== "" ? reason.trim().slice(0, REASON_MAX) : null;
}

/**
 * The checks `authorize` makes before anything is written, whichever provider
 * is asked. A bad amount is a bug in the caller, never an order, and an
 * order id that does not exist must not produce a payment row pointing at
 * nothing (or, for pay in store, a silent success).
 */
export async function validateAuthorizeInput(input: AuthorizeInput, handle: Handle = db): Promise<void> {
  if (!isAmountCents(input.amountCents)) {
    throw new PaymentError("INVALID_INPUT", "amountCents must be a whole number of cents, zero or more.");
  }
  if (!isPositiveInteger(input.orderId)) {
    throw new PaymentError("INVALID_INPUT", "orderId must be a positive integer.");
  }
  if (typeof input.orderReference !== "string" || input.orderReference.trim() === "") {
    throw new PaymentError("INVALID_INPUT", "orderReference is required.");
  }

  const [order] = await handle.select({ id: orders.id }).from(orders).where(eq(orders.id, input.orderId)).limit(1);
  if (!order) {
    throw new PaymentError("ORDER_NOT_FOUND", `There is no order ${input.orderId}.`);
  }
}

export function validateRefundInput(input: RefundInput): void {
  assertPaymentId(input.paymentId);
  if (!isPositiveInteger(input.amountCents)) {
    throw new PaymentError("INVALID_INPUT", "A refund must be a whole number of cents, more than zero.", input.paymentId);
  }
  if (!isAmountCents(input.alreadyRefundedCents)) {
    throw new PaymentError("INVALID_INPUT", "alreadyRefundedCents must be a whole number of cents, zero or more.", input.paymentId);
  }
  if (cleanReason(input.reason) === null) {
    throw new PaymentError("INVALID_INPUT", "A refund needs a reason.", input.paymentId);
  }
}

export type PaymentSnapshot = {
  provider: string;
  state: string;
  amountCents: number;
  orderId: number;
};

/**
 * The row as it stands now. Throws NOT_FOUND for an id that does not exist.
 * With `lock`, the row is held FOR UPDATE until `handle` (a transaction)
 * ends, so nothing else can move it while the caller decides.
 */
export async function paymentSnapshot(
  paymentId: number,
  handle: Handle = db,
  lock = false,
): Promise<PaymentSnapshot> {
  const query = handle
    .select({
      provider: payments.provider,
      state: payments.state,
      amountCents: payments.amountCents,
      orderId: payments.orderId,
    })
    .from(payments)
    .where(eq(payments.id, paymentId))
    .limit(1);
  const [row] = lock ? await query.for("update") : await query;
  if (!row) {
    throw new PaymentError("NOT_FOUND", `There is no payment ${paymentId}.`, paymentId);
  }
  return row;
}

/**
 * Records the refusal on the row for admin, leaving the state alone, and
 * returns the error to throw. Only ever called for a row the calling
 * provider owns.
 */
export async function refusal(
  paymentId: number,
  code: ConstructorParameters<typeof PaymentError>[0],
  message: string,
  now: number,
): Promise<PaymentError> {
  await db.update(payments).set({ lastError: message, updatedAt: now }).where(eq(payments.id, paymentId));
  return new PaymentError(code, message, paymentId);
}

/** A row created by another provider is never settled by this one. */
export function assertOwnedBy(snapshot: PaymentSnapshot, providerId: string, paymentId: number): void {
  if (snapshot.provider !== providerId) {
    throw new PaymentError(
      "PROVIDER_MISMATCH",
      `Payment ${paymentId} was taken by ${snapshot.provider}, not ${providerId}.`,
      paymentId,
    );
  }
}

/**
 * The refund arithmetic, identical for every provider that keeps no running
 * total of its own: more than zero, and never past what the payment took.
 * Returns whether this refund empties the payment.
 */
export function checkRefundFits(input: RefundInput, snapshot: PaymentSnapshot): boolean {
  const remaining = snapshot.amountCents - input.alreadyRefundedCents;
  if (remaining <= 0 || input.amountCents > remaining) {
    throw new PaymentError(
      "REFUND_EXCEEDS_PAYMENT",
      `A refund of ${input.amountCents} cents is more than the ${Math.max(remaining, 0)} cents left on payment ${input.paymentId}.`,
      input.paymentId,
    );
  }
  return input.amountCents === remaining;
}
