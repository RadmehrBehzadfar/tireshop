/**
 * src/lib/payments — which provider is used, pay in store, and refunds.
 *
 * The launch mode is pay in store (PAYMENT_MODE=pay_in_store, or unset): an
 * order is a reservation, nothing is held or recorded at checkout, and money
 * enters the system only when staff take it at the counter. The simulated
 * card provider exists for tests and development and must be impossible to
 * reach in production, whatever the environment says.
 *
 * Runs against the shared Postgres harness (src/test).
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import "../../../test/setup.mjs";
import {
  createUser,
  rowOf,
  rowsOf,
  seedOrder,
  seedPayment,
  setupTestDatabase,
  withEnv,
} from "../../../test/index.mjs";

setupTestDatabase();

const payments = await import("@/lib/payments");
const {
  InStorePaymentProvider,
  PaymentError,
  SimulatedPaymentProvider,
  capturePaymentById,
  paymentProvider,
  paymentProviderProblems,
  recordCounterPayment,
  refundPayment,
  setPaymentProviderForTests,
  voidPaymentById,
} = payments;
const { db, orders: ordersTable, payments: paymentsTable, refunds: refundsTable } = await import("@/db");
const { eq } = await import("drizzle-orm");

let orderId;

beforeEach(async () => {
  ({ id: orderId } = await seedOrder({ fulfilment: "pickup", subtotalCents: 80_000, taxCents: 10_400, totalCents: 90_400 }));
});

afterEach(() => {
  setPaymentProviderForTests(null);
});

const input = (amountCents = 90_400) => ({
  amountCents,
  orderId,
  orderReference: "FT-TEST01",
  customerEmail: "sarah@example.test",
});

const code = (expected) => (error) => {
  assert.ok(error instanceof PaymentError, `expected a PaymentError, got ${error}`);
  assert.equal(error.code, expected);
  return true;
};

/* ────────────────────────────────────────────────────────────────────────────
   Which provider
   ──────────────────────────────────────────────────────────────────────────*/

describe("choosing the provider", () => {
  test("with nothing set, it is pay in store: the launch mode", async () => {
    await withEnv({ PAYMENT_MODE: undefined, PAYMENT_PROVIDER: undefined }, () => {
      const provider = paymentProvider();
      assert.equal(provider.id, "in_store");
      assert.equal(provider.method, "pay_in_store");
      assert.equal(provider.holdsFunds, false);
      assert.deepEqual(paymentProviderProblems(), []);
    });
  });

  test("the simulated provider is used only when asked for by name", async () => {
    await withEnv({ PAYMENT_PROVIDER: "simulated" }, () => {
      assert.equal(paymentProvider().id, "simulated");
      assert.equal(paymentProvider().method, "demo", "an order it takes says no real money moved");
    });
  });

  test("production refuses the simulated provider, however it is reached", async () => {
    await withEnv({ APP_ENV: "production", PAYMENT_PROVIDER: "simulated" }, () => {
      assert.throws(() => paymentProvider(), code("PROVIDER_UNAVAILABLE"));
      assert.match(paymentProviderProblems()[0], /refused in production/);
      assert.throws(() => new SimulatedPaymentProvider(), code("PROVIDER_UNAVAILABLE"));
      assert.throws(() => setPaymentProviderForTests(new InStorePaymentProvider()), code("PROVIDER_UNAVAILABLE"));
    });
    // Vercel's own flag is enough on its own.
    await withEnv({ VERCEL_ENV: "production", PAYMENT_PROVIDER: "simulated" }, () => {
      assert.throws(() => paymentProvider(), code("PROVIDER_UNAVAILABLE"));
    });
  });

  test("production with pay in store is fine", async () => {
    await withEnv({ APP_ENV: "production", PAYMENT_MODE: "pay_in_store", PAYMENT_PROVIDER: undefined }, () => {
      assert.equal(paymentProvider().id, "in_store");
      assert.deepEqual(paymentProviderProblems(), []);
    });
  });

  test("a provider this build does not have is refused, never guessed", async () => {
    await withEnv({ PAYMENT_PROVIDER: "stripe" }, () => {
      assert.throws(() => paymentProvider(), code("PROVIDER_UNAVAILABLE"));
      assert.match(paymentProviderProblems()[0], /stripe/);
    });
  });

  test("PAYMENT_MODE=card (not built) leaves no provider rather than a pretend one", async () => {
    await withEnv({ PAYMENT_MODE: "card", PAYMENT_PROVIDER: undefined }, () => {
      assert.throws(() => paymentProvider(), code("PROVIDER_UNAVAILABLE"));
    });
    await withEnv({ PAYMENT_MODE: "card", PAYMENT_PROVIDER: "in_store" }, () => {
      assert.throws(() => paymentProvider(), code("PROVIDER_UNAVAILABLE"));
    });
  });

  test("a test can force a provider, and put it back", () => {
    const forced = new SimulatedPaymentProvider();
    setPaymentProviderForTests(forced);
    assert.equal(paymentProvider(), forced);
    setPaymentProviderForTests(null);
    assert.equal(paymentProvider().id, "in_store");
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Pay in store
   ──────────────────────────────────────────────────────────────────────────*/

describe("pay in store", () => {
  test("checkout holds nothing and records nothing: the order is unpaid", async () => {
    const authorisation = await new InStorePaymentProvider().authorize(input());
    assert.deepEqual(authorisation, { paymentId: null, reference: null, expiresAt: null, paymentStatus: "unpaid" });
    assert.equal((await rowsOf(paymentsTable)).length, 0, "no payment row for money nobody has taken");
  });

  test("it still refuses a bad amount or an order that does not exist", async () => {
    const provider = new InStorePaymentProvider();
    await assert.rejects(provider.authorize(input(-1)), code("INVALID_INPUT"));
    await assert.rejects(provider.authorize(input(10.5)), code("INVALID_INPUT"));
    await assert.rejects(provider.authorize({ ...input(), orderId: 999_999 }), code("ORDER_NOT_FOUND"));
  });

  test("staff taking the money writes a captured counter payment, in the caller's transaction", async () => {
    const { paymentId, reference } = await db.transaction((tx) =>
      recordCounterPayment(tx, { orderId, amountCents: 90_400 }),
    );
    const row = await rowOf(paymentsTable, paymentId);
    assert.equal(row.provider, "in_store");
    assert.equal(row.state, "captured");
    assert.equal(row.amountCents, 90_400);
    assert.equal(row.expiresAt, null);
    assert.equal(row.reference, reference);
    assert.match(reference, /^counter_/);

    const order = await rowOf(ordersTable, orderId);
    assert.equal(order.paymentStatus, "paid", "the order says paid in the same transaction as the payment row");
    assert.equal(typeof order.paidAt, "number");
  });

  test("marking paid twice records the money once: the second is refused, even when both race", async () => {
    const results = await Promise.allSettled([
      db.transaction((tx) => recordCounterPayment(tx, { orderId, amountCents: 90_400 })),
      db.transaction((tx) => recordCounterPayment(tx, { orderId, amountCents: 90_400 })),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const refused = results.find((r) => r.status === "rejected");
    assert.ok(refused.reason instanceof PaymentError, String(refused.reason));
    assert.equal(refused.reason.code, "ORDER_NOT_PAYABLE");

    await assert.rejects(
      db.transaction((tx) => recordCounterPayment(tx, { orderId, amountCents: 90_400 })),
      code("ORDER_NOT_PAYABLE"),
    );
    assert.equal((await rowsOf(paymentsTable)).length, 1);
  });

  test("a counter payment must be the order's total, and never on a cancelled order or over a card hold", async () => {
    await assert.rejects(
      db.transaction((tx) => recordCounterPayment(tx, { orderId, amountCents: 999_999 })),
      code("AMOUNT_MISMATCH"),
    );
    await assert.rejects(
      db.transaction((tx) => recordCounterPayment(tx, { orderId, amountCents: 90_399 })),
      code("AMOUNT_MISMATCH"),
    );

    const { id: cancelled } = await seedOrder({ status: "cancelled", subtotalCents: 100, taxCents: 0, totalCents: 100 });
    await assert.rejects(
      db.transaction((tx) => recordCounterPayment(tx, { orderId: cancelled, amountCents: 100 })),
      code("ORDER_NOT_PAYABLE"),
    );

    const { id: held } = await seedOrder({ subtotalCents: 500, taxCents: 0, totalCents: 500 });
    await seedPayment({ orderId: held, provider: "simulated", amountCents: 500 });
    await assert.rejects(
      db.transaction((tx) => recordCounterPayment(tx, { orderId: held, amountCents: 500 })),
      code("ORDER_NOT_PAYABLE"),
    );

    await assert.rejects(
      db.transaction((tx) => recordCounterPayment(tx, { orderId: 999_999, amountCents: 0 })),
      code("ORDER_NOT_FOUND"),
    );
    assert.equal((await rowsOf(paymentsTable)).filter((row) => row.provider === "in_store").length, 0);
    assert.equal((await rowOf(ordersTable, orderId)).paymentStatus, "unpaid");
  });

  test("a counter payment rolls back with the transaction that failed", async () => {
    await assert.rejects(
      db.transaction(async (tx) => {
        await recordCounterPayment(tx, { orderId, amountCents: 90_400 });
        throw new Error("the order update failed");
      }),
      /the order update failed/,
    );
    assert.equal((await rowsOf(paymentsTable)).length, 0);
    assert.equal((await rowOf(ordersTable, orderId)).paymentStatus, "unpaid");
  });

  test("a released card hold (order 'voided', as order-sync leaves it) can be paid at the counter", async () => {
    const provider = new SimulatedPaymentProvider();
    const auth = await provider.authorize(input());
    await db.update(ordersTable).set({ paymentStatus: "authorised" }).where(eq(ordersTable.id, orderId));
    await voidPaymentById(auth.paymentId, "capture failed; take the money at the till");
    // What order-sync's markOrderVoided does after a void.
    await db.update(ordersTable).set({ paymentStatus: "voided" }).where(eq(ordersTable.id, orderId));

    const { paymentId } = await db.transaction((tx) => recordCounterPayment(tx, { orderId, amountCents: 90_400 }));
    assert.equal((await rowOf(paymentsTable, paymentId)).state, "captured");
    assert.equal((await rowOf(paymentsTable, auth.paymentId)).state, "voided", "the released hold is untouched");
    const order = await rowOf(ordersTable, orderId);
    assert.equal(order.paymentStatus, "paid");
    assert.equal(typeof order.paidAt, "number");
  });

  test("a hold that lapsed before capture can be paid at the counter, and is closed so it can never be captured", async () => {
    let t = Date.now();
    const provider = new SimulatedPaymentProvider({ now: () => t });
    const auth = await provider.authorize(input());
    await db.update(ordersTable).set({ paymentStatus: "authorised" }).where(eq(ordersTable.id, orderId));
    t += 8 * 24 * 60 * 60 * 1000;
    await assert.rejects(provider.capture(auth.paymentId), code("EXPIRED"));

    const { paymentId } = await db.transaction((tx) =>
      recordCounterPayment(tx, { orderId, amountCents: 90_400, now: t }),
    );
    const hold = await rowOf(paymentsTable, auth.paymentId);
    assert.equal(hold.state, "voided", "the lapsed hold is closed in the same transaction");
    assert.equal(hold.voidedAt, t);
    assert.match(hold.voidReason, /lapsed/i);
    assert.equal((await rowOf(paymentsTable, paymentId)).state, "captured");
    assert.equal((await rowOf(ordersTable, orderId)).paymentStatus, "paid");

    // Nothing can take the money a second time: the hold refuses capture, and the order refuses another counter payment.
    await assert.rejects(capturePaymentById(auth.paymentId), code("VOIDED"));
    await assert.rejects(
      db.transaction((tx) => recordCounterPayment(tx, { orderId, amountCents: 90_400, now: t })),
      code("ORDER_NOT_PAYABLE"),
    );
    assert.equal((await rowsOf(paymentsTable)).filter((row) => row.state === "captured").length, 1);
  });

  test("a live card hold is never paid at the counter as well, and a refused attempt changes nothing", async () => {
    const provider = new SimulatedPaymentProvider();
    const auth = await provider.authorize(input());
    await db.update(ordersTable).set({ paymentStatus: "authorised" }).where(eq(ordersTable.id, orderId));
    await assert.rejects(
      db.transaction((tx) => recordCounterPayment(tx, { orderId, amountCents: 90_400 })),
      (error) => error instanceof PaymentError && error.code === "ORDER_NOT_PAYABLE" && /live/.test(error.message),
    );
    // A lapsed hold with a wrong amount is refused before the hold is closed.
    const later = Date.now() + 8 * 24 * 60 * 60 * 1000;
    await assert.rejects(
      db.transaction((tx) => recordCounterPayment(tx, { orderId, amountCents: 1, now: later })),
      code("AMOUNT_MISMATCH"),
    );
    assert.equal((await rowOf(paymentsTable, auth.paymentId)).state, "authorised");
    assert.equal((await rowOf(ordersTable, orderId)).paymentStatus, "authorised");
    assert.equal((await rowsOf(paymentsTable)).length, 1);
  });

  test("a counter payment is refused once money was taken, whatever the order's status column says", async () => {
    await seedPayment({ orderId, provider: "simulated", amountCents: 90_400, state: "captured", expiresAt: null });
    await db.update(ordersTable).set({ paymentStatus: "voided" }).where(eq(ordersTable.id, orderId));
    await assert.rejects(
      db.transaction((tx) => recordCounterPayment(tx, { orderId, amountCents: 90_400 })),
      code("ORDER_NOT_PAYABLE"),
    );
    for (const status of ["paid", "partially_refunded", "refunded"]) {
      const { id } = await seedOrder({ paymentStatus: status, subtotalCents: 100, taxCents: 0, totalCents: 100 });
      await assert.rejects(
        db.transaction((tx) => recordCounterPayment(tx, { orderId: id, amountCents: 100 })),
        code("ORDER_NOT_PAYABLE"),
        status,
      );
    }
  });

  test("capture is a no-op on a counter payment; void is refused (that is a refund)", async () => {
    const { paymentId } = await db.transaction((tx) => recordCounterPayment(tx, { orderId, amountCents: 90_400 }));
    const provider = new InStorePaymentProvider();
    await provider.capture(paymentId);
    await provider.capture(paymentId);
    await assert.rejects(provider.void(paymentId, "changed their mind"), code("CAPTURED"));
    assert.equal((await rowOf(paymentsTable, paymentId)).state, "captured");
  });

  test("a partial refund leaves the payment captured; the rest empties it; the ledger follows", async () => {
    const owner = await createUser({ role: "owner" });
    const { paymentId } = await db.transaction((tx) => recordCounterPayment(tx, { orderId, amountCents: 90_400 }));
    const refund = (amountCents, reason) =>
      db.transaction((tx) => refundPayment(tx, { paymentId, amountCents, reason, recordedBy: owner.id }));

    const first = await refund(20_000, "One tire returned");
    assert.equal(first.method, "in_store");
    assert.equal(first.providerRef, null);
    assert.equal(first.fullyRefunded, false);
    assert.equal(first.refundedCents, 20_000);
    assert.equal(first.paymentStatus, "partially_refunded");
    assert.equal((await rowOf(paymentsTable, paymentId)).state, "captured");
    let order = await rowOf(ordersTable, orderId);
    assert.equal(order.refundedCents, 20_000);
    assert.equal(order.paymentStatus, "partially_refunded");

    await assert.rejects(refund(70_401, "Too much"), code("REFUND_EXCEEDS_PAYMENT"));

    const rest = await refund(70_400, "Rest of the set");
    assert.equal(rest.fullyRefunded, true);
    assert.equal(rest.paymentStatus, "refunded");
    assert.equal((await rowOf(paymentsTable, paymentId)).state, "refunded");
    order = await rowOf(ordersTable, orderId);
    assert.equal(order.refundedCents, 90_400);
    assert.equal(order.paymentStatus, "refunded");

    const rows = await rowsOf(refundsTable);
    assert.deepEqual(
      rows.map((row) => [row.orderId, row.amountCents, row.method, row.recordedBy, row.reason]),
      [
        [orderId, 20_000, "in_store", owner.id, "One tire returned"],
        [orderId, 70_400, "in_store", owner.id, "Rest of the set"],
      ],
    );

    await assert.rejects(refund(1, "Again"), code("REFUND_EXCEEDS_PAYMENT"));
    assert.equal((await rowsOf(refundsTable)).length, 2, "a refused refund writes nothing");
  });

  test("two refunds that each fit alone cannot both land", async () => {
    const { paymentId } = await db.transaction((tx) => recordCounterPayment(tx, { orderId, amountCents: 90_400 }));
    const results = await Promise.allSettled([
      db.transaction((tx) => refundPayment(tx, { paymentId, amountCents: 60_000, reason: "a", recordedBy: null })),
      db.transaction((tx) => refundPayment(tx, { paymentId, amountCents: 60_000, reason: "b", recordedBy: null })),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(results.find((r) => r.status === "rejected").reason.code, "REFUND_EXCEEDS_PAYMENT");
    assert.equal((await rowOf(ordersTable, orderId)).refundedCents, 60_000);
    assert.equal((await rowsOf(refundsTable)).length, 1);
  });

  test("a refund that fails after the provider rolls the whole thing back", async () => {
    const { paymentId } = await db.transaction((tx) => recordCounterPayment(tx, { orderId, amountCents: 90_400 }));
    await assert.rejects(
      db.transaction(async (tx) => {
        await refundPayment(tx, { paymentId, amountCents: 90_400, reason: "Full", recordedBy: null });
        throw new Error("the audit write failed");
      }),
      /the audit write failed/,
    );
    assert.equal((await rowOf(paymentsTable, paymentId)).state, "captured");
    assert.equal((await rowOf(ordersTable, orderId)).refundedCents, 0);
    assert.equal((await rowsOf(refundsTable)).length, 0);
  });

  test("a refund needs a positive amount and a reason", async () => {
    const { paymentId } = await db.transaction((tx) => recordCounterPayment(tx, { orderId, amountCents: 90_400 }));
    const provider = new InStorePaymentProvider();
    await assert.rejects(
      db.transaction((tx) => provider.refund(tx, { paymentId, amountCents: 0, alreadyRefundedCents: 0, reason: "x" })),
      code("INVALID_INPUT"),
    );
    await assert.rejects(
      db.transaction((tx) => provider.refund(tx, { paymentId, amountCents: 100, alreadyRefundedCents: 0, reason: "  " })),
      code("INVALID_INPUT"),
    );
    await assert.rejects(
      db.transaction((tx) => refundPayment(tx, { paymentId, amountCents: 100, reason: "", recordedBy: null })),
      code("INVALID_INPUT"),
    );
    await assert.rejects(
      db.transaction((tx) => refundPayment(tx, { paymentId, amountCents: 1.5, reason: "x", recordedBy: null })),
      code("INVALID_INPUT"),
    );
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   The simulated card provider's refund
   ──────────────────────────────────────────────────────────────────────────*/

describe("simulated refunds", () => {
  test("only captured money can be refunded; a live hold is voided instead", async () => {
    const provider = new SimulatedPaymentProvider();
    const { paymentId } = await provider.authorize(input());
    await assert.rejects(
      db.transaction((tx) => refundPayment(tx, { paymentId, amountCents: 100, reason: "x", recordedBy: null })),
      code("NOT_REFUNDABLE"),
    );

    await provider.capture(paymentId);
    const outcome = await db.transaction((tx) =>
      refundPayment(tx, { paymentId, amountCents: 90_400, reason: "Cancelled after capture", recordedBy: null }),
    );
    assert.equal(outcome.method, "card");
    assert.equal(outcome.fullyRefunded, true);
    assert.match(outcome.providerRef, /^simref_/);
    assert.equal((await rowOf(paymentsTable, paymentId)).state, "refunded");
    await assert.rejects(provider.capture(paymentId), code("REFUNDED"));
  });

  test("a zero-amount order has nothing to refund", async () => {
    const provider = new SimulatedPaymentProvider();
    const { paymentId } = await provider.authorize(input(0));
    await assert.rejects(
      db.transaction((tx) => provider.refund(tx, { paymentId, amountCents: 1, alreadyRefundedCents: 0, reason: "x" })),
      code("REFUND_EXCEEDS_PAYMENT"),
    );
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Settling a row with the provider that made it
   ──────────────────────────────────────────────────────────────────────────*/

describe("settling an existing payment", () => {
  test("the provider can be asked inside the transaction that wrote the order", async () => {
    // Checkout may write the order and ask the provider in one transaction;
    // the uncommitted order is visible only through `tx`.
    const authorise = (provider, amountCents) =>
      db.transaction(async (tx) => {
        const [row] = await tx
          .insert(ordersTable)
          .values({ reference: `FT-TX${amountCents}`, email: "a@example.test", name: "A B", placedAt: Date.now() })
          .returning({ id: ordersTable.id });
        return provider.authorize({ ...input(amountCents), orderId: row.id }, tx);
      });
    assert.equal((await authorise(new InStorePaymentProvider(), 0)).paymentStatus, "unpaid");
    const held = await authorise(new SimulatedPaymentProvider(), 500);
    assert.equal(held.paymentStatus, "authorised");
    assert.equal((await rowOf(paymentsTable, held.paymentId)).state, "authorised");
  });

  test("a simulated hold is captured by the simulated provider even while pay in store is configured", async () => {
    const { paymentId } = await new SimulatedPaymentProvider().authorize(input());
    assert.equal(paymentProvider().id, "in_store");
    await capturePaymentById(paymentId);
    assert.equal((await rowOf(paymentsTable, paymentId)).state, "captured");
  });

  test("a hold is voided by the provider that placed it", async () => {
    const { paymentId } = await new SimulatedPaymentProvider().authorize(input());
    await voidPaymentById(paymentId, "Kaissa refused the order");
    const row = await rowOf(paymentsTable, paymentId);
    assert.equal(row.state, "voided");
    assert.equal(row.voidReason, "Kaissa refused the order");
  });

  test("a provider never settles another provider's row, and writes nothing on it", async () => {
    const { paymentId } = await db.transaction((tx) => recordCounterPayment(tx, { orderId, amountCents: 90_400 }));
    const simulated = new SimulatedPaymentProvider();
    await assert.rejects(simulated.capture(paymentId), code("PROVIDER_MISMATCH"));
    await assert.rejects(simulated.void(paymentId, "no"), code("PROVIDER_MISMATCH"));
    const row = await rowOf(paymentsTable, paymentId);
    assert.equal(row.state, "captured");
    assert.equal(row.lastError, null);

    const held = await seedPayment({ orderId, provider: "simulated", amountCents: 500 });
    await assert.rejects(new InStorePaymentProvider().capture(held.id), code("PROVIDER_MISMATCH"));
  });

  test("an unknown payment id is NOT_FOUND, and a non-id is INVALID_INPUT", async () => {
    await assert.rejects(capturePaymentById(424242), code("NOT_FOUND"));
    await assert.rejects(capturePaymentById(null), code("INVALID_INPUT"));
    await assert.rejects(voidPaymentById(-3, "x"), code("INVALID_INPUT"));
  });

  test("a row from a provider this build does not have is refused, not guessed at", async () => {
    const foreign = await seedPayment({ orderId, provider: "stripe", amountCents: 500 });
    await assert.rejects(capturePaymentById(foreign.id), code("PROVIDER_UNAVAILABLE"));
  });
});
