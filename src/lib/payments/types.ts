import type { PaymentMethod, PaymentProviderId, PaymentStatus, RefundMethod } from "@/db/enums";
import type { Tx } from "@/db";

/**
 * The payment contract, in a module of its own so the providers can import it
 * without importing the selector in ./index (which imports them).
 */

export type AuthorizeInput = {
  /**
   * The order's channel_total, in cents. Zero is valid: a fully discounted
   * cart is a real order, and it is settled without a hold rather than
   * refused. A negative amount is always refused.
   */
  amountCents: number;
  orderId: number;
  orderReference: string;
  customerEmail: string;
};

/**
 * What checkout records about the money once `authorize` returns.
 *
 * `paymentStatus` is the value for orders.payment_status, decided here so no
 * caller has to infer it:
 *   authorised  a hold exists; capture or void must follow
 *   paid        settled online (a zero-amount order owes nothing)
 *   unpaid      nothing was taken or held; the customer pays at the counter
 */
export type Authorisation = {
  /** The payments row, or null when the provider records nothing at checkout (pay in store). */
  paymentId: number | null;
  reference: string | null;
  /** Unix ms. Void before this; capture refuses after it. Null when nothing is held. */
  expiresAt: number | null;
  paymentStatus: "authorised" | "paid" | "unpaid";
};

/**
 * One provider's part of a refund. Callers go through `refundPayment` in
 * ./index, which locks the order, supplies `alreadyRefundedCents` from its
 * ledger and writes the refunds row; the provider only moves the money and
 * its own payment row.
 */
export type RefundInput = {
  paymentId: number;
  /** Whole cents, more than zero. */
  amountCents: number;
  /**
   * What has already been refunded against this payment: orders.refunded_cents,
   * read under the order's row lock. A real processor keeps its own running
   * total and refuses an over-refund itself; the providers here have no column
   * for it, so the ledger supplies it.
   */
  alreadyRefundedCents: number;
  reason: string;
};

export type RefundOutcome = {
  /** The provider's reference for the refund, for refunds.provider_ref. Null at the counter. */
  providerRef: string | null;
  /** refunds.method for the row the caller writes. */
  method: Extract<RefundMethod, "in_store" | "card">;
  /** True when this refund returned everything the payment took; the payment row is then `refunded`. */
  fullyRefunded: boolean;
};

export interface PaymentProvider {
  readonly id: PaymentProviderId;
  /** orders.payment_method for an order this provider takes. */
  readonly method: PaymentMethod;
  /**
   * True when `authorize` places a hold that `capture` or `void` must settle.
   * False for pay-in-store, where checkout holds nothing and records nothing:
   * there is then no paymentId, and nothing to capture or void.
   */
  readonly holdsFunds: boolean;
  /**
   * Holds the amount without taking it, and records the payment row. An
   * amount of zero holds nothing and is recorded settled, so capture and void
   * are both no-ops on it. A provider that holds nothing validates the input
   * and returns `paymentId: null, paymentStatus: "unpaid"`.
   *
   * Pass `tx` when the order row was written in a transaction that has not
   * committed yet: the order is only visible through it, and with one pooled
   * connection a query on the global `db` would wait for that transaction
   * forever.
   */
  authorize(input: AuthorizeInput, tx?: Tx): Promise<Authorisation>;
  /** Takes the held amount. Idempotent. Throws PaymentError if voided, refunded, failed or expired. */
  capture(paymentId: number): Promise<void>;
  /** Releases the hold. Idempotent. Throws PaymentError if already captured or refunded. */
  void(paymentId: number, reason: string): Promise<void>;
  /**
   * Returns money taken by a captured payment, in full or in part, inside the
   * transaction that also writes the refunds row. Use `refundPayment` from
   * ./index rather than calling this directly: it takes the locks that stop
   * two refunds from both fitting.
   */
  refund(tx: Tx, input: RefundInput): Promise<RefundOutcome>;
}

export type CounterPaymentInput = {
  orderId: number;
  /**
   * What the customer paid at the counter for the online part of the order,
   * in cents. Must equal orders.total_cents: it is the figure staff confirmed
   * on screen, so an order whose total changed since is refused rather than
   * recorded at a number nobody saw. (The recycling fee is outside it.)
   */
  amountCents: number;
  /** Unix ms; defaults to now. */
  now?: number;
};

export type RefundRequest = {
  paymentId: number;
  /** Whole cents, more than zero, never more than is left on the payment. */
  amountCents: number;
  /** Why, in the owner's words. Stored on the refunds row. */
  reason: string;
  /** The user authorising it. Owner-only by policy: the CALLER checks the role. */
  recordedBy: number | null;
  /** Whether the goods went back on the shelf. Restocking itself is the caller's job. */
  restocked?: boolean;
  /** Unix ms; defaults to now. */
  now?: number;
};

export type RefundRecord = {
  refundId: number;
  orderId: number;
  providerRef: string | null;
  method: RefundOutcome["method"];
  fullyRefunded: boolean;
  /** orders.refunded_cents after this refund. */
  refundedCents: number;
  /** orders.payment_status after this refund. */
  paymentStatus: Extract<PaymentStatus, "partially_refunded" | "refunded">;
};
