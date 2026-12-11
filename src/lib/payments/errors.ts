/**
 * The one error type every payment operation throws. It lives in its own
 * module, with no imports, so each provider and the selector in ./index can
 * share it without importing one another.
 */

export type PaymentErrorCode =
  | "INVALID_INPUT"
  | "ORDER_NOT_FOUND"
  | "NOT_FOUND"
  | "VOIDED"
  | "CAPTURED"
  | "REFUNDED"
  | "FAILED"
  | "EXPIRED"
  /** The payment row belongs to a different provider than the one asked to settle it. */
  | "PROVIDER_MISMATCH"
  /** No usable provider is configured, or the configured one is refused here (simulated in production). */
  | "PROVIDER_UNAVAILABLE"
  /** A refund asked for more than is left on the payment, or the payment has taken nothing. */
  | "REFUND_EXCEEDS_PAYMENT"
  /** The payment is not in a state money can be returned from (a hold, a void, a failure). */
  | "NOT_REFUNDABLE"
  /**
   * The order cannot take a counter payment: it is cancelled or refunded, it
   * is already paid, or a card payment already stands against it.
   */
  | "ORDER_NOT_PAYABLE"
  /** The amount staff entered is not what the order says is owed. */
  | "AMOUNT_MISMATCH";

/** A refused payment operation. `paymentId` is set when the refusal is about one row. */
export class PaymentError extends Error {
  readonly code: PaymentErrorCode;
  readonly paymentId: number | null;

  constructor(code: PaymentErrorCode, message: string, paymentId: number | null = null) {
    super(message);
    this.name = "PaymentError";
    this.code = code;
    this.paymentId = paymentId;
  }
}
