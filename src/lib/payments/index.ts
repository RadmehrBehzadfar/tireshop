import "server-only";

import { SimulatedPaymentProvider } from "./simulated";

/**
 * Payments behind one interface, so a real provider replaces the simulated one
 * without checkout or the Kaissa retry job changing.
 *
 * The flow is authorise, send the order to Kaissa, then capture or void
 * (docs/KAISSA_STOREFRONT_INTEGRATION.md section 6.4). Hard rule 11: never
 * capture a payment for an order Kaissa refused.
 *
 * No card data crosses this interface. A real provider takes the card in its
 * own hosted fields and hands back an opaque reference, which is all the
 * website ever stores.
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

export type Authorisation = {
  paymentId: number;
  reference: string;
  /** Unix ms. Void before this; capture refuses after it. Null when nothing is held. */
  expiresAt: number | null;
};

export interface PaymentProvider {
  readonly id: string;
  /**
   * Holds the amount without taking it, and records the payment row. An
   * amount of zero holds nothing and is recorded settled, so capture and void
   * are both no-ops on it.
   */
  authorize(input: AuthorizeInput): Promise<Authorisation>;
  /** Takes the held amount. Idempotent. Throws PaymentError if voided, refunded, failed or expired. */
  capture(paymentId: number): Promise<void>;
  /** Releases the hold. Idempotent. Throws PaymentError if already captured or refunded. */
  void(paymentId: number, reason: string): Promise<void>;
}

export { AUTHORISATION_TTL_MS, PaymentError, SimulatedPaymentProvider } from "./simulated";
export type { PaymentErrorCode } from "./simulated";

let current: PaymentProvider | null = null;

/** The provider checkout and the retry job use. Simulated until a real one is chosen. */
export function paymentProvider(): PaymentProvider {
  current ??= new SimulatedPaymentProvider();
  return current;
}
