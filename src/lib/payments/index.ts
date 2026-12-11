import "server-only";

import { and, eq, inArray, sql } from "drizzle-orm";

import { affected, orders, payments, refunds, type Tx } from "@/db";
import type { PaymentProviderId } from "@/db/enums";
import { isProduction, paymentMode } from "@/lib/platform/settings";

import { PaymentError } from "./errors";
import { InStorePaymentProvider } from "./in-store";
import { assertPaymentId, cleanReason, isPositiveInteger, paymentSnapshot } from "./internal";
import { SimulatedPaymentProvider } from "./simulated";
import type { PaymentProvider, RefundRecord, RefundRequest } from "./types";

/**
 * Payments behind one interface, so a real provider replaces the stand-ins
 * without checkout or the Kaissa retry job changing.
 *
 * The flow is authorise, send the order to Kaissa, then capture or void
 * (docs/KAISSA_STOREFRONT_INTEGRATION.md section 6.4). Hard rule 11: never
 * capture a payment for an order Kaissa refused.
 *
 * No card data crosses this interface. A real provider takes the card in its
 * own hosted fields and hands back an opaque reference, which is all the
 * website ever stores.
 *
 * ── WHICH PROVIDER ──────────────────────────────────────────────────────────
 *   PAYMENT_PROVIDER=simulated   the card stand-in. Tests and local
 *                                development only; REFUSED in production,
 *                                because it records card holds and captures
 *                                while no money moves.
 *   PAYMENT_PROVIDER=in_store    pay at the counter. Needs
 *                                PAYMENT_MODE=pay_in_store (or unset).
 *   unset                        follows PAYMENT_MODE: pay_in_store (the
 *                                launch mode, and the default) -> in_store.
 *   anything else (stripe...)    refused: not built. PAYMENT_MODE=card is
 *                                refused by settings.ts for the same reason.
 *
 * There is no silent fallback. A setting that does not resolve throws
 * PaymentError PROVIDER_UNAVAILABLE on first use, and the boot check reads
 * `paymentProviderProblems()` so production refuses to start instead.
 * ────────────────────────────────────────────────────────────────────────────
 */

export type {
  Authorisation,
  AuthorizeInput,
  CounterPaymentInput,
  PaymentProvider,
  RefundInput,
  RefundOutcome,
  RefundRecord,
  RefundRequest,
} from "./types";
export { PaymentError } from "./errors";
export type { PaymentErrorCode } from "./errors";
export { AUTHORISATION_TTL_MS, SimulatedPaymentProvider } from "./simulated";
export { InStorePaymentProvider, recordCounterPayment } from "./in-store";

type Choice = { id: PaymentProviderId } | { problem: string };

function configuredChoice(): Choice {
  const explicit = (process.env.PAYMENT_PROVIDER ?? "").trim();

  if (explicit === "simulated") {
    if (isProduction()) {
      return {
        problem:
          "PAYMENT_PROVIDER=simulated is refused in production: it records card holds and captures while no money moves.",
      };
    }
    return { id: "simulated" };
  }

  const mode = paymentMode();
  if (explicit === "in_store" || explicit === "") {
    if (mode === "pay_in_store") return { id: "in_store" };
    return {
      problem:
        "PAYMENT_MODE is not usable, so there is no payment provider. `pay_in_store` is the only mode built so far.",
    };
  }

  return {
    problem: `PAYMENT_PROVIDER=${explicit} is not a provider this build has. Use \`in_store\` (or leave it unset with PAYMENT_MODE=pay_in_store).`,
  };
}

/** Every reason the configured provider cannot be used, as sentences an operator can act on. */
export function paymentProviderProblems(): string[] {
  const choice = configuredChoice();
  return "problem" in choice ? [choice.problem] : [];
}

const instances = new Map<PaymentProviderId, PaymentProvider>();

/**
 * The implementation for a provider id. Used to settle an existing payment
 * row with the provider that created it, whatever is configured today.
 * The simulated provider still refuses to exist in production.
 */
export function providerFor(id: string): PaymentProvider {
  const known = instances.get(id as PaymentProviderId);
  if (known) return known;
  let made: PaymentProvider;
  switch (id) {
    case "simulated":
      made = new SimulatedPaymentProvider();
      break;
    case "in_store":
      made = new InStorePaymentProvider();
      break;
    default:
      throw new PaymentError("PROVIDER_UNAVAILABLE", `There is no payment provider "${id}" in this build.`);
  }
  instances.set(made.id, made);
  return made;
}

let testOverride: PaymentProvider | null = null;

/**
 * Tests only: force a provider (a simulated one with a moved clock, or a
 * stub whose capture fails). Pass null to go back to the configured one.
 * Refused in production, so it can never become a way round the rules above.
 */
export function setPaymentProviderForTests(provider: PaymentProvider | null): void {
  if (isProduction()) {
    throw new PaymentError("PROVIDER_UNAVAILABLE", "setPaymentProviderForTests is refused in production.");
  }
  testOverride = provider;
}

/**
 * The provider checkout uses for NEW payments. Synchronous; reads the
 * environment on every call so a test can change it. Throws PaymentError
 * PROVIDER_UNAVAILABLE when nothing usable is configured.
 */
export function paymentProvider(): PaymentProvider {
  if (testOverride) return testOverride;
  const choice = configuredChoice();
  if ("problem" in choice) throw new PaymentError("PROVIDER_UNAVAILABLE", choice.problem);
  return providerFor(choice.id);
}

/* ────────────────────────────────────────────────────────────────────────────
   Settling an existing payment row

   A payment is settled by the provider that created it, not by whichever one
   is configured now. A switch from the card stand-in to pay-in-store must not
   leave yesterday's holds un-capturable, and a counter payment must never be
   handed to a card processor.
   ──────────────────────────────────────────────────────────────────────────*/

async function ownerOf(paymentId: number): Promise<PaymentProvider> {
  assertPaymentId(paymentId);
  if (testOverride) return testOverride;
  const { provider } = await paymentSnapshot(paymentId);
  return providerFor(provider);
}

/** Capture the row's hold with the provider that placed it. Idempotent. */
export async function capturePaymentById(paymentId: number): Promise<void> {
  const provider = await ownerOf(paymentId);
  await provider.capture(paymentId);
}

/** Release the row's hold with the provider that placed it. Idempotent. */
export async function voidPaymentById(paymentId: number, reason: string): Promise<void> {
  const provider = await ownerOf(paymentId);
  await provider.void(paymentId, reason);
}

/**
 * Return money from a captured payment, and record that it went back.
 *
 * Everything happens in `tx`, the caller's transaction, in this order:
 *   1. lock the ORDER row, then the PAYMENT row (always that order, so two
 *      refunds, or a refund and a "mark paid", queue instead of deadlocking);
 *   2. check the refund fits what is left: orders.refunded_cents is read under
 *      the lock, so two refunds that each fit alone cannot both land;
 *   3. the provider that took the money returns it (a card processor would
 *      make its network call here, under the lock, with an idempotency key);
 *   4. write the refunds row, add to orders.refunded_cents and move
 *      orders.payment_status to `partially_refunded` or `refunded`.
 * If any step throws, the transaction rolls back and nothing says money moved.
 * That is exact for the providers built today, whose "money" is the payment
 * row in this same transaction. A real card processor moves money outside it:
 * a failure after its step 3 would leave a refund with no row, so a processor
 * integration must key each refund idempotently and reconcile from its signed
 * webhook. (No processor is built; PAYMENT_MODE=card is refused.)
 *
 * The CALLER checks that the actor is the owner (refund authority is owner
 * only), writes the audit row, and decides the work status and any restock.
 *
 * An order with more than one settled payment is refused rather than guessed
 * at: the ledger is per order, so it could not say which payment a refund
 * came from. Checkout never makes one.
 */
export async function refundPayment(tx: Tx, request: RefundRequest): Promise<RefundRecord> {
  assertPaymentId(request.paymentId);
  if (!isPositiveInteger(request.amountCents)) {
    throw new PaymentError("INVALID_INPUT", "A refund must be a whole number of cents, more than zero.", request.paymentId);
  }
  const reason = cleanReason(request.reason);
  if (reason === null) throw new PaymentError("INVALID_INPUT", "A refund needs a reason.", request.paymentId);
  if (request.recordedBy != null && !isPositiveInteger(request.recordedBy)) {
    throw new PaymentError("INVALID_INPUT", "recordedBy must be a user id.", request.paymentId);
  }
  const now = request.now ?? Date.now();

  // Which order, unlocked: only so the order row can be locked before the payment row.
  const { orderId, provider } = await paymentSnapshot(request.paymentId, tx);
  const [order] = await tx
    .select({ id: orders.id, totalCents: orders.totalCents, refundedCents: orders.refundedCents })
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1)
    .for("update");
  if (!order) throw new PaymentError("ORDER_NOT_FOUND", `There is no order ${orderId}.`, request.paymentId);

  const settled = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(payments)
    .where(and(eq(payments.orderId, order.id), inArray(payments.state, ["captured", "refunded"])));
  if (Number(settled[0]?.n ?? 0) > 1) {
    throw new PaymentError(
      "NOT_REFUNDABLE",
      `Order ${order.id} has more than one settled payment; refund it by hand and record it against the right one.`,
      request.paymentId,
    );
  }
  if (order.refundedCents + request.amountCents > order.totalCents) {
    throw new PaymentError(
      "REFUND_EXCEEDS_PAYMENT",
      `A refund of ${request.amountCents} cents is more than the ${Math.max(order.totalCents - order.refundedCents, 0)} cents left on the order.`,
      request.paymentId,
    );
  }

  // The provider locks the payment row and returns the money.
  const owner = testOverride ?? providerFor(provider);
  const outcome = await owner.refund(tx, {
    paymentId: request.paymentId,
    amountCents: request.amountCents,
    alreadyRefundedCents: order.refundedCents,
    reason,
  });

  const [row] = await tx
    .insert(refunds)
    .values({
      orderId: order.id,
      amountCents: request.amountCents,
      method: outcome.method,
      reason,
      providerRef: outcome.providerRef,
      recordedBy: request.recordedBy,
      restocked: request.restocked ?? false,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: refunds.id });

  const refundedCents = order.refundedCents + request.amountCents;
  const paymentStatus = outcome.fullyRefunded ? "refunded" : "partially_refunded";
  const moved = await tx
    .update(orders)
    .set({ refundedCents, paymentStatus, updatedAt: now })
    .where(and(eq(orders.id, order.id), eq(orders.refundedCents, order.refundedCents)))
    .returning({ id: orders.id });
  if (affected(moved) === 0) {
    // Impossible under the row lock; if it ever happens, the refund must not stand.
    throw new PaymentError("NOT_REFUNDABLE", `Order ${order.id} changed while it was being refunded.`, request.paymentId);
  }

  return {
    refundId: row.id,
    orderId: order.id,
    providerRef: outcome.providerRef,
    method: outcome.method,
    fullyRefunded: outcome.fullyRefunded,
    refundedCents,
    paymentStatus,
  };
}
