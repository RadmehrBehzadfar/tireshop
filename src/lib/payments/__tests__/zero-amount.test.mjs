/**
 * src/lib/payments/simulated.ts — an order that owes nothing.
 *
 * The promotions engine can take a cart to zero (a fully discounted set), and
 * spec section 6.4 step 3 says to authorise `channel_total`. There is no such
 * thing as a hold on nothing, so the provider settles it instead of refusing
 * it — which is what used to happen, and it threw the whole checkout away.
 *
 * A negative amount is still refused: that is a bug in the caller, never an
 * order.
 *
 * Runs against the shared Postgres harness (src/test): a migrated in-memory
 * database, emptied before every test.
 */

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import "../../../test/setup.mjs";
import { rowOf, rowsOf, seedOrder, setupTestDatabase } from "../../../test/index.mjs";

setupTestDatabase();

const { PaymentError, SimulatedPaymentProvider } = await import("@/lib/payments");
const { payments } = await import("@/db");

let provider;
let orderId;

beforeEach(async () => {
  provider = new SimulatedPaymentProvider();
  ({ id: orderId } = await seedOrder({
    reference: "FT-ZER0A1",
    fulfilment: "pickup",
    subtotalCents: 0,
    taxCents: 0,
    totalCents: 0,
  }));
});

const paymentRow = (id) => rowOf(payments, id);

function authorize(amountCents) {
  return provider.authorize({
    amountCents,
    orderId,
    orderReference: "FT-ZER0A1",
    customerEmail: "sarah@example.test",
  });
}

test("zero is settled rather than refused, and holds nothing", async () => {
  const authorisation = await authorize(0);

  assert.equal(authorisation.expiresAt, null, "there is no hold, so nothing can lapse");
  const row = await paymentRow(authorisation.paymentId);
  assert.equal(row.amountCents, 0);
  assert.equal(row.state, "captured");
  assert.equal(typeof row.capturedAt, "number");
});

test("capturing an order that owed nothing takes nothing and does not throw", async () => {
  const { paymentId } = await authorize(0);

  await provider.capture(paymentId);
  await provider.capture(paymentId);

  const row = await paymentRow(paymentId);
  assert.equal(row.state, "captured");
  assert.equal(row.amountCents, 0);
  assert.equal(row.lastError, null, "a no-op is not a refusal to report to the shop");
});

test("voiding an order that owed nothing is a no-op, not a refusal", async () => {
  // Kaissa refusing a free order must not have the shop chasing a hold that
  // never existed (order-sync turns a thrown void into an email to staff).
  const { paymentId } = await authorize(0);

  await provider.void(paymentId, "Kaissa refused the order: VAL_ORDER_UNFULFILLABLE");

  const row = await paymentRow(paymentId);
  assert.equal(row.state, "captured");
  assert.equal(row.lastError, null);
});

test("a negative amount is still refused", async () => {
  await assert.rejects(authorize(-1), (error) => {
    assert.ok(error instanceof PaymentError);
    assert.equal(error.code, "INVALID_INPUT");
    return true;
  });
  assert.equal((await rowsOf(payments)).length, 0, "nothing is written for a bad amount");
});

test("a fraction of a cent is still refused", async () => {
  await assert.rejects(authorize(1999.5), (error) => error instanceof PaymentError);
});

test("an amount that is owed still takes a real hold", async () => {
  const authorisation = await authorize(102_360);

  const row = await paymentRow(authorisation.paymentId);
  assert.equal(row.state, "authorised");
  assert.equal(row.amountCents, 102_360);
  assert.ok(row.expiresAt > Date.now(), "a real hold lapses");

  await provider.capture(authorisation.paymentId);
  assert.equal((await paymentRow(authorisation.paymentId)).state, "captured");
  await assert.rejects(provider.void(authorisation.paymentId, "too late"), (error) => {
    assert.equal(error.code, "CAPTURED");
    return true;
  });
});
