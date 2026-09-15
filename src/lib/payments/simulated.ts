import "server-only";

import { randomBytes } from "node:crypto";

import { and, eq, gt, isNull, or } from "drizzle-orm";

import { db, schema } from "@/db";

import type { Authorisation, AuthorizeInput, PaymentProvider } from "./index";

/**
 * A stand-in for a real card processor, so the whole authorise, POST /orders,
 * capture-or-void flow of docs/KAISSA_STOREFRONT_INTEGRATION.md section 6.4
 * runs end to end before one is chosen. It behaves like an
 * authorise-then-capture provider and persists to the payments table.
 *
 * It never sees a card, and nothing card-like is stored: an opaque reference,
 * the amount, the state and when each change happened.
 *
 *   authorised -> captured   capture(), only while the hold is live
 *   authorised -> voided     void(), live or lapsed
 *
 * A channel_total of zero is a real order — the promotions engine can discount
 * a set to nothing — and there is no such thing as a hold on nothing. Such an
 * order is written straight to `captured` at zero, with no expiry, and both
 * capture and void are no-ops on it.
 *
 * Each transition is one conditional UPDATE, so a checkout and the retry job
 * racing on the same payment cannot both win, and neither can undo the other.
 */

/** Card authorisations typically lapse after about seven days; the simulation holds that long. */
export const AUTHORISATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type PaymentErrorCode =
  | "INVALID_INPUT"
  | "ORDER_NOT_FOUND"
  | "NOT_FOUND"
  | "VOIDED"
  | "CAPTURED"
  | "REFUNDED"
  | "FAILED"
  | "EXPIRED";

/**
 * A refused payment operation. It lives beside the provider rather than in
 * ./index so this module never imports its own selector at runtime.
 */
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

const { orders, payments } = schema;

const VOID_REASON_MAX = 500;

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Zero is a legitimate amount to settle; a negative one never is. */
function isAmountCents(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function assertPaymentId(value: unknown): asserts value is number {
  if (!isPositiveInteger(value)) {
    throw new PaymentError("INVALID_INPUT", "paymentId must be a positive integer.");
  }
}

export class SimulatedPaymentProvider implements PaymentProvider {
  readonly id = "simulated";
  private readonly now: () => number;

  /** `now` lets a test step past the expiry without waiting a week. */
  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? (() => Date.now());
  }

  async authorize(input: AuthorizeInput): Promise<Authorisation> {
    if (!isAmountCents(input.amountCents)) {
      throw new PaymentError(
        "INVALID_INPUT",
        "amountCents must be a whole number of cents, zero or more.",
      );
    }
    if (!isPositiveInteger(input.orderId)) {
      throw new PaymentError("INVALID_INPUT", "orderId must be a positive integer.");
    }
    if (typeof input.orderReference !== "string" || input.orderReference.trim() === "") {
      throw new PaymentError("INVALID_INPUT", "orderReference is required.");
    }

    const order = db.select({ id: orders.id }).from(orders).where(eq(orders.id, input.orderId)).get();
    if (!order) {
      throw new PaymentError("ORDER_NOT_FOUND", `There is no order ${input.orderId}.`);
    }

    const now = this.now();
    /* Nothing to hold means nothing to capture and nothing to lapse: the row
       is written settled, so the rest of checkout runs exactly as it does for
       an order that does owe money (spec section 6.4 step 3). */
    const owesNothing = input.amountCents === 0;
    const expiresAt = owesNothing ? null : now + AUTHORISATION_TTL_MS;
    // Random and opaque: nothing about the order, the amount or the customer can be read from it.
    const reference = `sim_${randomBytes(18).toString("base64url")}`;

    const row = db
      .insert(payments)
      .values({
        provider: this.id,
        reference,
        orderId: input.orderId,
        amountCents: input.amountCents,
        currency: "CAD",
        state: owesNothing ? "captured" : "authorised",
        authorisedAt: now,
        capturedAt: owesNothing ? now : null,
        expiresAt,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: payments.id })
      .get();

    return { paymentId: row.id, reference, expiresAt };
  }

  async capture(paymentId: number): Promise<void> {
    assertPaymentId(paymentId);
    const now = this.now();

    const moved = db
      .update(payments)
      .set({ state: "captured", capturedAt: now, updatedAt: now })
      .where(
        and(
          eq(payments.id, paymentId),
          eq(payments.state, "authorised"),
          or(isNull(payments.expiresAt), gt(payments.expiresAt, now)),
        ),
      )
      .run();
    if (moved.changes === 1) return;

    // The update missed. The row as it stands now says why.
    const { state } = this.stateOf(paymentId);
    switch (state) {
      case "captured":
        return;
      case "authorised":
        throw this.refusal(paymentId, "EXPIRED", "Capture refused: the authorisation had expired.");
      case "voided":
        throw this.refusal(paymentId, "VOIDED", "Capture refused: the payment was voided.");
      case "refunded":
        throw this.refusal(paymentId, "REFUNDED", "Capture refused: the payment was refunded.");
      default:
        throw this.refusal(paymentId, "FAILED", `Capture refused: the payment is ${state}.`);
    }
  }

  async void(paymentId: number, reason: string): Promise<void> {
    assertPaymentId(paymentId);
    const now = this.now();
    const voidReason =
      typeof reason === "string" && reason.trim() !== "" ? reason.trim().slice(0, VOID_REASON_MAX) : null;

    const moved = db
      .update(payments)
      .set({ state: "voided", voidedAt: now, voidReason, updatedAt: now })
      .where(and(eq(payments.id, paymentId), eq(payments.state, "authorised")))
      .run();
    if (moved.changes === 1) return;

    const { state, amountCents } = this.stateOf(paymentId);
    switch (state) {
      case "voided":
        return;
      case "failed":
        // A failed authorisation holds nothing, so there is nothing to release.
        return;
      case "captured":
        // An order that owed nothing never held anything and never took
        // anything, so releasing it is already true of it. Saying otherwise
        // would have the shop chasing a hold that does not exist.
        if (amountCents === 0) return;
        throw this.refusal(paymentId, "CAPTURED", "Void refused: the payment was already captured.");
      case "refunded":
        throw this.refusal(paymentId, "REFUNDED", "Void refused: the payment was already refunded.");
      default:
        throw this.refusal(paymentId, "FAILED", `Void refused: the payment is ${state}.`);
    }
  }

  private stateOf(paymentId: number): { state: string; amountCents: number } {
    const row = db
      .select({ state: payments.state, amountCents: payments.amountCents })
      .from(payments)
      .where(eq(payments.id, paymentId))
      .get();
    if (!row) {
      throw new PaymentError("NOT_FOUND", `There is no payment ${paymentId}.`, paymentId);
    }
    return row;
  }

  /** Records the refusal on the row for admin, leaving the state alone, and returns the error to throw. */
  private refusal(paymentId: number, code: PaymentErrorCode, message: string): PaymentError {
    db.update(payments).set({ lastError: message, updatedAt: this.now() }).where(eq(payments.id, paymentId)).run();
    return new PaymentError(code, message, paymentId);
  }
}
