/**
 * src/lib/kaissa/order-sync.ts — every row of the spec's section 6.4 table.
 *
 * Nothing here touches the network or a real database: Kaissa is an injected
 * fetch (setKaissaFetchForTests) and the database is the shared Postgres
 * harness (src/test) — the real migrated schema in memory, emptied before
 * every test.
 *
 * What these tests are really guarding:
 *   - a payment is captured only after a 201 or a 200 replay, never otherwise;
 *   - a retry sends the SAME bytes and the SAME external_order_id;
 *   - a retryable failure keeps the authorisation, everything else releases it;
 *   - the shop and the customer are told once, not once per run.
 */

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

import "../../../test/setup.mjs";
import { rowOf as tableRow, rowsOf, setupTestDatabase } from "../../../test/index.mjs";

/* ── the shared Postgres harness, and the environment Kaissa mode reads ──── */

process.env.SALES_MODE = "kaissa";
process.env.KAISSA_STOREFRONT_URL = "http://127.0.0.1:54321/functions/v1/storefront-api";
process.env.KAISSA_STOREFRONT_KEY = "test-key-all-scopes";
process.env.SHOP_NOTIFY_EMAIL = "shop@example.test";
/* These tests are about card holds: authorise, then capture or void. The
   launch provider (pay in store) places none, so the card stand-in is chosen
   explicitly — it is refused in production, never here. */
process.env.PAYMENT_PROVIDER = "simulated";

setupTestDatabase();

const { eq } = await import("drizzle-orm");
const { db, kaissaOrders, orders, payments, emailOutbox } = await import("@/db");
const { setKaissaFetchForTests, setKaissaSleepForTests } = await import("@/lib/kaissa/client");
const { paymentProvider } = await import("@/lib/payments");
const {
  submitKaissaOrder,
  retryPendingOrders,
  refreshOrderStatus,
  refreshOrderStatuses,
  DELAY_ESCALATION_MS,
  AUTHORISATION_STALE_MS,
} = await import("@/lib/kaissa/order-sync");

/* ── Kaissa, faked ───────────────────────────────────────────────────────── */

/** Every request the code made, so a retry can be proved byte-identical. */
let sent = [];
/** Replies, taken in order; the last one repeats once the queue runs dry. */
let replies = [];

function envelope(extra) {
  return { success: true, requestId: "req-test", api_version: "1.0.0", deprecated_after: null, ...extra };
}

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-request-id": "req-test", ...headers },
  });
}

function orderPayload({ status = "received", number = "OC-WEB-web-FH-TEST-1", externalId = "web-FH-TEST-1" } = {}) {
  return {
    id: "kaissa-order-1",
    external_order_id: externalId,
    order_number: number,
    status,
    currency: "CAD",
    subtotal: 905.84,
    shipping_total: 0,
    tax_total: 117.76,
    grand_total: 1023.6,
    channel_reported_total: 1023.6,
    customer_name: "Sarah Brown",
    customer_email: "sarah@example.test",
    placed_at: "2026-09-12T14:05:00.000Z",
    accepted_at: null,
    fulfilled_at: null,
    cancelled_at: null,
    returned_at: null,
    created_at: "2026-09-12T14:05:00.000Z",
    updated_at: "2026-09-12T14:05:00.000Z",
    online_order_lines: [],
  };
}

function created({ exceptions = [], status = "received" } = {}) {
  return jsonResponse(
    201,
    envelope({ channel: "web", idempotent_replay: false, order: orderPayload({ status }), exceptions }),
  );
}

function replayed({ exceptions = [], status = "accepted" } = {}) {
  return jsonResponse(
    200,
    envelope({ channel: "web", idempotent_replay: true, order: orderPayload({ status }), exceptions }),
  );
}

function lookup({ status = "accepted", exceptions = [] } = {}) {
  return jsonResponse(200, envelope({ channel: "web", order: orderPayload({ status }), exceptions }));
}

function failure(status, code, { userMessage = "Something went wrong.", details, retryAfter } = {}) {
  return jsonResponse(
    status,
    {
      success: false,
      error: {
        success: false,
        class: `${code.split("_")[0]}_`,
        code,
        message: "for the logs",
        userMessage,
        requestId: "req-test",
        timestamp: new Date().toISOString(),
        ...(details ? { details } : {}),
      },
    },
    retryAfter ? { "retry-after": String(retryAfter) } : {},
  );
}

/** A fetch that never reaches a socket: the client turns this into NETWORK. */
const DEAD_SOCKET = Symbol("dead socket");

before(() => {
  setKaissaSleepForTests(async () => {});
  setKaissaFetchForTests(async (url, init) => {
    sent.push({ url: String(url), method: init?.method ?? "GET", body: init?.body ?? null });
    const next = replies.length > 1 ? replies.shift() : replies[0];
    if (next === undefined) throw new Error(`the fake Kaissa had no reply for ${String(url)}`);
    if (next === DEAD_SOCKET) throw new TypeError("fetch failed");
    // Cloned, never handed over: a reply left at the head of the queue can be
    // read again by the client's own retry.
    return typeof next === "function" ? next() : next.clone();
  });
});

after(() => {
  setKaissaFetchForTests(null);
  setKaissaSleepForTests(null);
});

beforeEach(() => {
  sent = [];
  replies = [];
});

/* ── fixtures ────────────────────────────────────────────────────────────── */

const REQUEST_BODY = {
  external_order_id: "web-FH-TEST-1",
  placed_at: "2026-09-12T14:05:00.000Z",
  customer: { name: "Sarah Brown", email: "sarah@example.test" },
  lines: [{ sku: "TRC-W1-2256517", quantity: 4, unit_price: 226.46, description: "Tuesday 15 Sep, 09:00" }],
  shipping_total: 0,
  tax_total: 117.76,
  channel_total: 1023.6,
};

async function seed({
  reference = "FH-TEST-1",
  externalOrderId = "web-FH-TEST-1",
  status = "pending",
  attempts = 0,
  nextAttemptAt = null,
  firstAttemptAt = null,
  withPayment = true,
  body = REQUEST_BODY,
  // Past the retry job's fresh-row grace by default: a row checkout has just
  // written is checkout's to send, and the job leaves it alone (see the
  // "single send" tests below, which seed fresh rows on purpose).
  rowAgeMs = 5 * 60_000,
} = {}) {
  const now = Date.now();
  const [order] = await db
    .insert(orders)
    .values({
      reference,
      email: "sarah@example.test",
      name: "Sarah Brown",
      phone: "416-555-0134",
      status,
      fulfilment: "install",
      subtotalCents: 90584,
      taxCents: 11776,
      totalCents: 102360,
      placedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: orders.id });

  const payment = withPayment
    ? await paymentProvider().authorize({
        amountCents: 102360,
        orderId: order.id,
        orderReference: reference,
        customerEmail: "sarah@example.test",
      })
    : null;

  const [row] = await db
    .insert(kaissaOrders)
    .values({
      orderId: order.id,
      externalOrderId,
      requestBody: typeof body === "string" ? body : JSON.stringify(body),
      state: "pending",
      attempts,
      nextAttemptAt,
      firstAttemptAt,
      paymentId: payment?.paymentId ?? null,
      createdAt: now - rowAgeMs,
      updatedAt: now - rowAgeMs,
    })
    .returning({ id: kaissaOrders.id });

  return { orderId: order.id, rowId: row.id, paymentId: payment?.paymentId ?? null };
}

const rowOf = (id) => tableRow(kaissaOrders, id);
const paymentOf = (id) => tableRow(payments, id);
const orderOf = (id) => tableRow(orders, id);
const outbox = () => rowsOf(emailOutbox);
const outboxOf = async (kind) => (await outbox()).filter((email) => email.kind === kind);
const toCustomer = async () => (await outbox()).filter((email) => email.toAddress === "sarah@example.test");
const toShop = async () => (await outbox()).filter((email) => email.toAddress === "shop@example.test");

/** Backdates the last status check, standing in for time passing between reads. */
async function agedStatusCheck(rowId, ms) {
  await db
    .update(kaissaOrders)
    .set({ statusCheckedAt: Date.now() - ms })
    .where(eq(kaissaOrders.id, rowId));
}

/* ────────────────────────────────────────────────────────────────────────────
   201 and the 200 replay
   ──────────────────────────────────────────────────────────────────────────*/

test("201 captures the payment, marks the order sent and keeps Kaissa's order number", async () => {
  const { rowId, paymentId, orderId } = await seed();
  replies = [created()];

  const outcome = await submitKaissaOrder(rowId, { attempts: 2 });

  assert.equal(outcome.kind, "confirmed");
  assert.equal(outcome.orderNumber, "OC-WEB-web-FH-TEST-1");
  assert.equal(outcome.status, "received");
  assert.equal(outcome.replay, false);
  assert.equal(outcome.errorExceptions, 0);

  const row = await rowOf(rowId);
  assert.equal(row.state, "sent");
  assert.equal(row.kaissaOrderNumber, "OC-WEB-web-FH-TEST-1");
  assert.equal(row.kaissaOrderId, "kaissa-order-1");
  assert.equal(row.kaissaStatus, "received");
  assert.equal(row.attempts, 1);
  assert.equal(row.nextAttemptAt, null);
  assert.equal(row.lastErrorCode, null);

  assert.equal((await paymentOf(paymentId)).state, "captured");
  const order = await orderOf(orderId);
  assert.equal(order.status, "paid", "the money was taken, so the website's order is paid");
  assert.equal(order.paymentStatus, "paid");
  assert.ok(order.paidAt > 0);
  assert.equal(order.externalRef, "kaissa-order-1");
  assert.equal(order.syncState, "synced");

  /* Was "a clean order emails nobody": nothing ever sent the customer their
     written copy of the order (CPA s.39). Now exactly one email goes, the
     confirmation, to the customer — and nothing to the shop. */
  const emails = await outbox();
  assert.equal(emails.length, 1, "a clean order emails only its confirmation");
  assert.equal(emails[0].kind, "order_confirmation");
  assert.equal(emails[0].toAddress, "sarah@example.test");
  assert.equal(emails[0].orderId, orderId);
  assert.match(emails[0].bodyText, /Sarah Brown/, "the written copy names the customer in full");
  assert.match(emails[0].bodyText, /FH-TEST-1/);
});

test("a confirmation is queued once, however many paths confirm the order", async () => {
  const { rowId } = await seed();
  replies = [created()];
  await submitKaissaOrder(rowId, { attempts: 2 });
  // A stray second worker replays it: Kaissa answers 200, the order is confirmed again.
  await reopen(rowId, 1);
  replies = [replayed()];
  assert.equal((await submitKaissaOrder(rowId, { attempts: 2 })).kind, "confirmed");
  assert.equal((await outboxOf("order_confirmation")).length, 1);
});

test("P-018: a row with no payment is never posted, captured or marked paid", async () => {
  const { rowId, orderId } = await seed({ withPayment: false });
  replies = [created()];

  const outcome = await submitKaissaOrder(rowId, { attempts: 2 });

  assert.equal(outcome.kind, "held");
  assert.equal(outcome.code, "PAYMENT_NOT_READY");
  assert.equal(sent.length, 0, "nothing reaches Kaissa before its payment exists");
  const row = await rowOf(rowId);
  assert.equal(row.state, "pending");
  assert.equal(row.attempts, 0);
  const order = await orderOf(orderId);
  assert.equal(order.status, "pending");
  assert.equal(order.paidAt, null);

  // The retry job does not pick it up either: it is checkout's, mid-authorisation.
  const report = await retryPendingOrders({ now: Date.now() });
  assert.equal(report.attempted, 0);
  assert.equal(sent.length, 0);
});

test("P-018: a checkout that died before recording its payment is swept after 15 minutes", async () => {
  const { rowId, orderId } = await seed({ withPayment: false });
  // The dead checkout did place a hold, but never wrote it onto the row.
  const hold = await paymentProvider().authorize({
    amountCents: 102360,
    orderId,
    orderReference: "FH-TEST-1",
    customerEmail: "sarah@example.test",
  });

  // Fresh: left alone.
  let report = await retryPendingOrders({ now: Date.now() });
  assert.equal(report.abandonedIncomplete, 0);
  assert.equal((await rowOf(rowId)).state, "pending");

  report = await retryPendingOrders({ now: Date.now() + AUTHORISATION_STALE_MS + 60_000 });
  assert.equal(report.abandonedIncomplete, 1);
  assert.equal(sent.length, 0);
  const row = await rowOf(rowId);
  assert.equal(row.state, "abandoned");
  assert.equal(row.lastErrorCode, "AUTHORISATION_INCOMPLETE");
  assert.equal((await paymentOf(hold.paymentId)).state, "voided", "the orphaned hold is released");
  assert.equal((await orderOf(orderId)).status, "cancelled");
  assert.equal((await toCustomer()).length, 0, "the customer saw the error at checkout; no email");
  assert.equal((await toShop()).filter((email) => email.kind === "integration_alert").length, 1);
});

test("P-018: a pay-in-store reservation is never sent to Kaissa; the shop is told once", async () => {
  const { rowId, orderId } = await seed({ withPayment: false });
  await db.update(orders).set({ paymentMethod: "pay_in_store" }).where(eq(orders.id, orderId));
  replies = [created()];

  const outcome = await submitKaissaOrder(rowId, { attempts: 2 });
  assert.equal(outcome.kind, "held");
  assert.equal(outcome.code, "PAY_IN_STORE");
  assert.equal(sent.length, 0);

  // Neither the retry pass nor the dead-checkout sweeper touches it, however old.
  const report = await retryPendingOrders({ now: Date.now() + 2 * AUTHORISATION_STALE_MS });
  assert.equal(report.attempted, 0);
  assert.equal(report.abandonedIncomplete, 0);
  assert.equal(sent.length, 0);
  assert.equal((await rowOf(rowId)).state, "pending");
  assert.equal((await rowOf(rowId)).lastErrorCode, "PAY_IN_STORE");
  assert.equal((await orderOf(orderId)).status, "pending", "a reservation is not cancelled");

  const shop = (await toShop()).filter((email) => email.kind === "integration_alert");
  assert.equal(shop.length, 1, "the shop is told once to write it up at the till");
  assert.match(shop[0].bodyText, /NOT been sent to Kaissa/);
  assert.match(shop[0].bodyText, /416-555-0134/);
});

test("P-018: under pay in store, a checkout's row without a payment is a reservation, never swept", async () => {
  process.env.PAYMENT_PROVIDER = "in_store";
  process.env.PAYMENT_MODE = "pay_in_store";
  try {
    const { rowId, orderId } = await seed({ withPayment: false });
    const report = await retryPendingOrders({ now: Date.now() + 2 * AUTHORISATION_STALE_MS });
    assert.equal(report.abandonedIncomplete, 0);
    assert.equal(report.held, 1, "flagged for the shop instead");
    assert.equal((await rowOf(rowId)).state, "pending");
    assert.equal((await orderOf(orderId)).status, "pending");
    assert.equal(sent.length, 0);
  } finally {
    process.env.PAYMENT_PROVIDER = "simulated";
    delete process.env.PAYMENT_MODE;
  }
});

test("P-018: a payment that can no longer be captured is given up on, not sent", async () => {
  const { rowId, orderId, paymentId } = await deferredOrder();
  await paymentProvider().void(paymentId, "released elsewhere");
  replies = [created()];

  const report = await retryPendingOrders({ now: Date.now() });

  assert.equal(report.failed, 1);
  assert.equal(sent.length, 0);
  assert.equal((await rowOf(rowId)).state, "abandoned");
  assert.equal((await rowOf(rowId)).lastErrorCode, "PAYMENT_UNUSABLE");
  assert.equal((await orderOf(orderId)).status, "cancelled");
  assert.equal((await outboxOf("customer_order_not_placed")).length, 1, "they were told it was received");
});

test("P-097: success in an unknown API major version is a hard stop that keeps the hold and the order", async () => {
  const { rowId, orderId, paymentId } = await deferredOrder();
  replies = [
    jsonResponse(
      201,
      envelope({ api_version: "2.0.0", channel: "web", idempotent_replay: false, order: orderPayload(), exceptions: [] }),
    ),
  ];

  const report = await retryPendingOrders({ now: Date.now() });

  assert.equal(report.unconfirmed, 1);
  assert.equal(sent.length, 1, "sent once, and not again");
  const row = await rowOf(rowId);
  assert.equal(row.state, "failed", "out of the retry queue");
  assert.equal(row.lastErrorCode, "API_MAJOR_MISMATCH");
  assert.equal((await paymentOf(paymentId)).state, "authorised", "Kaissa may hold the order: nothing is voided");
  assert.equal((await orderOf(orderId)).status, "pending", "and nothing is cancelled");
  assert.equal((await toCustomer()).length, 0, "the customer is not told it failed");
  const alerts = (await toShop()).filter((email) => email.kind === "integration_alert");
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].bodyText, /2\.0\.0/);
  assert.match(alerts[0].bodyText, /PROBABLY created the order/);

  // A later pass leaves it alone, and so does the settled-outcome path.
  replies = [created()];
  await retryPendingOrders({ now: Date.now() + 60 * 60_000 });
  assert.equal(sent.length, 1);
  assert.equal((await submitKaissaOrder(rowId, { attempts: 1 })).kind, "unconfirmed");
});

test("200 with idempotent_replay is treated as confirmed", async () => {
  const { rowId, paymentId } = await seed();
  replies = [replayed()];

  const outcome = await submitKaissaOrder(rowId, { attempts: 2 });

  assert.equal(outcome.kind, "confirmed");
  assert.equal(outcome.replay, true);
  assert.equal(outcome.status, "accepted");
  assert.equal((await rowOf(rowId)).idempotentReplay, true);
  assert.equal((await paymentOf(paymentId)).state, "captured");
});

test("a row that is already sent is reported, not sent again", async () => {
  const { rowId } = await seed();
  replies = [created()];
  await submitKaissaOrder(rowId, { attempts: 2 });
  assert.equal(sent.length, 1);

  const again = await submitKaissaOrder(rowId, { attempts: 2 });
  assert.equal(again.kind, "confirmed");
  assert.equal(sent.length, 1, "no second POST for an order Kaissa already holds");
  assert.equal((await rowOf(rowId)).attempts, 1);
});

test("an error-severity exception emails the shop once and the order still stands", async () => {
  const { rowId, paymentId } = await seed();
  replies = [
    created({
      exceptions: [
        {
          kind: "oversell",
          severity: "error",
          detail: "2 more sold than were on the shelf",
          context: {},
          status: "open",
          created_at: "2026-09-12T14:05:01.000Z",
        },
        {
          kind: "price_mismatch",
          severity: "warning",
          detail: "web price differs",
          context: {},
          status: "open",
          created_at: "2026-09-12T14:05:01.000Z",
        },
      ],
    }),
  ];

  const outcome = await submitKaissaOrder(rowId, { attempts: 2 });

  assert.equal(outcome.kind, "confirmed");
  assert.equal(outcome.errorExceptions, 1);
  assert.equal((await paymentOf(paymentId)).state, "captured", "an exception is not a refusal");

  const emails = await outboxOf("order_exception");
  assert.equal(emails.length, 1);
  assert.equal(emails[0].toAddress, "shop@example.test");
  assert.match(emails[0].bodyText, /oversell \(error\)/);
  assert.match(emails[0].bodyText, /416-555-0134/, "the phone number Kaissa does not store is in the email");
  assert.match(emails[0].bodyText, /Tire recycling fee charged in store/);

  assert.equal(JSON.parse((await rowOf(rowId)).exceptions).length, 2);
});

/* ────────────────────────────────────────────────────────────────────────────
   Kaissa refuses
   ──────────────────────────────────────────────────────────────────────────*/

test("422 voids the authorisation, never captures, and returns the unfulfillable lines", async () => {
  const { rowId, paymentId } = await seed();
  replies = [
    failure(422, "VAL_ORDER_UNFULFILLABLE", {
      userMessage: "We do not have enough of one of those tires.",
      details: {
        lines: [
          { sku: "TRC-W1-2256517", reason: "insufficient_stock", requested: 4, available: 2 },
          { sku: "GONE-1", reason: "unknown_sku" },
        ],
      },
    }),
  ];

  const outcome = await submitKaissaOrder(rowId, { attempts: 2 });

  assert.equal(outcome.kind, "refused");
  assert.equal(outcome.userMessage, "We do not have enough of one of those tires.");
  assert.deepEqual(outcome.lines, [
    { sku: "TRC-W1-2256517", reason: "insufficient_stock", requested: 4, available: 2 },
    { sku: "GONE-1", reason: "unknown_sku" },
  ]);

  const row = await rowOf(rowId);
  assert.equal(row.state, "refused");
  assert.equal(row.lastHttpStatus, 422);
  assert.equal(row.lastErrorCode, "VAL_ORDER_UNFULFILLABLE");
  assert.equal(row.nextAttemptAt, null);

  const payment = await paymentOf(paymentId);
  assert.equal(payment.state, "voided", "hard rule 11: never capture for an order Kaissa refused");
  assert.equal(payment.capturedAt, null);

  const emails = await outboxOf("order_refused");
  assert.equal(emails.length, 1);
  assert.match(emails[0].bodyText, /insufficient_stock, requested 4, available 2/);
});

test("409 voids and reports online ordering as paused", async () => {
  const { rowId, paymentId } = await seed();
  replies = [failure(409, "VAL_CHANNEL_INACTIVE", { userMessage: "Online ordering is paused." })];

  const outcome = await submitKaissaOrder(rowId, { attempts: 2 });

  assert.equal(outcome.kind, "paused");
  assert.equal(outcome.userMessage, "Online ordering is paused.");
  const row = await rowOf(rowId);
  assert.equal(row.state, "refused");
  assert.equal(row.lastHttpStatus, 409);
  assert.equal((await paymentOf(paymentId)).state, "voided");
  assert.equal((await outboxOf("order_refused")).length, 1);
});

for (const [status, code] of [
  [400, "VAL_ORDER_LINES"],
  [401, "AUTH_002"],
  [413, "VAL_SIZE"],
  [404, "NF_ROUTE"],
]) {
  test(`${status} ${code} voids, marks the order failed and alerts the developer`, async () => {
    const { rowId, paymentId } = await seed();
    replies = [failure(status, code, { userMessage: "Something went wrong. Please try again." })];

    const outcome = await submitKaissaOrder(rowId, { attempts: 2 });

    assert.equal(outcome.kind, "failed");
    assert.equal(outcome.code, code);
    const row = await rowOf(rowId);
    assert.equal(row.state, "failed");
    assert.equal(row.lastHttpStatus, status);
    assert.equal(row.nextAttemptAt, null);
    assert.equal((await paymentOf(paymentId)).state, "voided");

    const alerts = await outboxOf("integration_alert");
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].bodyText, new RegExp(code));
    assert.equal(sent.length, 1, "a non-retryable 4xx is never retried");
  });
}

test("a saved body that cannot be read fails the order instead of retrying forever", async () => {
  const { rowId, paymentId } = await seed({ body: "{ not json" });

  const outcome = await submitKaissaOrder(rowId, { attempts: 2 });

  assert.equal(outcome.kind, "failed");
  assert.equal(outcome.code, "SAVED_BODY_UNREADABLE");
  assert.equal((await rowOf(rowId)).state, "failed");
  assert.equal((await paymentOf(paymentId)).state, "voided");
  assert.equal(sent.length, 0, "nothing was sent");
  assert.equal((await outboxOf("integration_alert")).length, 1);
});

/* ────────────────────────────────────────────────────────────────────────────
   Kaissa cannot answer
   ──────────────────────────────────────────────────────────────────────────*/

test("429 keeps the authorisation and honours Retry-After", async () => {
  const { rowId, paymentId } = await seed();
  replies = [failure(429, "RATE_001", { userMessage: "Too many requests.", retryAfter: 900 })];

  const before = Date.now();
  const outcome = await submitKaissaOrder(rowId, { attempts: 1 });
  const after = Date.now();

  assert.equal(outcome.kind, "deferred");
  assert.equal(outcome.code, "RATE_001");

  const row = await rowOf(rowId);
  assert.equal(row.state, "pending", "the retry job still owns it");
  assert.equal(row.attempts, 1);
  assert.ok(row.firstAttemptAt >= before && row.firstAttemptAt <= after);
  assert.ok(
    row.nextAttemptAt >= before + 900_000 && row.nextAttemptAt <= after + 900_000,
    `Retry-After of 900s should push the next attempt out that far, got ${row.nextAttemptAt - before}ms`,
  );
  assert.equal((await paymentOf(paymentId)).state, "authorised", "the hold survives a retryable failure");
});

test("5xx defers with exponential backoff that grows each attempt", async () => {
  const { rowId } = await seed();
  replies = [failure(500, "SRV_001")];

  const first = Date.now();
  assert.equal((await submitKaissaOrder(rowId, { attempts: 1 })).kind, "deferred");
  const afterFirst = await rowOf(rowId);
  assert.equal(afterFirst.attempts, 1);
  assert.ok(afterFirst.nextAttemptAt - first >= 60_000 && afterFirst.nextAttemptAt - first < 70_000);

  // Put it back on the queue and fail again: the wait doubles.
  await db.update(kaissaOrders).set({ nextAttemptAt: null }).where(eq(kaissaOrders.id, rowId));
  const second = Date.now();
  assert.equal((await submitKaissaOrder(rowId, { attempts: 1 })).kind, "deferred");
  const afterSecond = await rowOf(rowId);
  assert.equal(afterSecond.attempts, 2);
  assert.ok(afterSecond.nextAttemptAt - second >= 120_000 && afterSecond.nextAttemptAt - second < 130_000);
});

test("a dead socket defers, the same as a 5xx", async () => {
  const { rowId, paymentId } = await seed();
  replies = [DEAD_SOCKET];

  const outcome = await submitKaissaOrder(rowId, { attempts: 1 });

  assert.equal(outcome.kind, "deferred");
  assert.equal(outcome.code, "NETWORK");
  assert.equal((await rowOf(rowId)).state, "pending");
  assert.equal((await paymentOf(paymentId)).state, "authorised");
});

test("every retry sends the identical body and the identical external_order_id", async () => {
  const { rowId } = await seed();
  replies = [failure(503, "SRV_CONFIG"), DEAD_SOCKET, created()];

  await submitKaissaOrder(rowId, { attempts: 1 });
  await db.update(kaissaOrders).set({ nextAttemptAt: null }).where(eq(kaissaOrders.id, rowId));
  await submitKaissaOrder(rowId, { attempts: 1 });
  await db.update(kaissaOrders).set({ nextAttemptAt: null }).where(eq(kaissaOrders.id, rowId));
  const outcome = await submitKaissaOrder(rowId, { attempts: 1 });

  assert.equal(outcome.kind, "confirmed");
  assert.equal(sent.length, 3);
  const bodies = new Set(sent.map((request) => request.body));
  assert.equal(bodies.size, 1, "the saved bytes are resent unchanged, never rebuilt");
  const parsed = JSON.parse(sent[0].body);
  assert.equal(parsed.external_order_id, "web-FH-TEST-1");
  assert.equal(parsed.lines[0].unit_price, 226.46);
  for (const request of sent) {
    assert.equal(request.method, "POST");
    assert.match(request.url, /\/orders$/);
  }
});

/* ────────────────────────────────────────────────────────────────────────────
   The retry job
   ──────────────────────────────────────────────────────────────────────────*/

test("the retry job only touches orders that are due", async () => {
  const now = Date.now();
  const due = await seed({ reference: "FH-DUE", externalOrderId: "web-FH-DUE", nextAttemptAt: now - 1_000 });
  await seed({ reference: "FH-LATER", externalOrderId: "web-FH-LATER", nextAttemptAt: now + 600_000 });
  replies = [created()];

  const report = await retryPendingOrders({ now });

  assert.equal(report.attempted, 1);
  assert.equal(report.confirmed, 1);
  assert.equal(sent.length, 1);
  assert.equal((await rowOf(due.rowId)).state, "sent");
});

test("the retry job counts confirmed, refused and failed separately", async () => {
  const now = Date.now();
  await seed({ reference: "FH-A", externalOrderId: "web-FH-A" });
  await seed({ reference: "FH-B", externalOrderId: "web-FH-B" });
  await seed({ reference: "FH-C", externalOrderId: "web-FH-C" });
  await seed({ reference: "FH-D", externalOrderId: "web-FH-D" });
  replies = [
    created(),
    failure(422, "VAL_ORDER_UNFULFILLABLE", { details: { lines: [] } }),
    failure(400, "VAL_ORDER_LINES"),
    failure(500, "SRV_001"),
  ];

  const report = await retryPendingOrders({ now });

  assert.equal(report.attempted, 4);
  assert.equal(report.confirmed, 1);
  assert.equal(report.refused, 1);
  assert.equal(report.failed, 1);
  assert.equal(report.stillPending, 1);
  assert.equal(report.voidedForExpiry, 0);
});

test("fifteen minutes unconfirmed emails the shop and the customer, once each", async () => {
  const now = Date.now();
  const { rowId } = await seed({
    firstAttemptAt: now - DELAY_ESCALATION_MS - 60_000,
    nextAttemptAt: now + 600_000,
    attempts: 4,
  });

  const first = await retryPendingOrders({ now });
  assert.equal(first.attempted, 0, "not due for another attempt, but still late");
  assert.equal(first.escalated, 1);

  const shop = await outboxOf("order_delayed");
  const customer = await outboxOf("customer_order_delayed");
  assert.equal(shop.length, 1);
  assert.equal(customer.length, 1);
  assert.equal(customer[0].toAddress, "sarah@example.test");
  assert.match(customer[0].bodyText, /not been charged/);
  assert.ok((await rowOf(rowId)).delayNotifiedAt > 0);

  const second = await retryPendingOrders({ now: now + 60_000 });
  assert.equal(second.escalated, 0);
  assert.equal((await outboxOf("order_delayed")).length, 1, "the shop hears once");
  assert.equal((await outboxOf("customer_order_delayed")).length, 1, "so does the customer");
});

test("an authorisation about to lapse is voided and the order given up on", async () => {
  const now = Date.now();
  const { rowId, paymentId } = await seed({ attempts: 30 });
  // One hour left: inside the margin, so the next attempt could not be paid for.
  await db.update(payments).set({ expiresAt: now + 60 * 60_000 }).where(eq(payments.id, paymentId));

  const report = await retryPendingOrders({ now });

  assert.equal(report.voidedForExpiry, 1);
  assert.equal(report.attempted, 0);
  assert.equal(sent.length, 0, "nothing is sent once the hold is worth nothing");
  const row = await rowOf(rowId);
  assert.equal(row.state, "abandoned");
  assert.equal(row.lastErrorCode, "AUTHORISATION_EXPIRING");
  assert.equal((await paymentOf(paymentId)).state, "voided");
  assert.equal((await outboxOf("integration_alert")).length, 1);
});

test("a healthy authorisation is not given up on", async () => {
  const now = Date.now();
  const { rowId } = await seed();
  replies = [created()];

  const report = await retryPendingOrders({ now });

  assert.equal(report.voidedForExpiry, 0);
  assert.equal(report.confirmed, 1);
  assert.equal((await rowOf(rowId)).state, "sent");
});

/* ────────────────────────────────────────────────────────────────────────────
   An order the customer was told we had, that then falls over

   Checkout defers on 429, 5xx, a timeout or a dead socket and tells the
   customer the order is received and being confirmed. If it later turns out
   Kaissa will not take it, the website's own order has to be cancelled and the
   customer told — once — instead of being left believing in an order that does
   not exist.
   ──────────────────────────────────────────────────────────────────────────*/

/** A row checkout already deferred once: the customer has been promised an order. */
async function deferredOrder(overrides = {}) {
  const now = Date.now();
  return seed({
    attempts: 1,
    firstAttemptAt: now - 5 * 60_000,
    nextAttemptAt: now - 1_000,
    ...overrides,
  });
}

/** Puts a settled row back on the retry queue: a stray second worker, or a replayed job. */
async function reopen(rowId, attempts) {
  await db
    .update(kaissaOrders)
    .set({ state: "pending", nextAttemptAt: null, attempts })
    .where(eq(kaissaOrders.id, rowId));
}

test("a deferred order later refused cancels the website order and tells the customer once", async () => {
  const now = Date.now();
  const { rowId, orderId, paymentId } = await deferredOrder();
  replies = [
    failure(422, "VAL_ORDER_UNFULFILLABLE", {
      userMessage: "We do not have enough of one of those tires.",
      details: { lines: [{ sku: "TRC-W1-2256517", reason: "insufficient_stock", requested: 4, available: 2 }] },
    }),
  ];

  const report = await retryPendingOrders({ now });

  assert.equal(report.refused, 1);
  assert.equal((await rowOf(rowId)).state, "refused");
  assert.equal((await paymentOf(paymentId)).state, "voided");

  const order = await orderOf(orderId);
  assert.equal(order.status, "cancelled", "the customer must not be left with an order that does not exist");
  assert.ok(order.cancelledAt > 0);

  const customer = await toCustomer();
  assert.equal(customer.length, 1, "the customer hears once");
  // Its own kind (P-096): the shop's "order_refused" alert is a different letter to a different person.
  assert.equal(customer[0].kind, "customer_order_not_placed");
  assert.equal(customer[0].orderId, orderId);
  assert.match(customer[0].bodyText, /were not all on the shelf/);
  assert.match(customer[0].bodyText, /hold has been\nreleased/);
  assert.match(customer[0].bodyText, /We do not have enough of one of those tires\./);
  assert.match(customer[0].bodyText, /FH-TEST-1/);
  assert.equal((await toShop()).filter((email) => email.kind === "order_refused").length, 1, "the shop still hears too");

  // A second pass over the same order must not write a second email.
  await reopen(rowId, 2);
  replies = [failure(422, "VAL_ORDER_UNFULFILLABLE", { details: { lines: [] } })];
  await retryPendingOrders({ now: now + 60_000 });
  assert.equal((await toCustomer()).length, 1, "a retry loop cannot email the customer twice");
});

test("a deferred order later paused cancels the website order and tells the customer", async () => {
  const now = Date.now();
  const { rowId, orderId } = await deferredOrder();
  replies = [failure(409, "VAL_CHANNEL_INACTIVE", { userMessage: "Online ordering is paused." })];

  const report = await retryPendingOrders({ now });

  assert.equal(report.refused, 1);
  assert.equal((await rowOf(rowId)).state, "refused");
  assert.equal((await orderOf(orderId)).status, "cancelled");

  const customer = await toCustomer();
  assert.equal(customer.length, 1);
  assert.match(customer[0].bodyText, /Online ordering was switched off/);
  assert.match(customer[0].bodyText, /Call the shop/);

  await reopen(rowId, 2);
  replies = [failure(409, "VAL_CHANNEL_INACTIVE", { userMessage: "Online ordering is paused." })];
  await retryPendingOrders({ now: now + 60_000 });
  assert.equal((await toCustomer()).length, 1);
});

test("a deferred order that later fails as a bug cancels the website order and tells the customer", async () => {
  const now = Date.now();
  const { rowId, orderId } = await deferredOrder();
  replies = [failure(400, "VAL_ORDER_LINES", { userMessage: "Something went wrong. Please try again." })];

  const report = await retryPendingOrders({ now });

  assert.equal(report.failed, 1);
  assert.equal((await rowOf(rowId)).state, "failed");
  assert.equal((await orderOf(orderId)).status, "cancelled");
  assert.equal((await toShop()).filter((email) => email.kind === "integration_alert").length, 1);

  const customer = await toCustomer();
  assert.equal(customer.length, 1);
  assert.match(customer[0].bodyText, /Something went wrong between the website and the shop's/);
  assert.doesNotMatch(customer[0].bodyText, /VAL_ORDER_LINES/, "the customer is not shown our error codes");

  await reopen(rowId, 2);
  replies = [failure(400, "VAL_ORDER_LINES")];
  await retryPendingOrders({ now: now + 60_000 });
  assert.equal((await toCustomer()).length, 1);
});

test("giving up on an expiring authorisation cancels the website order and tells the customer", async () => {
  const now = Date.now();
  const { rowId, orderId, paymentId } = await deferredOrder({ attempts: 6, firstAttemptAt: now - 10 * 60_000 });
  await db.update(payments).set({ expiresAt: now + 60 * 60_000 }).where(eq(payments.id, paymentId));

  const report = await retryPendingOrders({ now });

  assert.equal(report.voidedForExpiry, 1);
  assert.equal((await rowOf(rowId)).state, "abandoned");
  assert.equal((await paymentOf(paymentId)).state, "voided");
  assert.equal((await orderOf(orderId)).status, "cancelled");
  assert.equal((await toShop()).filter((email) => email.kind === "integration_alert").length, 1);

  const customer = await toCustomer();
  assert.equal(customer.length, 1);
  assert.match(customer[0].bodyText, /could not confirm your order/);
  assert.match(customer[0].bodyText, /never charged/);

  // The same row, still expiring, reached a second time: it is given up on
  // again, and the customer still hears about it once.
  await reopen(rowId, 7);
  await db
    .update(payments)
    .set({ state: "authorised", voidedAt: null, voidReason: null, expiresAt: now + 60 * 60_000 })
    .where(eq(payments.id, paymentId));

  const second = await retryPendingOrders({ now: now + 60_000 });

  assert.equal(second.voidedForExpiry, 1);
  assert.equal((await toCustomer()).length, 1);
  assert.equal(sent.length, 0, "nothing is sent once the hold is worth nothing");
});

test("a refusal at checkout cancels the order but does not email the customer", async () => {
  // attempts 0: nobody has been told anything yet, and the checkout form is
  // about to show them the refusal and put their cart back.
  const { rowId, orderId } = await seed();
  replies = [failure(422, "VAL_ORDER_UNFULFILLABLE", { details: { lines: [] } })];

  const outcome = await submitKaissaOrder(rowId, { attempts: 2 });

  assert.equal(outcome.kind, "refused");
  assert.equal((await orderOf(orderId)).status, "cancelled");
  assert.equal((await toCustomer()).length, 0, "they are looking at the failure on screen");
  assert.equal((await toShop()).filter((email) => email.kind === "order_refused").length, 1);
});

test("an order Kaissa already confirmed is never cancelled by a later failure", async () => {
  const { rowId, orderId } = await seed();
  replies = [created()];
  await submitKaissaOrder(rowId, { attempts: 2 });
  assert.equal((await orderOf(orderId)).status, "paid");

  // A stray worker puts the row back and Kaissa answers 422 this time. The
  // money has been taken for an order Kaissa holds: nothing here unwinds that.
  await reopen(rowId, 2);
  replies = [failure(422, "VAL_ORDER_UNFULFILLABLE", { details: { lines: [] } })];
  await submitKaissaOrder(rowId, { attempts: 2 });

  const order = await orderOf(orderId);
  assert.equal(order.status, "paid");
  assert.equal(order.cancelledAt, null);
  assert.equal(
    (await outboxOf("customer_order_not_placed")).length,
    0,
    "no email telling them an order they have was not placed",
  );
});

/* ────────────────────────────────────────────────────────────────────────────
   Reading the status back
   ──────────────────────────────────────────────────────────────────────────*/

async function sentOrder(overrides = {}) {
  const seeded = await seed(overrides);
  replies = [created()];
  await submitKaissaOrder(seeded.rowId, { attempts: 1 });
  // Ten minutes on from the POST that confirmed it: a customer coming back to
  // their order page, past the one-minute gate on status reads.
  await agedStatusCheck(seeded.rowId, 10 * 60_000);
  sent = [];
  replies = [];
  return seeded;
}

test("the status job reads back received and accepted orders and records the change", async () => {
  const { rowId } = await sentOrder();
  replies = [lookup({ status: "accepted" })];

  const report = await refreshOrderStatuses();

  assert.equal(report.checked, 1);
  assert.equal(report.changed, 1);
  const row = await rowOf(rowId);
  assert.equal(row.kaissaStatus, "accepted");
  assert.ok(row.statusCheckedAt > 0);
  assert.equal(sent[0].method, "GET");
  assert.match(sent[0].url, /\/orders\/web-FH-TEST-1$/);
});

test("fulfilled moves the website's own order to fulfilled", async () => {
  const { rowId, orderId } = await sentOrder();
  replies = [lookup({ status: "fulfilled" })];

  const result = await refreshOrderStatus(rowId);

  assert.equal(result.status, "fulfilled");
  assert.equal(result.changed, true);
  const order = await orderOf(orderId);
  assert.equal(order.status, "fulfilled");
  assert.ok(order.fulfilledAt > 0);
});

test("cancelled flags the order, emails the shop once, and never refunds", async () => {
  const { rowId, orderId, paymentId } = await sentOrder();
  replies = [lookup({ status: "cancelled" })];

  const first = await refreshOrderStatus(rowId);
  assert.equal(first.changed, true);
  assert.equal((await rowOf(rowId)).kaissaStatus, "cancelled");
  assert.equal((await orderOf(orderId)).status, "cancelled");
  assert.equal((await paymentOf(paymentId)).state, "captured", "the money stays taken until a person decides");
  assert.equal((await outboxOf("order_cancelled")).length, 1);

  // A second look at the same status says nothing new.
  await agedStatusCheck(rowId, 10 * 60_000);
  replies = [lookup({ status: "cancelled" })];
  const second = await refreshOrderStatus(rowId);
  assert.equal(second.changed, false);
  assert.equal((await outboxOf("order_cancelled")).length, 1);
});

test("returned emails the shop and leaves the website's order alone", async () => {
  const { rowId, orderId } = await sentOrder();
  replies = [lookup({ status: "fulfilled" })];
  await refreshOrderStatus(rowId);
  await agedStatusCheck(rowId, 10 * 60_000);
  replies = [lookup({ status: "returned" })];

  const result = await refreshOrderStatus(rowId);

  assert.equal(result.status, "returned");
  assert.equal((await rowOf(rowId)).kaissaStatus, "returned");
  assert.equal((await orderOf(orderId)).status, "fulfilled", "a return is not a refund, and not the website's call");
  assert.equal((await outboxOf("order_returned")).length, 1);
  assert.equal((await outboxOf("order_cancelled")).length, 0);
});

test("a settled order is not polled again", async () => {
  const { rowId } = await sentOrder();
  replies = [lookup({ status: "fulfilled" })];
  await refreshOrderStatuses();
  sent = [];

  const report = await refreshOrderStatuses();

  assert.equal(report.checked, 0);
  assert.equal(sent.length, 0);
  assert.equal((await rowOf(rowId)).kaissaStatus, "fulfilled");
});

test("Kaissa being down during a status check changes nothing", async () => {
  const { rowId } = await sentOrder();
  replies = [DEAD_SOCKET];

  const result = await refreshOrderStatus(rowId);

  assert.equal(result.changed, false);
  assert.equal((await rowOf(rowId)).kaissaStatus, "received", "the last known status stands");
});

test("a pending order is never polled for status", async () => {
  await seed();
  const report = await refreshOrderStatuses();
  assert.equal(report.checked, 0);
  assert.equal(sent.length, 0);
});

/* ────────────────────────────────────────────────────────────────────────────
   Staying inside the rate limit (spec 6.5 and the 120-a-minute key)
   ──────────────────────────────────────────────────────────────────────────*/

test("two status reads inside a minute make one request, and the next one after it makes another", async () => {
  const { rowId } = await sentOrder();
  replies = [lookup({ status: "accepted" })];

  const first = await refreshOrderStatus(rowId);
  assert.equal(first.status, "accepted");
  assert.equal(sent.length, 1);

  // The customer presses refresh. Answered from the row: the key's budget is
  // shared with the catalogue and every checkout.
  replies = [lookup({ status: "fulfilled" })];
  const second = await refreshOrderStatus(rowId);
  assert.equal(sent.length, 1, "a refresh inside the minute spends nothing");
  assert.equal(second.status, "accepted", "the stored status is what they see");
  assert.equal(second.changed, false);

  // A minute later the same page does reach Kaissa.
  const third = await refreshOrderStatus(rowId, Date.now() + 61_000);
  assert.equal(sent.length, 2);
  assert.equal(third.status, "fulfilled");
  assert.equal(third.changed, true);
  assert.equal((await rowOf(rowId)).kaissaStatus, "fulfilled");
});

test("the scheduled job keeps its own cadence and is not skipped by the age gate", async () => {
  const seeded = await seed();
  replies = [created()];
  await submitKaissaOrder(seeded.rowId, { attempts: 1 });
  // The POST that confirmed it stamped status_checked_at a moment ago.
  assert.ok(Date.now() - (await rowOf(seeded.rowId)).statusCheckedAt < 60_000);
  sent = [];
  replies = [lookup({ status: "accepted" })];

  const report = await refreshOrderStatuses();

  assert.equal(report.checked, 1);
  assert.equal(report.changed, 1);
  assert.equal(sent.length, 1, "the 10-15 minute pass reads Kaissa whatever the last read was");
  assert.equal((await rowOf(seeded.rowId)).kaissaStatus, "accepted");
});

/* ────────────────────────────────────────────────────────────────────────────
   Inside the function's time limit (P-024)
   ──────────────────────────────────────────────────────────────────────────*/

test("the retry pass gives up on lapsing holds and escalates BEFORE resending, and stops at its deadline", async () => {
  const now = Date.now();
  await seed({ reference: "FH-A", externalOrderId: "web-FH-A" });
  await seed({ reference: "FH-B", externalOrderId: "web-FH-B" });
  const stuck = await seed({
    reference: "FH-LATE",
    externalOrderId: "web-FH-LATE",
    firstAttemptAt: now - DELAY_ESCALATION_MS - 60_000,
    attempts: 3,
  });
  const lapsing = await seed({ reference: "FH-LAPSE", externalOrderId: "web-FH-LAPSE", attempts: 5 });
  await db.update(payments).set({ expiresAt: now + 60 * 60_000 }).where(eq(payments.id, lapsing.paymentId));
  replies = [created()];

  // A deadline already passed: the run is out of time before its first resend.
  const report = await retryPendingOrders({ now, deadline: Date.now() - 1 });

  assert.equal(report.voidedForExpiry, 1, "the lapsing hold is released first");
  assert.equal(report.escalated, 1, "the 15-minute notice is never starved by resends");
  assert.ok((await rowOf(stuck.rowId)).delayNotifiedAt > 0);
  assert.equal(report.attempted, 0);
  assert.equal(report.stoppedEarly, true);
  assert.equal(sent.length, 0);
});

test("three deferrals in a row stop the pass: a down Kaissa is not asked once per order", async () => {
  for (const n of [1, 2, 3, 4, 5]) await seed({ reference: `FH-D${n}`, externalOrderId: `web-FH-D${n}` });
  replies = [failure(503, "SRV_001")];

  const report = await retryPendingOrders({ now: Date.now() });

  assert.equal(report.attempted, 3);
  assert.equal(report.stillPending, 3);
  assert.equal(report.stoppedEarly, true);
  assert.equal(sent.length, 3, "one attempt per row inside the job, and no more rows after the third");
});

test("status reads take never-checked orders first (Postgres sorts NULL last unless told)", async () => {
  await sentOrder({ reference: "FH-OLD", externalOrderId: "web-FH-OLD" });
  const never = await sentOrder({ reference: "FH-NEW", externalOrderId: "web-FH-NEW" });
  await db.update(kaissaOrders).set({ statusCheckedAt: null }).where(eq(kaissaOrders.id, never.rowId));
  replies = [lookup({ status: "accepted" })];

  await refreshOrderStatuses();

  assert.equal(sent.length, 2);
  assert.match(sent[0].url, /\/orders\/web-FH-NEW$/, "the order never checked goes first");
  assert.match(sent[1].url, /\/orders\/web-FH-OLD$/);
});

test("the status pass stops after two unanswered reads, and at its deadline", async () => {
  for (const n of [1, 2, 3, 4]) await sentOrder({ reference: `FH-S${n}`, externalOrderId: `web-FH-S${n}` });
  replies = [DEAD_SOCKET];

  const down = await refreshOrderStatuses({ attempts: 1 });
  assert.equal(down.checked, 2);
  assert.equal(down.unreachable, 2);
  assert.equal(down.stoppedEarly, true);
  assert.equal(sent.length, 2);

  sent = [];
  const late = await refreshOrderStatuses({ deadline: Date.now() - 1 });
  assert.equal(late.checked, 0);
  assert.equal(late.stoppedEarly, true);
  assert.equal(sent.length, 0);
});

/* ────────────────────────────────────────────────────────────────────────────
   Single send (P-018, review round): one POST per order in flight, ever
   ──────────────────────────────────────────────────────────────────────────*/

/** A reply that arrives after `ms`, like a Kaissa still ingesting the order. */
function slow(ms, reply) {
  return () => new Promise((resolve) => setTimeout(() => resolve(reply.clone()), ms));
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("single send: the retry job never POSTs an order whose checkout POST is in flight", async () => {
  // Past the fresh-row grace, so only the in-flight lease can stop the job.
  const { rowId, orderId, paymentId } = await seed();
  // Checkout's POST: accepted, slowly. Anything after it would be a second
  // POST of the same order, and is answered the way Kaissa's pre-flight
  // would answer it while the first is ingesting.
  replies = [slow(400, created()), failure(422, "VAL_ORDER_UNFULFILLABLE", { details: { lines: [] } })];

  const checkout = submitKaissaOrder(rowId, { attempts: 2 });
  await pause(50);
  const job = await retryPendingOrders({ now: Date.now() });
  const outcome = await checkout;

  assert.equal(sent.length, 1, "exactly one POST of the order");
  assert.equal(outcome.kind, "confirmed");
  assert.equal(job.attempted, 0, "a row under a live lease is not due");
  assert.equal(job.refused, 0);
  const row = await rowOf(rowId);
  assert.equal(row.state, "sent");
  assert.equal(row.lastErrorCode, null, "the in-flight mark is cleared by the outcome");
  assert.equal((await paymentOf(paymentId)).state, "captured");
  assert.equal((await orderOf(orderId)).status, "paid");
  assert.equal((await toShop()).filter((email) => email.kind === "order_refused").length, 0);
});

test("single send: a second caller that loses the claim is deferred IN_FLIGHT without a request", async () => {
  const { rowId, paymentId } = await seed();
  replies = [slow(300, created()), created()];

  const first = submitKaissaOrder(rowId, { attempts: 1, origin: "job" });
  await pause(50);
  const second = await submitKaissaOrder(rowId, { attempts: 2 });
  assert.deepEqual(second, { kind: "deferred", code: "IN_FLIGHT" });
  assert.equal((await rowOf(rowId)).lastErrorCode, "IN_FLIGHT");

  assert.equal((await first).kind, "confirmed");
  assert.equal(sent.length, 1);
  assert.equal((await rowOf(rowId)).attempts, 1, "the loser did not count an attempt");
  assert.equal((await paymentOf(paymentId)).state, "captured");
});

test("single send: when the job wins the race and Kaissa refuses, the customer checkout told 'received' is emailed", async () => {
  const { rowId, orderId, paymentId } = await seed();
  replies = [slow(300, failure(422, "VAL_ORDER_UNFULFILLABLE", { details: { lines: [] } }))];

  const job = retryPendingOrders({ now: Date.now() });
  await pause(50);
  // Checkout arrives while the job's POST is in flight: deferred, which checkout
  // shows as "received, being confirmed".
  const checkout = await submitKaissaOrder(rowId, { attempts: 2 });
  assert.equal(checkout.kind, "deferred");
  const report = await job;

  assert.equal(sent.length, 1);
  assert.equal(report.refused, 1);
  assert.equal((await rowOf(rowId)).state, "refused");
  assert.equal((await paymentOf(paymentId)).state, "voided");
  assert.equal((await orderOf(orderId)).status, "cancelled");
  const customer = await toCustomer();
  assert.equal(customer.length, 1, "the customer is owed the ending");
  assert.equal(customer[0].kind, "customer_order_not_placed");
});

test("single send: a row checkout has just written is left to checkout by the retry job", async () => {
  const { rowId } = await seed({ rowAgeMs: 0 });
  replies = [created()];

  const report = await retryPendingOrders({ now: Date.now() });
  assert.equal(report.attempted, 0);
  assert.equal(sent.length, 0);

  // Past the grace it is the job's: checkout died after recording the payment.
  const later = await retryPendingOrders({ now: Date.now() + 2 * 60_000 });
  assert.equal(later.attempted, 1);
  assert.equal(later.confirmed, 1);
  assert.equal((await rowOf(rowId)).state, "sent");
});

test("single send: an expiring hold is not voided under a POST in flight; the next pass finds it settled", async () => {
  const { rowId, orderId, paymentId } = await seed();
  await db.update(payments).set({ expiresAt: Date.now() + 60 * 60_000 }).where(eq(payments.id, paymentId));
  replies = [slow(300, created())];

  const checkout = submitKaissaOrder(rowId, { attempts: 2 });
  await pause(50);
  const job = await retryPendingOrders({ now: Date.now() });
  assert.equal(job.voidedForExpiry, 0, "the hold under a live POST is left alone");
  assert.equal((await outboxOf("integration_alert")).length, 0);

  assert.equal((await checkout).kind, "confirmed");
  assert.equal((await rowOf(rowId)).state, "sent");
  assert.equal((await paymentOf(paymentId)).state, "captured");
  assert.equal((await orderOf(orderId)).status, "paid");

  const next = await retryPendingOrders({ now: Date.now() });
  assert.equal(next.voidedForExpiry, 0, "a sent order is never given up on");
});

test("single send: a lease left by a killed worker lapses, and the row is sent again", async () => {
  const { rowId } = await seed({ attempts: 1 });
  const now = Date.now();
  // Killed mid-POST: the mark stands until its lease ends.
  await db
    .update(kaissaOrders)
    .set({ lastErrorCode: "IN_FLIGHT", nextAttemptAt: now + 30_000 })
    .where(eq(kaissaOrders.id, rowId));
  replies = [created()];

  assert.deepEqual(await submitKaissaOrder(rowId, { attempts: 1 }), { kind: "deferred", code: "IN_FLIGHT" });
  assert.equal((await retryPendingOrders({ now })).attempted, 0);
  assert.equal(sent.length, 0);

  await db.update(kaissaOrders).set({ nextAttemptAt: Date.now() - 1 }).where(eq(kaissaOrders.id, rowId));
  const report = await retryPendingOrders({ now: Date.now() });
  assert.equal(report.confirmed, 1);
  assert.equal(sent.length, 1);
  assert.equal((await rowOf(rowId)).state, "sent");
});

/* ────────────────────────────────────────────────────────────────────────────
   Promotion uses given back with the cancel (P-036)
   ──────────────────────────────────────────────────────────────────────────*/

const { coupons, promotionRedemptions, promotions } = await import("@/db");
const { seedPromotion } = await import("../../../test/index.mjs");

/**
 * A limited code that this order used, and that one OTHER order used too: the
 * counters stand at 2, so giving back this order's use must leave exactly 1 —
 * a double give-back would show as 0, and `greatest(…, 0)` could not hide it.
 */
async function codeUsedBy(orderId) {
  const promo = await seedPromotion({ coupon: "TENOFF", usageCount: 2, usageLimit: 5 });
  await db.update(coupons).set({ usageCount: 2 }).where(eq(coupons.id, promo.couponId));
  const [other] = await db
    .insert(orders)
    .values({ reference: "FH-OTHER-1", email: "o@example.test", name: "Other", status: "fulfilled", fulfilment: "pickup", subtotalCents: 1, taxCents: 0, totalCents: 1, placedAt: Date.now() })
    .returning({ id: orders.id });
  const now = Date.now();
  for (const id of [orderId, other.id]) {
    await db.insert(promotionRedemptions).values({ promotionId: promo.promotionId, couponId: promo.couponId, orderId: id, code: "TENOFF", amountCents: 1000, redeemedAt: now });
  }
  const counts = async () => ({
    promotion: (await tableRow(promotions, promo.promotionId)).usageCount,
    coupon: (await tableRow(coupons, promo.couponId)).usageCount,
    redemptions: (await rowsOf(promotionRedemptions)).filter((row) => row.orderId === orderId).length,
  });
  return { counts };
}

test("P-036: an order Kaissa refuses gives back its promotion use in the same step as the cancel", async () => {
  const { rowId, orderId } = await deferredOrder();
  const { counts } = await codeUsedBy(orderId);
  replies = [failure(422, "VAL_ORDER_UNFULFILLABLE", { details: { lines: [] } })];

  await retryPendingOrders({ now: Date.now() });
  assert.equal((await orderOf(orderId)).status, "cancelled");
  assert.deepEqual(await counts(), { promotion: 1, coupon: 1, redemptions: 0 });

  // A replayed pass over the settled row gives nothing back twice.
  await reopen(rowId, 2);
  replies = [failure(422, "VAL_ORDER_UNFULFILLABLE", { details: { lines: [] } })];
  await retryPendingOrders({ now: Date.now() + 60_000 });
  assert.deepEqual(await counts(), { promotion: 1, coupon: 1, redemptions: 0 });
});

test("P-036: an order given up on (hold about to lapse) gives back its promotion use", async () => {
  const { orderId, paymentId } = await deferredOrder();
  const { counts } = await codeUsedBy(orderId);
  await db.update(payments).set({ expiresAt: Date.now() + 60_000 }).where(eq(payments.id, paymentId));
  replies = [created()];

  const report = await retryPendingOrders({ now: Date.now() });
  assert.equal(report.voidedForExpiry, 1);
  assert.equal((await orderOf(orderId)).status, "cancelled");
  assert.deepEqual(await counts(), { promotion: 1, coupon: 1, redemptions: 0 });
});

test("P-036: a cancellation in Kaissa gives back the promotion use but never the money", async () => {
  const { rowId, orderId, paymentId } = await sentOrder();
  const { counts } = await codeUsedBy(orderId);
  replies = [lookup({ status: "cancelled" })];

  await refreshOrderStatus(rowId);
  assert.equal((await orderOf(orderId)).status, "cancelled");
  assert.deepEqual(await counts(), { promotion: 1, coupon: 1, redemptions: 0 });
  assert.equal((await paymentOf(paymentId)).state, "captured", "refunds are the owner's decision, from the admin");
});

test("P-036: two readers of the same Kaissa cancellation at once give the use back once", async () => {
  const { rowId, orderId } = await sentOrder();
  const { counts } = await codeUsedBy(orderId);
  replies = [lookup({ status: "cancelled" })];

  await Promise.all([refreshOrderStatus(rowId, undefined, { minAgeMs: 0 }), refreshOrderStatus(rowId, undefined, { minAgeMs: 0 })]);
  assert.equal((await orderOf(orderId)).status, "cancelled");
  assert.deepEqual(await counts(), { promotion: 1, coupon: 1, redemptions: 0 });
  assert.equal((await outboxOf("order_cancelled")).length, 1);
});

test("a fulfilled order keeps its promotion use", async () => {
  const { rowId, orderId } = await sentOrder();
  const { counts } = await codeUsedBy(orderId);
  replies = [lookup({ status: "fulfilled" })];
  await refreshOrderStatus(rowId);
  assert.equal((await orderOf(orderId)).status, "fulfilled");
  assert.deepEqual(await counts(), { promotion: 2, coupon: 2, redemptions: 1 });
});
