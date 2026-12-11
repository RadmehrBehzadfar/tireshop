/**
 * Who owns an order's status.
 *
 * Kaissa spec section 1: staff accept, fulfil, cancel and return orders inside
 * Kaissa, and *the website cannot change an order's status*. `kaissaOrderFor`
 * is the single query that decides whether an order belongs to Kaissa. The
 * order detail page reads it to decide whether to render transition buttons,
 * and `advanceOrderStatus` reads the same function to decide whether to accept
 * a POST at all — so the answer here is the whole lock, and these tests are
 * about the answer being right, and never throwing.
 *
 * Runs against the shared Postgres harness (src/test): the real migrated
 * schema in memory, not a hand-written copy of three tables. That matters for
 * this query in particular: it is raw SQL with camelCase aliases, which
 * Postgres folds to lower case unless they are quoted — every field below
 * would read as undefined, and the lock would still "work" by accident.
 */

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import "../../../test/setup.mjs";
import { seedOrder, seedPayment, setupTestDatabase } from "../../../test/index.mjs";

setupTestDatabase();

const { db, kaissaOrders } = await import("@/db");
const { kaissaOrderFor } = await import("@/lib/admin/queries");

const NOW = 1_789_000_000_000;

/** Order ids by role in the story, filled in before each test. */
let heldByKaissa;
let sentBeforePayment;
let neverSent;

beforeEach(async () => {
  heldByKaissa = (await seedOrder({ status: "paid" })).id;
  sentBeforePayment = (await seedOrder({ status: "paid" })).id;
  neverSent = (await seedOrder({ status: "pending" })).id;

  const payment = await seedPayment({
    orderId: heldByKaissa,
    reference: "sim_abc",
    amountCents: 102360,
    state: "captured",
    authorisedAt: NOW - 1000,
    expiresAt: NOW + 600_000,
    createdAt: NOW,
    updatedAt: NOW,
  });

  const exceptions = JSON.stringify([
    { kind: "oversell", severity: "error", detail: "Stock went to -1.", context: {}, status: "open" },
    { kind: "price_mismatch", severity: "warning", detail: "x".repeat(400) },
    { kind: 12, severity: null, detail: "" },
    "not an object",
  ]);

  await db.insert(kaissaOrders).values([
    {
      orderId: heldByKaissa,
      externalOrderId: "web-FT-1",
      requestBody: "{}",
      state: "sent",
      attempts: 2,
      nextAttemptAt: NOW + 60_000,
      lastErrorCode: "SRV_001",
      lastHttpStatus: 500,
      lastRequestId: "req-9",
      lastUserMessage: "Please try again.",
      paymentId: payment.id,
      kaissaOrderId: "kso_1",
      kaissaOrderNumber: "OC-WEB-FT-1",
      kaissaStatus: "accepted",
      exceptions,
      idempotentReplay: true,
      statusCheckedAt: NOW - 500,
      createdAt: NOW - 9000,
      updatedAt: NOW,
    },
    // An order sent to Kaissa before a payment row existed, with junk in the
    // exceptions column: the page must still render.
    {
      orderId: sentBeforePayment,
      externalOrderId: "web-FT-2",
      requestBody: "{}",
      state: "pending",
      exceptions: "not json at all",
      createdAt: NOW,
      updatedAt: NOW,
    },
  ]);
});

describe("kaissaOrderFor", () => {
  test("an order Kaissa never saw is not locked", async () => {
    assert.equal(await kaissaOrderFor(neverSent), null);
    assert.equal(await kaissaOrderFor(999), null);
  });

  test("an order Kaissa holds comes back whole", async () => {
    const view = await kaissaOrderFor(heldByKaissa);
    assert.ok(view, "the order should be locked");
    assert.equal(view.externalOrderId, "web-FT-1");
    assert.equal(view.state, "sent");
    assert.equal(view.orderNumber, "OC-WEB-FT-1");
    assert.equal(view.kaissaStatus, "accepted");
    assert.equal(view.attempts, 2);
    assert.equal(view.nextAttemptAt, NOW + 60_000);
    assert.equal(view.statusCheckedAt, NOW - 500);
    assert.equal(view.createdAt, NOW - 9000, "a bigint timestamp reads as a number");
    assert.equal(view.updatedAt, NOW);
  });

  test("the three fields Kaissa's own admin asks for are carried through", async () => {
    const view = await kaissaOrderFor(heldByKaissa);
    assert.equal(view.lastErrorCode, "SRV_001");
    assert.equal(view.lastHttpStatus, 500);
    assert.equal(view.lastRequestId, "req-9");
    assert.equal(view.lastUserMessage, "Please try again.");
  });

  test("idempotent_replay is a real boolean either way", async () => {
    assert.equal((await kaissaOrderFor(heldByKaissa)).idempotentReplay, true);
    assert.equal((await kaissaOrderFor(sentBeforePayment)).idempotentReplay, false);
  });

  test("the payment comes with it, so the page never queries twice", async () => {
    const { payment } = await kaissaOrderFor(heldByKaissa);
    assert.deepEqual(payment, {
      reference: "sim_abc",
      state: "captured",
      amountCents: 102360,
      expiresAt: NOW + 600_000,
    });
  });

  test("an order with no payment row reports no payment", async () => {
    assert.equal((await kaissaOrderFor(sentBeforePayment)).payment, null);
  });

  test("exceptions are parsed, normalised and capped", async () => {
    const list = (await kaissaOrderFor(heldByKaissa)).exceptions;
    assert.equal(list.length, 4);
    assert.deepEqual(list[0], {
      kind: "oversell",
      severity: "error",
      detail: "Stock went to -1.",
    });
    // Staff-typed text is capped rather than trusted to be short.
    assert.equal(list[1].detail.length, 300);
    // A non-string kind, a null severity and an empty detail all fall back.
    assert.deepEqual(list[2], {
      kind: "unknown",
      severity: "warning",
      detail: "No detail given.",
    });
    assert.deepEqual(list[3], {
      kind: "unknown",
      severity: "warning",
      detail: "No detail given.",
    });
  });

  test("unparseable exceptions read as none, not as a crash", async () => {
    assert.deepEqual((await kaissaOrderFor(sentBeforePayment)).exceptions, []);
  });

  /* The SQLite suite also dropped kaissa_orders to prove an older demo
     database without it still rendered. There is no such database any more:
     every database is built by drizzle/ migrations, which create the table,
     so that case no longer exists and is not tested. */
});
