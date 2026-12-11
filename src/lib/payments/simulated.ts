import "server-only";

import { randomBytes } from "node:crypto";

import { and, eq, gt, isNull, or } from "drizzle-orm";

import { affected, db, payments, type Tx } from "@/db";
import { isProduction } from "@/lib/platform/settings";

import { PaymentError } from "./errors";
import {
  assertOwnedBy,
  assertPaymentId,
  checkRefundFits,
  cleanReason,
  paymentSnapshot,
  refusal,
  validateAuthorizeInput,
  validateRefundInput,
} from "./internal";
import type { Authorisation, AuthorizeInput, PaymentProvider, RefundInput, RefundOutcome } from "./types";

/**
 * A stand-in for a real card processor, so the whole authorise, POST /orders,
 * capture-or-void flow of docs/KAISSA_STOREFRONT_INTEGRATION.md section 6.4
 * runs end to end before one is chosen. It behaves like an
 * authorise-then-capture provider and persists to the payments table.
 *
 * IT TAKES NO MONEY. It is for tests and local development only, and it
 * refuses to exist in production: the constructor throws, so neither the
 * selector in ./index nor a stray `new SimulatedPaymentProvider()` can put
 * it in front of a real customer.
 *
 * It never sees a card, and nothing card-like is stored: an opaque reference,
 * the amount, the state and when each change happened.
 *
 *   authorised -> captured   capture(), only while the hold is live
 *   authorised -> voided     void(), live or lapsed
 *   captured   -> refunded   refund() of whatever is left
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

/* Kept importable from here: older callers and tests reached it through this module. */
export { PaymentError } from "./errors";
export type { PaymentErrorCode } from "./errors";

export class SimulatedPaymentProvider implements PaymentProvider {
  readonly id = "simulated" as const;
  /** Honest on the order: nothing real was charged. */
  readonly method = "demo" as const;
  readonly holdsFunds = true;
  private readonly now: () => number;

  /** `now` lets a test step past the expiry without waiting a week. */
  constructor(options: { now?: () => number } = {}) {
    if (isProduction()) {
      throw new PaymentError(
        "PROVIDER_UNAVAILABLE",
        "The simulated payment provider takes no money and is refused in production.",
      );
    }
    this.now = options.now ?? (() => Date.now());
  }

  async authorize(input: AuthorizeInput, tx?: Tx): Promise<Authorisation> {
    const handle = tx ?? db;
    await validateAuthorizeInput(input, handle);

    const now = this.now();
    /* Nothing to hold means nothing to capture and nothing to lapse: the row
       is written settled, so the rest of checkout runs exactly as it does for
       an order that does owe money (spec section 6.4 step 3). */
    const owesNothing = input.amountCents === 0;
    const expiresAt = owesNothing ? null : now + AUTHORISATION_TTL_MS;
    // Random and opaque: nothing about the order, the amount or the customer can be read from it.
    const reference = `sim_${randomBytes(18).toString("base64url")}`;

    const [row] = await handle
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
      .returning({ id: payments.id });

    return {
      paymentId: row.id,
      reference,
      expiresAt,
      paymentStatus: owesNothing ? "paid" : "authorised",
    };
  }

  async capture(paymentId: number): Promise<void> {
    assertPaymentId(paymentId);
    const now = this.now();

    const moved = await db
      .update(payments)
      .set({ state: "captured", capturedAt: now, updatedAt: now })
      .where(
        and(
          eq(payments.id, paymentId),
          eq(payments.provider, this.id),
          eq(payments.state, "authorised"),
          or(isNull(payments.expiresAt), gt(payments.expiresAt, now)),
        ),
      )
      .returning({ id: payments.id });
    if (affected(moved) === 1) return;

    // The update missed. The row as it stands now says why.
    const snapshot = await paymentSnapshot(paymentId);
    assertOwnedBy(snapshot, this.id, paymentId);
    switch (snapshot.state) {
      case "captured":
        return;
      case "authorised":
        throw await refusal(paymentId, "EXPIRED", "Capture refused: the authorisation had expired.", now);
      case "voided":
        throw await refusal(paymentId, "VOIDED", "Capture refused: the payment was voided.", now);
      case "refunded":
        throw await refusal(paymentId, "REFUNDED", "Capture refused: the payment was refunded.", now);
      default:
        throw await refusal(paymentId, "FAILED", `Capture refused: the payment is ${snapshot.state}.`, now);
    }
  }

  async void(paymentId: number, reason: string): Promise<void> {
    assertPaymentId(paymentId);
    const now = this.now();

    const moved = await db
      .update(payments)
      .set({ state: "voided", voidedAt: now, voidReason: cleanReason(reason), updatedAt: now })
      .where(and(eq(payments.id, paymentId), eq(payments.provider, this.id), eq(payments.state, "authorised")))
      .returning({ id: payments.id });
    if (affected(moved) === 1) return;

    const snapshot = await paymentSnapshot(paymentId);
    assertOwnedBy(snapshot, this.id, paymentId);
    switch (snapshot.state) {
      case "voided":
        return;
      case "failed":
        // A failed authorisation holds nothing, so there is nothing to release.
        return;
      case "captured":
        // An order that owed nothing never held anything and never took
        // anything, so releasing it is already true of it. Saying otherwise
        // would have the shop chasing a hold that does not exist.
        if (snapshot.amountCents === 0) return;
        throw await refusal(paymentId, "CAPTURED", "Void refused: the payment was already captured.", now);
      case "refunded":
        throw await refusal(paymentId, "REFUNDED", "Void refused: the payment was already refunded.", now);
      default:
        throw await refusal(paymentId, "FAILED", `Void refused: the payment is ${snapshot.state}.`, now);
    }
  }

  async refund(tx: Tx, input: RefundInput): Promise<RefundOutcome> {
    validateRefundInput(input);
    const now = this.now();

    // Held until the caller's transaction ends, with the refunds row it writes.
    const snapshot = await paymentSnapshot(input.paymentId, tx, true);
    assertOwnedBy(snapshot, this.id, input.paymentId);
    if (snapshot.state === "refunded") {
      throw new PaymentError("REFUNDED", "Refund refused: the payment was already refunded in full.", input.paymentId);
    }
    if (snapshot.state !== "captured") {
      // A hold is released with void(), not refunded: no money was taken.
      throw new PaymentError(
        "NOT_REFUNDABLE",
        `Refund refused: the payment is ${snapshot.state}, so no money was taken.`,
        input.paymentId,
      );
    }
    const fullyRefunded = checkRefundFits(input, snapshot);

    if (fullyRefunded) {
      // Conditional on `captured`, so two full refunds racing cannot both land.
      const moved = await tx
        .update(payments)
        .set({ state: "refunded", lastError: null, updatedAt: now })
        .where(and(eq(payments.id, input.paymentId), eq(payments.state, "captured")))
        .returning({ id: payments.id });
      if (affected(moved) === 0) {
        throw new PaymentError("REFUNDED", "Refund refused: the payment was refunded meanwhile.", input.paymentId);
      }
    }

    return {
      providerRef: `simref_${randomBytes(12).toString("base64url")}`,
      method: "card",
      fullyRefunded,
    };
  }
}
