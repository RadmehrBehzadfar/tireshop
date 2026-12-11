import "server-only";

/**
 * Handing web orders to Kaissa, and reading their status back (spec 6.4, 6.5).
 *
 * The rules that matter, all of them from the spec:
 *
 *  - The body is built once, at checkout, and saved. This module RESENDS the
 *    saved bytes. It never rebuilds a body and never generates a second
 *    external_order_id (hard rule 6): a resend with the same id gets Kaissa's
 *    idempotent replay instead of a duplicate order.
 *  - A payment is captured only after a 201, or a 200 replay (hard rule 11).
 *    Every refusal voids the authorisation instead.
 *  - 429, 5xx, a timeout and a dead socket are the only outcomes that keep the
 *    authorisation alive. The order stays `pending` and the retry job owns it.
 *  - The website cannot change an order's status in Kaissa. Staff do that
 *    there; this module only reads it, and never refunds on its own.
 *
 * And the rules this module adds, because the spec's flow has gaps a real
 * deployment falls into (P-018, P-024, P-097):
 *
 *  - Nothing is sent before its payment exists. Checkout saves the pending row
 *    FIRST (spec: "before any payment or Kaissa call") and only then
 *    authorises, so there is a window — seconds with a real processor, forever
 *    if the function is killed — where the row has no payment. A row in that
 *    window is never posted, never captured and never marked paid; a sweeper
 *    gives up on it once it is clearly dead.
 *  - A pay-in-store reservation is never sent at all. Kaissa has no way to say
 *    "not paid" on a web order (it never sees payment status, section 1), and
 *    a web order in Kaissa reads as paid online. The shop is emailed to write
 *    it up at the till instead; sending them automatically is an owner decision.
 *  - A success in an API major version the website does not know (hard rule
 *    10) is a hard error, but Kaissa probably HOLDS that order: nothing is
 *    voided, nothing cancelled, and a person is asked to look.
 *  - The scheduled job does the cheap, time-critical work first (give up on
 *    lapsing holds, sweep dead checkouts, send the 15-minute notices) and
 *    resends last, inside a wall-clock budget, so a hung Kaissa can never
 *    starve the escalation that exists for exactly that outage.
 */

import { and, asc, eq, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";

import { affected, db, schema, type OrderStatus } from "@/db";
import { ORDER_TRANSITIONS } from "@/lib/admin/status";
import { capturePaymentById, PaymentError, paymentProvider, voidPaymentById } from "@/lib/payments";
import { log } from "@/lib/platform/log";
import { cancelOrderSideEffects } from "@/lib/admin/order-effects";

import { fetchOrder, KaissaError, logKaissaFailure, postOrder } from "./client";
import {
  notifyApiVersionMismatch,
  notifyCustomerOrderNotPlaced,
  notifyIntegrationAlert,
  notifyIntegrationFailure,
  notifyKaissaStatusChange,
  notifyOrderDelayed,
  notifyOrderExceptions,
  notifyOrderPaused,
  notifyOrderRefused,
  notifyPayInStoreOrderHeld,
  queueOrderConfirmation,
  type OrderFailureKind,
  type OrderNotice,
} from "./notify";
import type { CreateOrderRequest, OrderException, UnfulfillableLine } from "./types";

const { kaissaOrders, orders, payments } = schema;

/**
 * Waits between attempts, by attempt number. Retries run for days, not
 * seconds: the authorisation lives a week and Kaissa being down for an hour
 * must not lose an order. A Retry-After longer than the step wins.
 */
const BACKOFF_MS = [60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000, 3_600_000] as const;

/** Section 6.4: still unconfirmed after fifteen minutes, tell the shop and the customer. */
export const DELAY_ESCALATION_MS = 15 * 60_000;

/**
 * A pending row with no payment this long after it was written belongs to a
 * checkout that died between saving the row and recording the authorisation.
 * Far longer than any checkout runs (its function limit is a minute).
 */
export const AUTHORISATION_STALE_MS = 15 * 60_000;

/**
 * Void this long before the authorisation lapses. It is the longest backoff
 * step plus an hour, so a hold is never carried into an attempt that could
 * only fail at capture.
 */
const EXPIRY_MARGIN_MS = 2 * 60 * 60_000;

/**
 * How stale a stored status has to be before a read goes to Kaissa (section
 * 6.5: read the status when the customer opens their order page, and stay
 * inside the rate limit). The key gets 120 requests a minute for the whole
 * site — the catalogue and every checkout included — so a customer sitting on
 * the confirmation page pressing refresh answers from the row instead. The
 * scheduled job passes `minAgeMs: 0`: its cadence is its own.
 */
const STATUS_MIN_AGE_MS = 60_000;

/** Per run, to stay far inside the key's 120 requests a minute. */
const RETRY_BATCH = 20;
const STATUS_BATCH = 30;
const ESCALATION_BATCH = 50;
const SWEEP_BATCH = 20;

/**
 * One attempt per row inside the scheduled job (P-024). The gap between runs
 * does the long waiting; a second in-run attempt only doubled the worst case
 * (10 s timeout each) that a hung Kaissa costs every row.
 */
const JOB_ATTEMPTS = 1;

/**
 * The single-send lease. A worker that claims a row for a POST marks it
 * `IN_FLIGHT` until now + this, and no other worker can claim it (or give it
 * up) while the mark stands. Longer than any function that sends: checkout's
 * and the retry job's limits are both a minute, and the slowest POST (two
 * attempts, 10 s timeout each, plus a wait) is about 22 s. A worker killed
 * mid-POST leaves the mark behind; it simply lapses and the row is due again.
 */
const IN_FLIGHT_LEASE_MS = 90_000;
/** lastErrorCode while a POST is in flight. Every outcome overwrites it. */
const IN_FLIGHT_CODE = "IN_FLIGHT";

/**
 * A never-attempted row younger than this belongs to the checkout that wrote
 * it, which is about to send it itself with the customer watching. The retry
 * job leaves it alone, so the customer gets checkout's own answer rather than
 * "received, being confirmed". Longer than checkout's one-minute limit.
 */
const FRESH_ROW_GRACE_MS = 90_000;

/** Kaissa deferring this many rows in a row means it is down or throttling: stop the pass. */
const STOP_AFTER_CONSECUTIVE_DEFERRALS = 3;
/** The same for status reads. */
const STOP_AFTER_CONSECUTIVE_READ_FAILURES = 2;

export type SubmitOutcome =
  | { kind: "confirmed"; orderNumber: string; status: string; replay: boolean; errorExceptions: number }
  /** 422: Kaissa will not fill it. Voided. */
  | { kind: "refused"; userMessage: string; lines: UnfulfillableLine[] }
  /** 409: online selling is switched off. Voided. */
  | { kind: "paused"; userMessage: string }
  /** 400, 401, 413, another non-retryable 4xx, a body we could not send, or a dead payment. Voided, alert queued. */
  | { kind: "failed"; code: string; userMessage: string }
  /** 429, 5xx, timeout, network. Authorisation kept; the retry job owns it. */
  | { kind: "deferred"; code: string }
  /**
   * Not sent, on purpose. PAY_IN_STORE: a reservation paid at the counter,
   * which Kaissa cannot represent — the shop has been emailed to write it up.
   * PAYMENT_NOT_READY: the row has no usable payment yet; nothing was posted.
   */
  | { kind: "held"; code: "PAY_IN_STORE" | "PAYMENT_NOT_READY"; userMessage: string }
  /**
   * Kaissa answered success in an API version the website does not know.
   * Kaissa probably HOLDS the order: nothing was voided or cancelled, the
   * shop was asked to check, and the customer must not be told it failed.
   */
  | { kind: "unconfirmed"; code: "API_MAJOR_MISMATCH"; userMessage: string };

type KaissaOrderRow = typeof kaissaOrders.$inferSelect;

/* ────────────────────────────────────────────────────────────────────────────
   Small helpers
   ──────────────────────────────────────────────────────────────────────────*/

async function rowById(id: number): Promise<KaissaOrderRow | undefined> {
  const [row] = await db.select().from(kaissaOrders).where(eq(kaissaOrders.id, id)).limit(1);
  return row;
}

function noticeFor(row: KaissaOrderRow): OrderNotice {
  return {
    orderId: row.orderId,
    externalOrderId: row.externalOrderId,
    orderNumber: row.kaissaOrderNumber,
  };
}

function backoffMs(attempts: number, retryAfterSeconds: number): number {
  const step = BACKOFF_MS[Math.min(Math.max(attempts, 1), BACKOFF_MS.length) - 1];
  return Math.max(step, Math.round(retryAfterSeconds * 1000));
}

function errorSeverityCount(exceptions: OrderException[]): number {
  return exceptions.filter((exception) => String(exception?.severity ?? "").toLowerCase() === "error").length;
}

function unfulfillableLines(details: Record<string, unknown> | undefined): UnfulfillableLine[] {
  const lines = details?.lines;
  if (!Array.isArray(lines)) return [];
  return lines
    .filter((line): line is Record<string, unknown> => typeof line === "object" && line !== null)
    .map((line) => ({
      sku: typeof line.sku === "string" ? line.sku : "",
      reason: line.reason === "insufficient_stock" ? "insufficient_stock" : "unknown_sku",
      ...(typeof line.requested === "number" ? { requested: line.requested } : {}),
      ...(typeof line.available === "number" ? { available: line.available } : {}),
    }));
}

function paymentMessage(error: unknown): string {
  return error instanceof PaymentError ? `${error.code}: ${error.message}` : "The payment provider failed.";
}

/* ────────────────────────────────────────────────────────────────────────────
   Is this order allowed to go to Kaissa yet?
   ──────────────────────────────────────────────────────────────────────────*/

type Readiness =
  | { kind: "ready" }
  /** A reservation paid at the counter. Never sent (see the module comment). */
  | { kind: "pay_in_store" }
  /** No payment row yet: checkout is authorising, or died doing so. */
  | { kind: "authorising" }
  /** The payment exists and can never be captured: voided, failed or refunded. */
  | { kind: "unusable"; state: string };

/**
 * Whether checkout, as configured, places a hold at all. Pay in store does not
 * (no payments row, no paymentId), so under it a row without a payment is a
 * reservation, never a checkout mid-authorisation — and must never be swept
 * up as a dead one. A provider that cannot be built counts as "no hold": the
 * answer that never cancels an order.
 */
function checkoutHoldsFunds(): boolean {
  try {
    return paymentProvider().holdsFunds;
  } catch {
    return false;
  }
}

async function paymentReadiness(row: KaissaOrderRow): Promise<Readiness> {
  const [order] = await db
    .select({ paymentMethod: orders.paymentMethod })
    .from(orders)
    .where(eq(orders.id, row.orderId))
    .limit(1);
  if (order?.paymentMethod === "pay_in_store") return { kind: "pay_in_store" };
  if (row.paymentId == null) {
    return order?.paymentMethod == null && !checkoutHoldsFunds() ? { kind: "pay_in_store" } : { kind: "authorising" };
  }

  const [payment] = await db
    .select({ provider: payments.provider, state: payments.state })
    .from(payments)
    .where(eq(payments.id, row.paymentId))
    .limit(1);
  if (!payment) return { kind: "authorising" };
  if (payment.provider === "in_store") return { kind: "pay_in_store" };
  // `captured` covers a zero-amount order (settled at authorise) and a
  // provider that can only charge first (spec 6.4, "cannot authorise first").
  if (payment.state === "authorised" || payment.state === "captured") return { kind: "ready" };
  return { kind: "unusable", state: payment.state };
}

/* ────────────────────────────────────────────────────────────────────────────
   Money
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Takes the money for an order Kaissa now holds. Returns null when it was
 * taken, or the problem when it was not — including when there is no payment
 * at all, which used to return null and let the order be marked paid with
 * nothing captured (P-018). Nothing about a payment may abort a Kaissa result
 * we already have, so a failure is an alert, not a throw.
 */
async function capturePayment(row: KaissaOrderRow): Promise<string | null> {
  let problem: string;
  if (row.paymentId == null) {
    problem = "NO_PAYMENT: the order reached Kaissa without a payment record.";
  } else {
    try {
      await capturePaymentById(row.paymentId);
      return null;
    } catch (error) {
      problem = paymentMessage(error);
    }
  }

  log.error("kaissa.capture_failed", undefined, {
    orderId: row.orderId,
    externalOrderId: row.externalOrderId,
    paymentId: row.paymentId ?? undefined,
    reason: problem.split(":")[0],
  });
  await notifyIntegrationAlert({
    subject: `Payment not taken for web order ${row.kaissaOrderNumber ?? row.externalOrderId}`,
    text: [
      "Kaissa has this order, but the website could not take the payment for it.",
      "Take the money at the till and record it with Mark paid on the order in the website's",
      "admin (the owner's login), or release the customer.",
      "",
      `Reason: ${problem}`,
    ].join("\n"),
    orderId: row.orderId,
    relatedRef: row.kaissaOrderNumber ?? row.externalOrderId,
    dedupeKey: `kaissa:capture-failed:${row.externalOrderId}`,
  });
  return problem;
}

async function voidPayment(row: KaissaOrderRow, reason: string): Promise<void> {
  if (row.paymentId == null) return;
  try {
    await voidPaymentById(row.paymentId, reason);
  } catch (error) {
    const message = paymentMessage(error);
    log.error("kaissa.void_failed", undefined, {
      orderId: row.orderId,
      externalOrderId: row.externalOrderId,
      paymentId: row.paymentId,
      reason: message.split(":")[0],
    });
    await notifyIntegrationAlert({
      subject: `Authorisation not released for web order ${row.externalOrderId}`,
      text: [
        "Kaissa did not take this order, and the website could not release the hold on the card.",
        "Check the payment by hand so the customer is not left holding an authorisation.",
        "",
        `Reason: ${message}`,
      ].join("\n"),
      orderId: row.orderId,
      relatedRef: row.externalOrderId,
      dedupeKey: `kaissa:void-failed:${row.externalOrderId}`,
    });
    return;
  }
  await markOrderVoided(row.orderId, row.paymentId);
}

/**
 * The order's money column follows the payment: a released hold reads
 * `voided`. Only from `authorised`, and only if the payment really is voided —
 * a zero-amount order was settled, not held, and "voiding" it changes nothing.
 */
async function markOrderVoided(orderId: number, paymentId: number): Promise<void> {
  await db
    .update(orders)
    .set({ paymentStatus: "voided", updatedAt: Date.now() })
    .where(
      and(
        eq(orders.id, orderId),
        eq(orders.paymentStatus, "authorised"),
        sql`exists (select 1 from ${payments} where ${payments.id} = ${paymentId} and ${payments.state} = 'voided')`,
      ),
    );
}

/* ────────────────────────────────────────────────────────────────────────────
   The website's own order
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Kaissa is not going to take this order, so the website's own order cannot be
 * left sitting there waiting to be confirmed (section 6.4 result table).
 *
 * It is cancelled exactly the way the checkout path cancels one — status
 * `cancelled`, `cancelled_at` stamped — and only from `pending`, in one
 * conditional UPDATE. Anything past pending means the money was taken for an
 * order Kaissa confirmed, and no failure arriving later unwinds it.
 *
 * The promotion uses the order took are given back in the same transaction
 * as the cancel (P-036): an order that never happened must not keep a
 * first-order code spent, or hold a place under a limited code's cap.
 *
 * `tellCustomer` is false while the customer is standing at the checkout
 * watching the failure happen: they are shown it on screen, and the cart is put
 * back for them. It is true once checkout has deferred the order and told them
 * it was received, which is the case this whole path exists for. The outbox's
 * dedupe key makes it once, however many retry passes reach here.
 */
async function failLocalOrder(
  row: KaissaOrderRow,
  failure: { kind: OrderFailureKind; userMessage?: string | null; tellCustomer: boolean },
): Promise<void> {
  const at = Date.now();
  const cancelledHere = await db.transaction(async (tx) => {
    const cancelled = await tx
      .update(orders)
      .set({ status: "cancelled" satisfies OrderStatus, cancelledAt: at, updatedAt: at })
      .where(and(eq(orders.id, row.orderId), eq(orders.status, "pending")))
      .returning({ id: orders.id });
    if (affected(cancelled) === 0) return false;
    /* Since checkout books the bay, the rack and the coupon use when the order
       is committed, a Kaissa refusal has to hand all three back, in the same
       transaction that cancels the order (P-037). Stock is Kaissa's here. */
    await cancelOrderSideEffects(tx, row.orderId, at);
    return true;
  });

  if (!cancelledHere) {
    const [order] = await db
      .select({ status: orders.status })
      .from(orders)
      .where(eq(orders.id, row.orderId))
      .limit(1);
    if (!order) return;
    if (order.status !== "cancelled") {
      log.warn("kaissa.order_left_alone", {
        orderId: row.orderId,
        externalOrderId: row.externalOrderId,
        outcome: failure.kind,
        status: order.status,
      });
      return;
    }
  }

  if (!failure.tellCustomer) return;
  await notifyCustomerOrderNotPlaced(noticeFor(row), {
    kind: failure.kind,
    userMessage: failure.userMessage ?? null,
    heldCard: row.paymentId != null,
  });
}

/**
 * True in SQL when no POST for the row is in flight: it carries no live
 * IN_FLIGHT mark. A lapsed mark (a worker killed mid-POST) does not count.
 */
function notInFlight(now: number) {
  return or(
    isNull(kaissaOrders.lastErrorCode),
    ne(kaissaOrders.lastErrorCode, IN_FLIGHT_CODE),
    isNull(kaissaOrders.nextAttemptAt),
    lte(kaissaOrders.nextAttemptAt, now),
  );
}

/**
 * Claims the row for one POST: the single-send lock (P-018).
 *
 * Checkout and the retry job can both reach for the same order. Two
 * concurrent POSTs of one order can get different answers — the second one's
 * pre-flight sees the stock the first is taking and answers 422 — and the
 * loser would then void the hold and cancel an order Kaissa holds. So the
 * claim is a lease, not just a counter: it bumps `attempts` only if nobody
 * has moved the row since it was read AND no other POST is in flight, and it
 * marks the row IN_FLIGHT until now + IN_FLIGHT_LEASE_MS. Every outcome of
 * the POST overwrites the mark. Returns null when another worker holds it.
 */
async function claimAttempt(row: KaissaOrderRow, now: number): Promise<KaissaOrderRow | null> {
  const attempts = row.attempts + 1;
  const leaseUntil = now + IN_FLIGHT_LEASE_MS;
  const claimed = await db
    .update(kaissaOrders)
    .set({
      attempts,
      firstAttemptAt: row.firstAttemptAt ?? now,
      nextAttemptAt: leaseUntil,
      lastErrorCode: IN_FLIGHT_CODE,
      updatedAt: now,
    })
    .where(
      and(
        eq(kaissaOrders.id, row.id),
        eq(kaissaOrders.state, "pending"),
        eq(kaissaOrders.attempts, row.attempts),
        notInFlight(now),
      ),
    )
    .returning({ id: kaissaOrders.id });
  if (affected(claimed) !== 1) return null;
  return {
    ...row,
    attempts,
    firstAttemptAt: row.firstAttemptAt ?? now,
    nextAttemptAt: leaseUntil,
    lastErrorCode: IN_FLIGHT_CODE,
  };
}

/**
 * Records a failed or deferred attempt. Only ever moves a row that is still
 * `pending`: a second worker whose POST failed must never drag an order
 * another worker has just confirmed back into the retry queue.
 *
 * `unlessInFlight` is for giving up on a row from OUTSIDE a POST (abandonRow):
 * it refuses while another worker's POST is in flight, because that POST may
 * yet be confirmed and its hold must still be there to capture.
 */
async function recordFailure(
  row: KaissaOrderRow,
  state: "refused" | "failed" | "abandoned" | "pending",
  error: { code: string; status: number; requestId: string | null; userMessage: string },
  nextAttemptAt: number | null,
  options: { unlessInFlight?: boolean } = {},
): Promise<boolean> {
  const now = Date.now();
  const moved = await db
    .update(kaissaOrders)
    .set({
      state,
      nextAttemptAt,
      lastErrorCode: error.code.slice(0, 64),
      lastHttpStatus: error.status,
      lastRequestId: error.requestId?.slice(0, 128) ?? null,
      lastUserMessage: error.userMessage.slice(0, 500),
      updatedAt: now,
    })
    .where(
      and(
        eq(kaissaOrders.id, row.id),
        eq(kaissaOrders.state, "pending"),
        options.unlessInFlight ? notInFlight(now) : undefined,
      ),
    )
    .returning({ id: kaissaOrders.id });
  return affected(moved) === 1;
}

/** The outcome a row already in a settled state stands for, without calling Kaissa again. */
function settledOutcome(row: KaissaOrderRow): SubmitOutcome {
  switch (row.state) {
    case "sent":
      return {
        kind: "confirmed",
        orderNumber: row.kaissaOrderNumber ?? "",
        status: row.kaissaStatus ?? "received",
        replay: true,
        errorExceptions: errorSeverityCount(parseExceptions(row.exceptions)),
      };
    case "refused":
      return row.lastHttpStatus === 409
        ? { kind: "paused", userMessage: row.lastUserMessage ?? "Online ordering is paused." }
        : {
            kind: "refused",
            userMessage: row.lastUserMessage ?? "Kaissa could not fill this order.",
            lines: [],
          };
    default:
      if (row.lastErrorCode === "API_MAJOR_MISMATCH") {
        return {
          kind: "unconfirmed",
          code: "API_MAJOR_MISMATCH",
          userMessage: row.lastUserMessage ?? "Your order is being checked by the shop.",
        };
      }
      return {
        kind: "failed",
        code: row.lastErrorCode ?? "UNKNOWN",
        userMessage: row.lastUserMessage ?? "This order was not sent to Kaissa.",
      };
  }
}

function parseExceptions(value: string | null): OrderException[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as OrderException[]) : [];
  } catch {
    return [];
  }
}

/**
 * Gives up on a pending row without sending it: claim, void, cancel, tell.
 *
 * The row is moved out of `pending` FIRST, and only while no POST for it is
 * in flight (claimAttempt's lease). Once it is `abandoned` no worker can
 * claim it for a send; and a worker that had already claimed it has finished
 * its POST, so the hold is never voided under an order that a concurrent
 * attempt is at that moment getting confirmed. A row in flight is left for
 * the next pass (false), which finds it settled or free.
 */
async function abandonRow(
  row: KaissaOrderRow,
  failure: { code: string; userMessage: string; voidReason: string },
  alert: { subject: string; text: string[] },
  tellCustomer: boolean,
): Promise<boolean> {
  const moved = await recordFailure(
    row,
    "abandoned",
    { code: failure.code, status: 0, requestId: null, userMessage: failure.userMessage },
    null,
    { unlessInFlight: true },
  );
  // Another worker settled it first (sent it, or gave up already), or its POST
  // is in flight: its outcome stands.
  if (!moved) return false;
  await voidPayment(row, failure.voidReason);
  const block = alert.text.join("\n");
  await notifyIntegrationAlert({
    subject: alert.subject,
    text: block,
    orderId: row.orderId,
    relatedRef: row.externalOrderId,
    dedupeKey: `kaissa:abandoned:${row.externalOrderId}`,
  });
  await failLocalOrder(row, { kind: "abandoned", tellCustomer });
  return true;
}

/** What a pay-in-store row carries once the shop has been told, so no pass looks at it again. */
const PAY_IN_STORE_CODE = "PAY_IN_STORE";

/**
 * A pay-in-store reservation is not sent (see the module comment). The shop
 * is emailed once to write it up at the till, and the row is marked so the
 * retry job's pass over unsent reservations skips it from then on. It stays
 * `pending`: nothing about it has failed, and admin shows the code beside it.
 */
async function holdPayInStore(row: KaissaOrderRow): Promise<void> {
  if (row.lastErrorCode === PAY_IN_STORE_CODE) return;
  await notifyPayInStoreOrderHeld(noticeFor(row));
  await db
    .update(kaissaOrders)
    .set({
      lastErrorCode: PAY_IN_STORE_CODE,
      lastUserMessage: "Pay in store: not sent to Kaissa. Write it up at the till.",
      updatedAt: Date.now(),
    })
    .where(and(eq(kaissaOrders.id, row.id), eq(kaissaOrders.state, "pending")));
}

/* ────────────────────────────────────────────────────────────────────────────
   Sending one order
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Sends the saved body for one pending row and applies the section 6.4 table.
 * Safe to call twice: a row that is no longer `pending` is reported, not resent.
 *
 * Refuses to send — without a request — a row whose payment does not exist
 * yet or cannot be captured, and a pay-in-store reservation (see the module
 * comment and SubmitOutcome's `held`).
 *
 * Only one POST per row is ever in flight (claimAttempt); a caller that finds
 * one running gets `deferred` IN_FLIGHT without a request.
 *
 * `origin` says who is waiting on the answer. "checkout" (the default): the
 * customer sees this outcome on screen, so a failure on a first attempt is
 * not also emailed. "job": nobody is watching, so any failure is emailed to
 * the customer — including on a first attempt, which the job only makes for a
 * row whose checkout died after recording the payment, or lost a race and
 * told the customer "received": either way they are owed the ending.
 */
export async function submitKaissaOrder(
  kaissaOrderRowId: number,
  opts: { attempts: number; origin?: "checkout" | "job" },
): Promise<SubmitOutcome> {
  const loaded = await rowById(kaissaOrderRowId);
  if (!loaded) throw new Error(`There is no kaissa_orders row ${kaissaOrderRowId}.`);
  if (loaded.state !== "pending") return settledOutcome(loaded);

  // An attempt has already been made and deferred, which means checkout told
  // the customer the order was received and being confirmed; or this is the
  // retry job, which nobody is watching. Read before the claim below bumps
  // the counter.
  const promised = loaded.attempts > 0 || opts.origin === "job";

  const readiness = await paymentReadiness(loaded);
  if (readiness.kind === "pay_in_store") {
    await holdPayInStore(loaded);
    return {
      kind: "held",
      code: "PAY_IN_STORE",
      userMessage: "Your order is reserved. You pay at the shop, and the shop will confirm it with you.",
    };
  }
  if (readiness.kind === "authorising") {
    return {
      kind: "held",
      code: "PAYMENT_NOT_READY",
      userMessage: "The payment for this order is not ready yet.",
    };
  }
  if (readiness.kind === "unusable") {
    await abandonRow(
      loaded,
      {
        code: "PAYMENT_UNUSABLE",
        userMessage: "The payment for this order can no longer be taken.",
        voidReason: "The payment could no longer be captured.",
      },
      {
        subject: `Web order ${loaded.externalOrderId} was given up on`,
        text: [
          `The payment for this order is ${readiness.state}, so it can never be taken, and the order`,
          "was not sent to Kaissa. Nothing was charged and Kaissa does not have the order.",
          "",
          "If the customer still wants the tires, write the order up at the till.",
        ],
      },
      promised,
    );
    return { kind: "failed", code: "PAYMENT_UNUSABLE", userMessage: "The payment for this order could not be taken." };
  }

  let body: CreateOrderRequest;
  try {
    const parsed: unknown = JSON.parse(loaded.requestBody);
    if (typeof parsed !== "object" || parsed === null) throw new Error("not an object");
    body = parsed as CreateOrderRequest;
  } catch {
    // The saved body is the one thing that must always be resendable; if it is
    // not, no retry can ever succeed.
    const failure = {
      code: "SAVED_BODY_UNREADABLE",
      status: 0,
      requestId: null,
      userMessage: "The saved order could not be read.",
    };
    await voidPayment(loaded, "The saved Kaissa order body could not be read.");
    await recordFailure(loaded, "failed", failure, null);
    await notifyIntegrationFailure(noticeFor(loaded), failure);
    await failLocalOrder(loaded, { kind: "failed", tellCustomer: promised });
    log.error("kaissa.saved_body_unreadable", undefined, {
      orderId: loaded.orderId,
      externalOrderId: loaded.externalOrderId,
    });
    return { kind: "failed", code: failure.code, userMessage: failure.userMessage };
  }

  const row = await claimAttempt(loaded, Date.now());
  if (!row) {
    const fresh = await rowById(kaissaOrderRowId);
    if (fresh && fresh.state !== "pending") return settledOutcome(fresh);
    return { kind: "deferred", code: "IN_FLIGHT" };
  }

  let httpStatus: number;
  let response: Awaited<ReturnType<typeof postOrder>>["response"];
  try {
    ({ httpStatus, response } = await postOrder(body, opts.attempts));
  } catch (err) {
    logKaissaFailure(err, `POST /orders ${row.externalOrderId}`);
    const error =
      err instanceof KaissaError
        ? err
        : new KaissaError(0, "UNKNOWN", "We could not reach the shop system.", null);
    const failure = {
      code: error.code,
      status: error.status,
      requestId: error.requestId,
      userMessage: error.userMessage,
    };

    /* ── A success in an API version we do not know (P-097) ──
       Checked before `retryable`: the client marks an unreadable 2xx from
       POST /orders as retryable, because the order may exist. For this one
       it almost certainly does, so resending until the hold is about to lapse
       and then voiding it — telling everyone there is no order — is the worst
       possible answer. Stop, keep the hold, keep the order, ask a person. */
    if (error.code === "API_MAJOR_MISMATCH") {
      const apiVersion = typeof error.details?.api_version === "string" ? error.details.api_version : null;
      await recordFailure(row, "failed", failure, null);
      const [payment] =
        row.paymentId == null
          ? []
          : await db
              .select({ expiresAt: payments.expiresAt })
              .from(payments)
              .where(eq(payments.id, row.paymentId))
              .limit(1);
      await notifyApiVersionMismatch(noticeFor(row), {
        apiVersion,
        requestId: error.requestId,
        holdLapsesAt: payment?.expiresAt ?? null,
      });
      log.error("kaissa.api_major_mismatch", undefined, {
        orderId: row.orderId,
        externalOrderId: row.externalOrderId,
        apiVersion: apiVersion ?? "missing",
        requestId: error.requestId ?? undefined,
      });
      return {
        kind: "unconfirmed",
        code: "API_MAJOR_MISMATCH",
        userMessage: "We have your order and the shop is checking it. You have not been charged yet.",
      };
    }

    /* ── 429, 5xx, timeout, network: keep the hold, hand it to the retry job ── */
    if (error.retryable) {
      const nextAttemptAt = Date.now() + backoffMs(row.attempts, error.retryAfterSeconds);
      await recordFailure(row, "pending", failure, nextAttemptAt);
      return { kind: "deferred", code: error.code };
    }

    /* ── 422: Kaissa will not fill it ── */
    if (error.status === 422) {
      const lines = unfulfillableLines(error.details);
      await voidPayment(row, `Kaissa refused the order: ${error.code}`);
      await recordFailure(row, "refused", failure, null);
      await notifyOrderRefused(noticeFor(row), error.userMessage, lines);
      await failLocalOrder(row, {
        kind: "refused",
        userMessage: error.userMessage,
        tellCustomer: promised,
      });
      return { kind: "refused", userMessage: error.userMessage, lines };
    }

    /* ── 409: online selling switched off mid-request ── */
    if (error.status === 409) {
      await voidPayment(row, "Online ordering is switched off in Kaissa.");
      await recordFailure(row, "refused", failure, null);
      await notifyOrderPaused(noticeFor(row), error.userMessage);
      await failLocalOrder(row, {
        kind: "paused",
        userMessage: error.userMessage,
        tellCustomer: promised,
      });
      return { kind: "paused", userMessage: error.userMessage };
    }

    /* ── 400, 401, 413 and every other non-retryable 4xx: our bug, or the key ── */
    await voidPayment(row, `Kaissa rejected the request: ${error.code}`);
    await recordFailure(row, "failed", failure, null);
    await notifyIntegrationFailure(noticeFor(row), failure);
    await failLocalOrder(row, { kind: "failed", tellCustomer: promised });
    log.error("kaissa.order_rejected", undefined, {
      orderId: row.orderId,
      externalOrderId: row.externalOrderId,
      code: error.code,
      status: error.status,
      requestId: error.requestId ?? undefined,
    });
    return { kind: "failed", code: error.code, userMessage: error.userMessage };
  }

  /* ── 201, or 200 with idempotent_replay: Kaissa holds the order ── */
  const order = response.order;
  const exceptions = Array.isArray(response.exceptions) ? response.exceptions : [];
  const now = Date.now();
  const confirmed: KaissaOrderRow = {
    ...row,
    state: "sent",
    kaissaOrderId: String(order.id ?? "").slice(0, 80) || null,
    kaissaOrderNumber: String(order.order_number ?? "").slice(0, 80) || null,
    kaissaStatus: String(order.status ?? "received").slice(0, 40),
  };

  // Unconditional on purpose: Kaissa holding the order is the truth, whatever
  // another worker recorded in the meantime.
  await db
    .update(kaissaOrders)
    .set({
      state: "sent",
      nextAttemptAt: null,
      kaissaOrderId: confirmed.kaissaOrderId,
      kaissaOrderNumber: confirmed.kaissaOrderNumber,
      kaissaStatus: confirmed.kaissaStatus,
      exceptions: exceptions.length > 0 ? JSON.stringify(exceptions) : null,
      idempotentReplay: response.idempotent_replay === true || httpStatus === 200,
      statusCheckedAt: now,
      lastErrorCode: null,
      lastHttpStatus: httpStatus,
      lastRequestId: typeof response.requestId === "string" ? response.requestId.slice(0, 128) : null,
      lastUserMessage: null,
      updatedAt: now,
    })
    .where(eq(kaissaOrders.id, row.id));

  const captureProblem = await capturePayment(confirmed);
  await markLocalOrderSent(confirmed, captureProblem === null);

  const errorExceptions = errorSeverityCount(exceptions);
  if (errorExceptions > 0) {
    await notifyOrderExceptions(noticeFor(confirmed), exceptions);
  }
  // The customer's written copy, once the money is actually taken. A failed
  // capture leaves it to the shop, who has been told to settle at the till.
  if (captureProblem === null) {
    await queueOrderConfirmation(confirmed.orderId);
  }

  return {
    kind: "confirmed",
    orderNumber: confirmed.kaissaOrderNumber ?? "",
    status: confirmed.kaissaStatus ?? "received",
    replay: response.idempotent_replay === true || httpStatus === 200,
    errorExceptions,
  };
}

/**
 * Links the website's order to Kaissa's and, only when the money was actually
 * taken, records it paid. The status move is conditional on `pending`, so a
 * replay after staff have moved the order on changes nothing.
 */
async function markLocalOrderSent(row: KaissaOrderRow, captured: boolean): Promise<void> {
  const now = Date.now();
  await db
    .update(orders)
    .set({ externalRef: row.kaissaOrderId, syncedAt: now, syncState: "synced", updatedAt: now })
    .where(eq(orders.id, row.orderId));
  if (!captured) return;
  await db
    .update(orders)
    .set({
      status: "paid" satisfies OrderStatus,
      paymentStatus: "paid",
      paidAt: sql`coalesce(${orders.paidAt}, ${now})`,
      updatedAt: now,
    })
    .where(and(eq(orders.id, row.orderId), eq(orders.status, "pending")));
}

/* ────────────────────────────────────────────────────────────────────────────
   The retry job
   ──────────────────────────────────────────────────────────────────────────*/

export type RetryReport = {
  attempted: number;
  confirmed: number;
  /** Kaissa declined: 422 or 409. The authorisation was voided. */
  refused: number;
  /** A bug or a bad key: 400, 401, 413, another non-retryable 4xx. */
  failed: number;
  stillPending: number;
  /** Not sent on purpose: pay in store, or no usable payment yet. */
  held: number;
  /** Kaissa answered in an unknown API version; a person has to check. */
  unconfirmed: number;
  /** Shop and customer told the order is late. */
  escalated: number;
  /** Held too long to be safe; voided and given up on. */
  voidedForExpiry: number;
  /** Checkouts that died before recording their payment; given up on. */
  abandonedIncomplete: number;
  /** True when the pass stopped early: out of time, or Kaissa deferring everything. */
  stoppedEarly: boolean;
};

/**
 * One pass over the orders Kaissa has not confirmed.
 *
 * In order of what must never be starved (P-024):
 *   1. give up on holds about to lapse, before a capture could fail on them;
 *   2. give up on checkouts that died before recording a payment (P-018);
 *   3. tell the shop and the customer about anything stuck fifteen minutes;
 *   4. resend what is due, one attempt each, until `deadline`.
 *
 * `deadline` is a wall-clock ms instant after which no further row is taken;
 * the row in flight still finishes (at most one request timeout).
 */
export async function retryPendingOrders(opts: { now?: number; deadline?: number } = {}): Promise<RetryReport> {
  const now = opts.now ?? Date.now();
  const deadline = opts.deadline ?? Number.POSITIVE_INFINITY;
  const report: RetryReport = {
    attempted: 0,
    confirmed: 0,
    refused: 0,
    failed: 0,
    stillPending: 0,
    held: 0,
    unconfirmed: 0,
    escalated: 0,
    voidedForExpiry: 0,
    abandonedIncomplete: 0,
    stoppedEarly: false,
  };

  report.voidedForExpiry = await abandonExpiringHolds(now);
  report.abandonedIncomplete = await sweepIncompleteCheckouts(now);
  report.held += await flagPayInStoreReservations();
  report.escalated = await escalateDelayed(now);

  /* Due: pending, a payment row exists, and the backoff has passed. A row
     with no payment is checkout's, mid-authorisation, and is not ours to
     send; a pay-in-store reservation is never sent (see the module comment).
     A never-attempted row inside FRESH_ROW_GRACE_MS is checkout's too: it is
     about to send it with the customer watching. A row with a POST in flight
     carries nextAttemptAt = its lease end, so it is not due either (and
     claimAttempt would refuse it anyway). */
  const due = await db
    .select({ id: kaissaOrders.id, externalOrderId: kaissaOrders.externalOrderId })
    .from(kaissaOrders)
    .innerJoin(payments, eq(payments.id, kaissaOrders.paymentId))
    .innerJoin(orders, eq(orders.id, kaissaOrders.orderId))
    .where(
      and(
        eq(kaissaOrders.state, "pending"),
        isNotNull(kaissaOrders.paymentId),
        or(isNull(kaissaOrders.nextAttemptAt), lte(kaissaOrders.nextAttemptAt, now)),
        or(ne(kaissaOrders.attempts, 0), lte(kaissaOrders.createdAt, now - FRESH_ROW_GRACE_MS)),
        ne(payments.provider, "in_store"),
        or(isNull(orders.paymentMethod), ne(orders.paymentMethod, "pay_in_store")),
      ),
    )
    // Never-attempted rows (null) first: those are the ones a customer is waiting on.
    .orderBy(sql`${kaissaOrders.nextAttemptAt} asc nulls first`, asc(kaissaOrders.id))
    .limit(RETRY_BATCH);

  let consecutiveDeferrals = 0;
  for (const { id, externalOrderId } of due) {
    if (Date.now() >= deadline) {
      report.stoppedEarly = true;
      break;
    }
    if (consecutiveDeferrals >= STOP_AFTER_CONSECUTIVE_DEFERRALS) {
      // Kaissa is down or throttling us. The rest wait for the next run rather
      // than each spending a timeout and the key's budget to learn the same.
      report.stoppedEarly = true;
      break;
    }

    report.attempted += 1;
    let outcome: SubmitOutcome;
    try {
      outcome = await submitKaissaOrder(id, { attempts: JOB_ATTEMPTS, origin: "job" });
    } catch (error) {
      log.error("kaissa.retry_row_failed", error, { kaissaOrderId: id, externalOrderId });
      report.stillPending += 1;
      continue;
    }

    // Another worker's POST in flight says nothing about Kaissa's health.
    if (outcome.kind === "deferred" && outcome.code === "IN_FLIGHT") {
      report.stillPending += 1;
      continue;
    }
    consecutiveDeferrals = outcome.kind === "deferred" ? consecutiveDeferrals + 1 : 0;
    switch (outcome.kind) {
      case "confirmed":
        report.confirmed += 1;
        break;
      // Both mean Kaissa declined and the hold was released; neither is a bug.
      case "refused":
      case "paused":
        report.refused += 1;
        break;
      case "failed":
        report.failed += 1;
        break;
      case "deferred":
        report.stillPending += 1;
        break;
      case "held":
        report.held += 1;
        break;
      case "unconfirmed":
        report.unconfirmed += 1;
        break;
    }
  }

  return report;
}

/**
 * A hold that would lapse before the next attempt is worth nothing: release it
 * and stop, rather than capturing money later for an order Kaissa never took.
 */
async function abandonExpiringHolds(now: number): Promise<number> {
  const expiring = await db
    .select({ id: kaissaOrders.id })
    .from(kaissaOrders)
    .innerJoin(payments, eq(payments.id, kaissaOrders.paymentId))
    .where(
      and(
        eq(kaissaOrders.state, "pending"),
        eq(payments.state, "authorised"),
        isNotNull(payments.expiresAt),
        lte(payments.expiresAt, now + EXPIRY_MARGIN_MS),
      ),
    )
    .orderBy(asc(payments.expiresAt), asc(kaissaOrders.id))
    .limit(SWEEP_BATCH);

  let abandoned = 0;
  for (const { id } of expiring) {
    const row = await rowById(id);
    if (!row || row.state !== "pending") continue;
    const gaveUp = await abandonRow(
      row,
      {
        code: "AUTHORISATION_EXPIRING",
        userMessage: "The order was never confirmed and the payment hold was released.",
        voidReason: "Kaissa never confirmed the order and the authorisation was about to lapse.",
      },
      {
        subject: `Web order ${row.externalOrderId} was given up on`,
        text: [
          "Kaissa never confirmed this order, and the hold on the customer's card was about to lapse,",
          "so the website released it. Nothing was charged and Kaissa does not have the order.",
          "",
          "If the customer still wants the tires, write the order up at the till.",
          `Attempts made: ${row.attempts}.`,
        ],
      },
      // Giving up only ever happens to an order checkout deferred, so the
      // customer has been told it was received and is owed the ending.
      true,
    );
    if (gaveUp) abandoned += 1;
  }
  return abandoned;
}

/**
 * Checkouts that saved their pending row and then died before the payment was
 * recorded against it (P-018): the function was killed, or the authorisation
 * threw somewhere nothing caught it. The row can never be sent — there is no
 * payment to capture — so it is given up on: any hold the checkout did manage
 * to place is found by order and released, the website's order is cancelled,
 * and the shop is told. The customer is not emailed: checkout never told them
 * the order was received, and what they saw was an error.
 */
async function sweepIncompleteCheckouts(now: number): Promise<number> {
  const stale = await db
    .select({ id: kaissaOrders.id })
    .from(kaissaOrders)
    .innerJoin(orders, eq(orders.id, kaissaOrders.orderId))
    .where(
      and(
        eq(kaissaOrders.state, "pending"),
        isNull(kaissaOrders.paymentId),
        eq(kaissaOrders.attempts, 0),
        lte(kaissaOrders.createdAt, now - AUTHORISATION_STALE_MS),
        or(isNull(orders.paymentMethod), ne(orders.paymentMethod, "pay_in_store")),
        or(isNull(kaissaOrders.lastErrorCode), ne(kaissaOrders.lastErrorCode, PAY_IN_STORE_CODE)),
      ),
    )
    .orderBy(asc(kaissaOrders.id))
    .limit(SWEEP_BATCH);

  let swept = 0;
  for (const { id } of stale) {
    const row = await rowById(id);
    if (!row || row.state !== "pending" || row.paymentId != null) continue;
    // A reservation paid at the counter has no payment by design; it is not a
    // dead checkout (flagPayInStoreReservations tells the shop about it).
    if ((await paymentReadiness(row)).kind !== "authorising") continue;

    // Any hold the dead checkout placed is on this order, recorded nowhere else.
    const holds = await db
      .select({ id: payments.id })
      .from(payments)
      .where(and(eq(payments.orderId, row.orderId), eq(payments.state, "authorised")));
    const gaveUp = await abandonRow(
      row,
      {
        code: "AUTHORISATION_INCOMPLETE",
        userMessage: "The checkout did not finish, so the order was not sent.",
        voidReason: "The checkout never finished recording this payment.",
      },
      {
        subject: `Web order ${row.externalOrderId} did not finish checking out`,
        text: [
          "A checkout for this order stopped part-way, before the payment was recorded against it.",
          "It was never sent to Kaissa. The website has cancelled its copy of the order and released",
          holds.length > 0 ? "the hold it had placed on the customer's card." : "nothing, because no hold had been placed.",
          "",
          "The customer saw an error at the checkout and has not been emailed. If they call, they",
          "can order again, or write it up at the till.",
        ],
      },
      false,
    );
    if (!gaveUp) continue;
    // Released only once the row is ours: nothing can send it any more.
    for (const hold of holds) {
      await voidPayment({ ...row, paymentId: hold.id }, "The checkout never finished recording this payment.");
    }
    swept += 1;
  }
  return swept;
}

/**
 * Pay-in-store reservations the shop has not been told about yet — checkout
 * saved the row but did not hand it to submitKaissaOrder, or died first. Each
 * is told once (holdPayInStore marks it), whatever path created it.
 */
async function flagPayInStoreReservations(): Promise<number> {
  const unflagged = await db
    .select({ id: kaissaOrders.id })
    .from(kaissaOrders)
    .innerJoin(orders, eq(orders.id, kaissaOrders.orderId))
    .where(
      and(
        eq(kaissaOrders.state, "pending"),
        isNull(kaissaOrders.paymentId),
        or(isNull(kaissaOrders.lastErrorCode), ne(kaissaOrders.lastErrorCode, PAY_IN_STORE_CODE)),
        checkoutHoldsFunds() ? eq(orders.paymentMethod, "pay_in_store") : undefined,
      ),
    )
    .orderBy(asc(kaissaOrders.id))
    .limit(SWEEP_BATCH);

  let flagged = 0;
  for (const { id } of unflagged) {
    const row = await rowById(id);
    if (!row || row.state !== "pending" || row.paymentId != null) continue;
    if ((await paymentReadiness(row)).kind !== "pay_in_store") continue;
    await holdPayInStore(row);
    flagged += 1;
  }
  return flagged;
}

/** Fifteen minutes unconfirmed: the shop and the customer each hear once. */
async function escalateDelayed(now: number): Promise<number> {
  const stuck = await db
    .select()
    .from(kaissaOrders)
    .where(
      and(
        eq(kaissaOrders.state, "pending"),
        isNull(kaissaOrders.delayNotifiedAt),
        lte(kaissaOrders.firstAttemptAt, now - DELAY_ESCALATION_MS),
      ),
    )
    .orderBy(asc(kaissaOrders.id))
    .limit(ESCALATION_BATCH);

  let escalated = 0;
  for (const row of stuck) {
    // Stamped first, and only by the run that wins the stamp: an outbox that
    // refuses the second email must not make the job try again on the next
    // pass, and two overlapping runs must not both write.
    const stamped = await db
      .update(kaissaOrders)
      .set({ delayNotifiedAt: now, updatedAt: Date.now() })
      .where(and(eq(kaissaOrders.id, row.id), isNull(kaissaOrders.delayNotifiedAt)))
      .returning({ id: kaissaOrders.id });
    if (affected(stamped) === 0) continue;
    await notifyOrderDelayed(noticeFor(row), { sinceMs: row.firstAttemptAt ?? now, nowMs: now });
    escalated += 1;
  }
  return escalated;
}

/* ────────────────────────────────────────────────────────────────────────────
   Reading the status back
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Kaissa's five statuses against the website's own. Only the settled ones move
 * the website's order: `received` and `accepted` are stages inside the shop,
 * and a `returned` order is not a refund — someone here decides that
 * (spec section 6.5 and the client's decision in section 13).
 */
const LOCAL_STATUS_FOR_KAISSA: Record<string, OrderStatus | null> = {
  received: null,
  accepted: null,
  fulfilled: "fulfilled",
  cancelled: "cancelled",
  returned: null,
};

export type StatusRefreshReport = {
  checked: number;
  changed: number;
  /** Reads Kaissa did not answer. */
  unreachable: number;
  stoppedEarly: boolean;
};

/**
 * Orders staff have not settled yet, oldest check first. `deadline` stops the
 * pass taking further rows; two failed reads in a row stop it too, since the
 * rest would only spend the key's budget learning Kaissa is down.
 */
export async function refreshOrderStatuses(
  opts: { now?: number; deadline?: number; attempts?: number } = {},
): Promise<StatusRefreshReport> {
  const now = opts.now ?? Date.now();
  const deadline = opts.deadline ?? Number.POSITIVE_INFINITY;
  const open = await db
    .select({ id: kaissaOrders.id })
    .from(kaissaOrders)
    .where(
      and(
        eq(kaissaOrders.state, "sent"),
        or(isNull(kaissaOrders.kaissaStatus), inArray(kaissaOrders.kaissaStatus, ["received", "accepted"])),
      ),
    )
    // An order never checked goes first. Postgres sorts NULL last ascending
    // unless told otherwise (SQLite did the opposite, silently).
    .orderBy(sql`${kaissaOrders.statusCheckedAt} asc nulls first`, asc(kaissaOrders.id))
    .limit(STATUS_BATCH);

  const report: StatusRefreshReport = { checked: 0, changed: 0, unreachable: 0, stoppedEarly: false };
  let consecutiveFailures = 0;
  for (const { id } of open) {
    if (Date.now() >= deadline || consecutiveFailures >= STOP_AFTER_CONSECUTIVE_READ_FAILURES) {
      report.stoppedEarly = true;
      break;
    }
    // The job runs on its own schedule on a batch it chose oldest-check-first,
    // so the per-read age gate is not its limiter and must not skip its pass.
    const result = await refreshOrderStatus(id, now, { minAgeMs: 0, attempts: opts.attempts });
    report.checked += 1;
    if (result.changed) report.changed += 1;
    if (!result.reached) {
      report.unreachable += 1;
      consecutiveFailures += 1;
    } else {
      consecutiveFailures = 0;
    }
  }
  return report;
}

/**
 * Reads one order's status from Kaissa. Never throws: a page that shows an
 * order calls this, and Kaissa being down must not break that page.
 *
 * A status read inside `minAgeMs` of the last one answers from the row without
 * calling Kaissa, so refreshing an order page costs nothing from the key's
 * budget. Every caller gets that, which is why the gate lives here and not in
 * the page.
 *
 * `reached` is false when Kaissa was asked and did not answer usefully.
 */
export async function refreshOrderStatus(
  kaissaOrderRowId: number,
  at?: number,
  opts: { minAgeMs?: number; attempts?: number } = {},
): Promise<{ status: string | null; changed: boolean; reached: boolean }> {
  let row: KaissaOrderRow | undefined;
  try {
    row = await rowById(kaissaOrderRowId);
  } catch (error) {
    log.error("kaissa.status_row_read_failed", error, { kaissaOrderId: kaissaOrderRowId });
    return { status: null, changed: false, reached: true };
  }
  if (!row || row.state !== "sent") return { status: row?.kaissaStatus ?? null, changed: false, reached: true };

  const now = at ?? Date.now();
  const minAgeMs = opts.minAgeMs ?? STATUS_MIN_AGE_MS;
  // A clock that has gone backwards reads as "checked a moment ago", which
  // errs towards not spending the budget.
  if (row.statusCheckedAt != null && now - row.statusCheckedAt < minAgeMs) {
    return { status: row.kaissaStatus, changed: false, reached: true };
  }

  let lookup;
  try {
    lookup = await fetchOrder(row.externalOrderId, opts.attempts ?? 2);
  } catch (error) {
    logKaissaFailure(error, `GET /orders ${row.externalOrderId}`);
    return { status: row.kaissaStatus, changed: false, reached: false };
  }

  if (!lookup) {
    // 404 on an order Kaissa confirmed. Not something to act on automatically;
    // leave the row alone so it is checked again and stays visible in admin.
    log.error("kaissa.confirmed_order_missing", undefined, {
      orderId: row.orderId,
      externalOrderId: row.externalOrderId,
    });
    return { status: row.kaissaStatus, changed: false, reached: true };
  }

  try {
    return await applyLookup(row, now, lookup);
  } catch (error) {
    log.error("kaissa.status_apply_failed", error, { orderId: row.orderId, externalOrderId: row.externalOrderId });
    return { status: row.kaissaStatus, changed: false, reached: true };
  }
}

async function applyLookup(
  row: KaissaOrderRow,
  now: number,
  lookup: NonNullable<Awaited<ReturnType<typeof fetchOrder>>>,
): Promise<{ status: string | null; changed: boolean; reached: boolean }> {
  const status = String(lookup.order?.status ?? "").trim().toLowerCase().slice(0, 40) || null;
  const exceptions = Array.isArray(lookup.exceptions) ? lookup.exceptions : [];
  const changed = status !== null && status !== row.kaissaStatus;

  await db
    .update(kaissaOrders)
    .set({
      kaissaStatus: status ?? row.kaissaStatus,
      statusCheckedAt: now,
      ...(exceptions.length > 0 ? { exceptions: JSON.stringify(exceptions) } : {}),
      updatedAt: Date.now(),
    })
    .where(eq(kaissaOrders.id, row.id));

  if (!changed || status === null) return { status: status ?? row.kaissaStatus, changed: false, reached: true };

  await applyLocalStatus(row, status);

  if (status === "cancelled" || status === "returned") {
    // Claimed with a conditional stamp, so two readers of the same change
    // (the job and a customer's page view) send one email between them.
    const claimed = await db
      .update(kaissaOrders)
      .set({ lastNotifiedStatus: status, updatedAt: Date.now() })
      .where(
        and(
          eq(kaissaOrders.id, row.id),
          or(isNull(kaissaOrders.lastNotifiedStatus), ne(kaissaOrders.lastNotifiedStatus, status)),
        ),
      )
      .returning({ id: kaissaOrders.id });
    if (affected(claimed) === 1) {
      // Never a refund: the shop is told, and a person decides (section 13).
      await notifyKaissaStatusChange({ ...noticeFor(row), orderNumber: row.kaissaOrderNumber }, status);
    }
  }

  return { status, changed: true, reached: true };
}

/**
 * Moves the website's own order, but only where the website's own rules allow
 * it. An illegal move is left alone: Kaissa's status is stored either way and
 * shown beside the order, which is the honest thing to do. The write is
 * conditional on the status it was decided from, so a staff edit landing in
 * between is never overwritten.
 *
 * A cancellation gives back the order's promotion uses in the same
 * transaction, as every other cancel does. It does NOT refund: money taken
 * for an order Kaissa now shows cancelled stays taken until the owner refunds
 * it from the admin (refunds are owner-only, spec section 13); the shop is
 * emailed and the order is flagged, so it is not missed.
 */
async function applyLocalStatus(row: KaissaOrderRow, kaissaStatus: string): Promise<void> {
  const target = LOCAL_STATUS_FOR_KAISSA[kaissaStatus] ?? null;
  if (target === null) return;

  const [order] = await db
    .select({ id: orders.id, status: orders.status })
    .from(orders)
    .where(eq(orders.id, row.orderId))
    .limit(1);
  if (!order) return;

  const current = order.status as OrderStatus;
  if (current === target) return;
  // Someone here already settled this order. Kaissa does not reopen it.
  if (current === "cancelled" || current === "refunded") return;
  // A cancellation in Kaissa is a fact about the shop's day rather than a move
  // at the counter, so it lands from any unsettled state; anything else has to
  // be a move the website's own rules allow.
  if (target !== "cancelled" && !(ORDER_TRANSITIONS[current] ?? []).includes(target)) return;

  const now = Date.now();
  await db.transaction(async (tx) => {
    const moved = await tx
      .update(orders)
      .set({
        status: target,
        updatedAt: now,
        syncedAt: now,
        syncState: "synced",
        ...(target === "fulfilled" ? { fulfilledAt: now } : {}),
        ...(target === "cancelled" ? { cancelledAt: now } : {}),
      })
      .where(and(eq(orders.id, order.id), eq(orders.status, current)))
      .returning({ id: orders.id });
    if (target === "cancelled" && affected(moved) === 1) await cancelOrderSideEffects(tx, order.id, now);
  });
}
