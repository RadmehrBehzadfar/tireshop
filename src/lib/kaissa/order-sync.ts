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
 */

import { and, asc, eq, inArray, isNull, lte, or } from "drizzle-orm";

import { db, schema, type OrderStatus } from "@/db";
import { ORDER_TRANSITIONS } from "@/lib/admin/status";
import { paymentProvider, PaymentError } from "@/lib/payments";

import { fetchOrder, KaissaError, logKaissaFailure, postOrder } from "./client";
import {
  notifyCustomerOrderNotPlaced,
  notifyIntegrationAlert,
  notifyIntegrationFailure,
  notifyKaissaStatusChange,
  notifyOrderDelayed,
  notifyOrderExceptions,
  notifyOrderPaused,
  notifyOrderRefused,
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

/** Attempts inside one submit. The gap between runs does the long waiting. */
const RETRY_ATTEMPTS = 2;

export type SubmitOutcome =
  | { kind: "confirmed"; orderNumber: string; status: string; replay: boolean; errorExceptions: number }
  /** 422: Kaissa will not fill it. Voided. */
  | { kind: "refused"; userMessage: string; lines: UnfulfillableLine[] }
  /** 409: online selling is switched off. Voided. */
  | { kind: "paused"; userMessage: string }
  /** 400, 401, 413, another non-retryable 4xx, or a body we could not send. Voided, alert queued. */
  | { kind: "failed"; code: string; userMessage: string }
  /** 429, 5xx, timeout, network. Authorisation kept; the retry job owns it. */
  | { kind: "deferred"; code: string };

type KaissaOrderRow = typeof kaissaOrders.$inferSelect;

/* ────────────────────────────────────────────────────────────────────────────
   Small helpers
   ──────────────────────────────────────────────────────────────────────────*/

function rowById(id: number): KaissaOrderRow | undefined {
  return db.select().from(kaissaOrders).where(eq(kaissaOrders.id, id)).get();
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

/** Nothing about a payment may abort a Kaissa result we already have. */
async function capturePayment(row: KaissaOrderRow): Promise<string | null> {
  if (row.paymentId == null) return null;
  try {
    await paymentProvider().capture(row.paymentId);
    return null;
  } catch (error) {
    const message =
      error instanceof PaymentError ? `${error.code}: ${error.message}` : "The payment could not be captured.";
    console.error(`[kaissa] capture failed for ${row.externalOrderId}: ${message}`);
    await notifyIntegrationAlert({
      subject: `Payment not taken for web order ${row.kaissaOrderNumber ?? row.externalOrderId}`,
      text: [
        "Kaissa has this order, but the website could not take the payment for it.",
        "Take the money at the till, or release the customer.",
        "",
        `Reason: ${message}`,
      ].join("\n"),
      orderId: row.orderId,
      relatedRef: row.kaissaOrderNumber ?? row.externalOrderId,
      dedupeKey: `kaissa:capture-failed:${row.externalOrderId}`,
    });
    return message;
  }
}

async function voidPayment(row: KaissaOrderRow, reason: string): Promise<void> {
  if (row.paymentId == null) return;
  try {
    await paymentProvider().void(row.paymentId, reason);
  } catch (error) {
    const message = error instanceof PaymentError ? `${error.code}: ${error.message}` : String(error);
    console.error(`[kaissa] void failed for ${row.externalOrderId}: ${message}`);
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
  }
}

/**
 * Kaissa is not going to take this order, so the website's own order cannot be
 * left sitting there waiting to be confirmed (section 6.4 result table).
 *
 * It is cancelled exactly the way the checkout path cancels one — status
 * `cancelled`, `cancelled_at` stamped — and only from `pending`. Anything past
 * that means the money was taken for an order Kaissa confirmed, and no failure
 * arriving later unwinds it.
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
  const order = db
    .select({ id: orders.id, status: orders.status })
    .from(orders)
    .where(eq(orders.id, row.orderId))
    .get();
  if (!order) return;

  const status = order.status as OrderStatus;
  if (status !== "pending" && status !== "cancelled") {
    console.error(
      `[kaissa] ${row.externalOrderId} ended as ${failure.kind}, but website order ${order.id} is ` +
        `${status}; left alone`,
    );
    return;
  }

  if (status === "pending") {
    const at = Date.now();
    db.update(orders)
      .set({ status: "cancelled" satisfies OrderStatus, cancelledAt: at, updatedAt: at })
      .where(and(eq(orders.id, order.id), eq(orders.status, "pending")))
      .run();
  }

  if (!failure.tellCustomer) return;
  await notifyCustomerOrderNotPlaced(noticeFor(row), {
    kind: failure.kind,
    userMessage: failure.userMessage ?? null,
    heldCard: row.paymentId != null,
  });
}

/**
 * Claims the row for this attempt by bumping the counter, but only if nobody
 * else has moved it since it was read. Checkout and the retry job can both
 * reach for the same order; Kaissa's idempotency would cover a double send,
 * but one attempt at a time keeps the counter and the backoff honest.
 * Returns null when another worker got there first.
 */
function claimAttempt(row: KaissaOrderRow, now: number): KaissaOrderRow | null {
  const attempts = row.attempts + 1;
  const claimed = db
    .update(kaissaOrders)
    .set({
      attempts,
      firstAttemptAt: row.firstAttemptAt ?? now,
      updatedAt: now,
    })
    .where(
      and(
        eq(kaissaOrders.id, row.id),
        eq(kaissaOrders.state, "pending"),
        eq(kaissaOrders.attempts, row.attempts),
      ),
    )
    .run();
  if (claimed.changes !== 1) return null;
  return { ...row, attempts, firstAttemptAt: row.firstAttemptAt ?? now };
}

function recordFailure(
  row: KaissaOrderRow,
  state: "refused" | "failed" | "abandoned" | "pending",
  error: { code: string; status: number; requestId: string | null; userMessage: string },
  nextAttemptAt: number | null,
): void {
  const now = Date.now();
  db.update(kaissaOrders)
    .set({
      state,
      nextAttemptAt,
      lastErrorCode: error.code.slice(0, 64),
      lastHttpStatus: error.status,
      lastRequestId: error.requestId?.slice(0, 128) ?? null,
      lastUserMessage: error.userMessage.slice(0, 500),
      updatedAt: now,
    })
    .where(eq(kaissaOrders.id, row.id))
    .run();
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

/* ────────────────────────────────────────────────────────────────────────────
   Sending one order
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Sends the saved body for one pending row and applies the section 6.4 table.
 * Safe to call twice: a row that is no longer `pending` is reported, not resent.
 */
export async function submitKaissaOrder(
  kaissaOrderRowId: number,
  opts: { attempts: number },
): Promise<SubmitOutcome> {
  const loaded = rowById(kaissaOrderRowId);
  if (!loaded) throw new Error(`There is no kaissa_orders row ${kaissaOrderRowId}.`);
  if (loaded.state !== "pending") return settledOutcome(loaded);

  // An attempt has already been made and deferred, which means checkout told
  // the customer the order was received and being confirmed. Read before the
  // claim below bumps the counter.
  const promised = loaded.attempts > 0;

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
    recordFailure(loaded, "failed", failure, null);
    await notifyIntegrationFailure(noticeFor(loaded), failure);
    await failLocalOrder(loaded, { kind: "failed", tellCustomer: promised });
    console.error(`[kaissa] saved body unreadable for ${loaded.externalOrderId}`);
    return { kind: "failed", code: failure.code, userMessage: failure.userMessage };
  }

  const row = claimAttempt(loaded, Date.now());
  if (!row) {
    const fresh = rowById(kaissaOrderRowId);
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

    /* ── 429, 5xx, timeout, network: keep the hold, hand it to the retry job ── */
    if (error.retryable) {
      const nextAttemptAt = Date.now() + backoffMs(row.attempts, error.retryAfterSeconds);
      recordFailure(row, "pending", failure, nextAttemptAt);
      return { kind: "deferred", code: error.code };
    }

    /* ── 422: Kaissa will not fill it ── */
    if (error.status === 422) {
      const lines = unfulfillableLines(error.details);
      await voidPayment(row, `Kaissa refused the order: ${error.code}`);
      recordFailure(row, "refused", failure, null);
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
      recordFailure(row, "refused", failure, null);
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
    recordFailure(row, "failed", failure, null);
    await notifyIntegrationFailure(noticeFor(row), failure);
    await failLocalOrder(row, { kind: "failed", tellCustomer: promised });
    console.error(
      `[kaissa] order ${row.externalOrderId} rejected as a bug: code=${error.code} status=${error.status} ` +
        `requestId=${error.requestId ?? "none"}`,
    );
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

  db.update(kaissaOrders)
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
    .where(eq(kaissaOrders.id, row.id))
    .run();

  const captureProblem = await capturePayment(confirmed);
  markLocalOrderSent(confirmed, captureProblem === null);

  const errorExceptions = errorSeverityCount(exceptions);
  if (errorExceptions > 0) {
    await notifyOrderExceptions(noticeFor(confirmed), exceptions);
  }

  return {
    kind: "confirmed",
    orderNumber: confirmed.kaissaOrderNumber ?? "",
    status: confirmed.kaissaStatus ?? "received",
    replay: response.idempotent_replay === true || httpStatus === 200,
    errorExceptions,
  };
}

/** Links the website's order to Kaissa's, and records that the money was taken. */
function markLocalOrderSent(row: KaissaOrderRow, captured: boolean): void {
  const order = db
    .select({ id: orders.id, status: orders.status, paidAt: orders.paidAt })
    .from(orders)
    .where(eq(orders.id, row.orderId))
    .get();
  if (!order) return;

  const now = Date.now();
  const patch: Record<string, unknown> = {
    externalRef: row.kaissaOrderId,
    syncedAt: now,
    syncState: "synced",
    updatedAt: now,
  };
  if (captured && order.status === "pending") {
    patch.status = "paid" satisfies OrderStatus;
    patch.paidAt = order.paidAt ?? now;
  }
  db.update(orders).set(patch).where(eq(orders.id, order.id)).run();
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
  /** Shop and customer told the order is late. */
  escalated: number;
  /** Held too long to be safe; voided and given up on. */
  voidedForExpiry: number;
};

/**
 * One pass over the orders Kaissa has not confirmed. Resends what is due,
 * gives up on holds that are about to lapse, and tells the shop and the
 * customer once about anything that has been stuck for fifteen minutes.
 */
export async function retryPendingOrders(opts: { now?: number } = {}): Promise<RetryReport> {
  const now = opts.now ?? Date.now();
  const report: RetryReport = {
    attempted: 0,
    confirmed: 0,
    refused: 0,
    failed: 0,
    stillPending: 0,
    escalated: 0,
    voidedForExpiry: 0,
  };

  const due = db
    .select()
    .from(kaissaOrders)
    .where(
      and(
        eq(kaissaOrders.state, "pending"),
        or(isNull(kaissaOrders.nextAttemptAt), lte(kaissaOrders.nextAttemptAt, now)),
      ),
    )
    .orderBy(asc(kaissaOrders.nextAttemptAt), asc(kaissaOrders.id))
    .limit(RETRY_BATCH)
    .all();

  for (const row of due) {
    if (await abandonIfExpiring(row, now)) {
      report.voidedForExpiry += 1;
      continue;
    }

    report.attempted += 1;
    let outcome: SubmitOutcome;
    try {
      outcome = await submitKaissaOrder(row.id, { attempts: RETRY_ATTEMPTS });
    } catch (error) {
      logKaissaFailure(error, `retry ${row.externalOrderId}`);
      report.stillPending += 1;
      continue;
    }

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
    }
  }

  report.escalated = await escalateDelayed(now);
  return report;
}

/**
 * A hold that would lapse before the next attempt is worth nothing: release it
 * and stop, rather than capturing money later for an order Kaissa never took.
 */
async function abandonIfExpiring(row: KaissaOrderRow, now: number): Promise<boolean> {
  if (row.paymentId == null) return false;
  const payment = db
    .select({ state: payments.state, expiresAt: payments.expiresAt })
    .from(payments)
    .where(eq(payments.id, row.paymentId))
    .get();
  if (!payment || payment.state !== "authorised" || payment.expiresAt == null) return false;
  if (payment.expiresAt > now + EXPIRY_MARGIN_MS) return false;

  await voidPayment(row, "Kaissa never confirmed the order and the authorisation was about to lapse.");
  recordFailure(
    row,
    "abandoned",
    {
      code: "AUTHORISATION_EXPIRING",
      status: 0,
      requestId: null,
      userMessage: "The order was never confirmed and the payment hold was released.",
    },
    null,
  );
  await notifyIntegrationAlert({
    subject: `Web order ${row.externalOrderId} was given up on`,
    text: [
      "Kaissa never confirmed this order, and the hold on the customer's card was about to lapse,",
      "so the website released it. Nothing was charged and Kaissa does not have the order.",
      "",
      "If the customer still wants the tires, write the order up at the till.",
      `Attempts made: ${row.attempts}.`,
    ].join("\n"),
    orderId: row.orderId,
    relatedRef: row.externalOrderId,
    dedupeKey: `kaissa:abandoned:${row.externalOrderId}`,
  });
  // Giving up only ever happens to an order checkout deferred, so the customer
  // has been told it was received and is owed the ending.
  await failLocalOrder(row, { kind: "abandoned", tellCustomer: true });
  return true;
}

/** Fifteen minutes unconfirmed: the shop and the customer each hear once. */
async function escalateDelayed(now: number): Promise<number> {
  const stuck = db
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
    .limit(ESCALATION_BATCH)
    .all();

  let escalated = 0;
  for (const row of stuck) {
    // Stamped first: an outbox that refuses the second email must not make the
    // job try again on the next pass.
    db.update(kaissaOrders)
      .set({ delayNotifiedAt: now, updatedAt: Date.now() })
      .where(eq(kaissaOrders.id, row.id))
      .run();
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

/** Orders staff have not settled yet, oldest check first. */
export async function refreshOrderStatuses(opts: { now?: number } = {}): Promise<{
  checked: number;
  changed: number;
}> {
  const now = opts.now ?? Date.now();
  const open = db
    .select({ id: kaissaOrders.id })
    .from(kaissaOrders)
    .where(
      and(
        eq(kaissaOrders.state, "sent"),
        or(isNull(kaissaOrders.kaissaStatus), inArray(kaissaOrders.kaissaStatus, ["received", "accepted"])),
      ),
    )
    // SQLite sorts NULL first ascending, so an order never checked goes first.
    .orderBy(asc(kaissaOrders.statusCheckedAt), asc(kaissaOrders.id))
    .limit(STATUS_BATCH)
    .all();

  let checked = 0;
  let changed = 0;
  for (const { id } of open) {
    // The job runs every 10-15 minutes on a batch it chose oldest-check-first,
    // so the per-read age gate is not its limiter and must not skip its pass.
    const result = await refreshOrderStatus(id, now, { minAgeMs: 0 });
    checked += 1;
    if (result.changed) changed += 1;
  }
  return { checked, changed };
}

/**
 * Reads one order's status from Kaissa. Never throws: a page that shows an
 * order calls this, and Kaissa being down must not break that page.
 *
 * A status read inside `minAgeMs` of the last one answers from the row without
 * calling Kaissa, so refreshing an order page costs nothing from the key's
 * budget. Every caller gets that, which is why the gate lives here and not in
 * the page.
 */
export async function refreshOrderStatus(
  kaissaOrderRowId: number,
  at?: number,
  opts: { minAgeMs?: number } = {},
): Promise<{ status: string | null; changed: boolean }> {
  const row = rowById(kaissaOrderRowId);
  if (!row || row.state !== "sent") return { status: row?.kaissaStatus ?? null, changed: false };

  const now = at ?? Date.now();
  const minAgeMs = opts.minAgeMs ?? STATUS_MIN_AGE_MS;
  // A clock that has gone backwards reads as "checked a moment ago", which
  // errs towards not spending the budget.
  if (row.statusCheckedAt != null && now - row.statusCheckedAt < minAgeMs) {
    return { status: row.kaissaStatus, changed: false };
  }

  let lookup;
  try {
    lookup = await fetchOrder(row.externalOrderId, 2);
  } catch (error) {
    logKaissaFailure(error, `GET /orders ${row.externalOrderId}`);
    return { status: row.kaissaStatus, changed: false };
  }

  if (!lookup) {
    // 404 on an order Kaissa confirmed. Not something to act on automatically;
    // leave the row alone so it is checked again and stays visible in admin.
    console.error(`[kaissa] order ${row.externalOrderId} is confirmed here but 404 in Kaissa`);
    return { status: row.kaissaStatus, changed: false };
  }

  const status = String(lookup.order?.status ?? "").trim().toLowerCase() || null;
  const exceptions = Array.isArray(lookup.exceptions) ? lookup.exceptions : [];
  const changed = status !== null && status !== row.kaissaStatus;

  db.update(kaissaOrders)
    .set({
      kaissaStatus: status ?? row.kaissaStatus,
      statusCheckedAt: now,
      ...(exceptions.length > 0 ? { exceptions: JSON.stringify(exceptions) } : {}),
      updatedAt: Date.now(),
    })
    .where(eq(kaissaOrders.id, row.id))
    .run();

  if (!changed || status === null) return { status: status ?? row.kaissaStatus, changed: false };

  applyLocalStatus(row, status);

  if ((status === "cancelled" || status === "returned") && row.lastNotifiedStatus !== status) {
    db.update(kaissaOrders)
      .set({ lastNotifiedStatus: status, updatedAt: Date.now() })
      .where(eq(kaissaOrders.id, row.id))
      .run();
    // Never a refund: the shop is told, and a person decides (section 13).
    await notifyKaissaStatusChange({ ...noticeFor(row), orderNumber: row.kaissaOrderNumber }, status);
  }

  return { status, changed: true };
}

/**
 * Moves the website's own order, but only where the website's own rules allow
 * it. An illegal move is left alone: Kaissa's status is stored either way and
 * shown beside the order, which is the honest thing to do.
 */
function applyLocalStatus(row: KaissaOrderRow, kaissaStatus: string): void {
  const target = LOCAL_STATUS_FOR_KAISSA[kaissaStatus] ?? null;
  if (target === null) return;

  const order = db
    .select({ id: orders.id, status: orders.status })
    .from(orders)
    .where(eq(orders.id, row.orderId))
    .get();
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
  const patch: Record<string, unknown> = { status: target, updatedAt: now, syncedAt: now, syncState: "synced" };
  if (target === "fulfilled") patch.fulfilledAt = now;
  if (target === "cancelled") patch.cancelledAt = now;
  db.update(orders).set(patch).where(eq(orders.id, order.id)).run();
}
