/**
 * The admin's order actions: work status, the internal note, and the money —
 * mark paid at the counter, refund, cancel. Driven as real requests from real
 * sessions against the migrated schema (src/test), so the role checks, the
 * locks and the conditional writes under test are the ones production runs.
 *
 *   P-005  mark paid writes a payment row; refunds write refunds rows
 *   P-021  the internal note is orders.staff_note, never orders.notes
 *   P-034  restock is a relative write capped by the ledger
 *   P-037  cancelling releases bookings, the rack and the coupon use
 *   P-038  refund / mark paid / cancel-after-paid are the owner's
 *   P-056  a Kaissa-held order — or one whose Kaissa status cannot be read —
 *          is not advanced
 */

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import "../../../test/setup.mjs";
import {
  createUser,
  outcome,
  rowOf,
  rowsOf,
  runAs,
  seedAppointment,
  seedOrder,
  seedProduct,
  seedPromotion,
  seedStorageContract,
  setupTestDatabase,
  signInAs,
  snapshotTables,
} from "../../../test/index.mjs";

setupTestDatabase();

const { sql, eq } = await import("drizzle-orm");
const schema = await import("@/db");
const {
  db,
  appointments,
  auditLog,
  inventoryMovements,
  kaissaOrders,
  orders,
  payments,
  products,
  promotionRedemptions,
  promotions,
  refunds,
  storageContracts,
} = schema;
const { advanceOrderStatus, updateOrderNotes } = await import("@/lib/admin/order-actions");
const { cancelOrder, markOrderPaid, refundOrder } = await import("@/lib/admin/money-actions");

const IDLE = { ok: false, message: null, error: null };

function form(fields) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) data.append(key, String(value));
  }
  return data;
}

let owner;
let staff;
let customer;

beforeEach(async () => {
  const privileged = { totpEnabledAt: Date.now(), password: null };
  owner = await createUser({ role: "owner", ...privileged });
  staff = await createUser({ role: "staff", ...privileged });
  customer = await createUser({ password: null, emailVerifiedAt: Date.now() });
});

/**
 * An order for four tires sold from stock: the product's shelf went 20 → 16
 * and the ledger has the sale movement, exactly as a standalone checkout
 * leaves it.
 */
async function soldOrder(overrides = {}) {
  const product = await seedProduct({ stock: 16, priceCents: 20_000, costCents: 12_000 });
  const order = await seedOrder({
    lines: [{ product, qty: 4 }],
    status: "pending",
    paymentStatus: "unpaid",
    userId: customer.id,
    notes: "Please call when ready.",
    ...overrides,
  });
  await db.insert(inventoryMovements).values({
    productId: product.id,
    sku: product.sku,
    delta: -4,
    reason: "sale",
    balanceAfter: 16,
    orderId: order.id,
    reference: order.reference,
    occurredAt: Date.now(),
  });
  return { ...order, product, totalCents: order.row.totalCents };
}

async function paidOrder(overrides = {}) {
  const order = await soldOrder(overrides);
  const result = await runAs(owner, () =>
    markOrderPaid(IDLE, form({ orderId: order.id, amountCents: order.totalCents, confirm: "1" })),
  );
  assert.equal(result.ok, true, result.error);
  return order;
}

async function stockOf(productId) {
  return (await rowOf(products, productId)).stock;
}

async function auditFor(entity, entityId) {
  return db.select().from(auditLog).where(sql`${auditLog.entity} = ${entity} and ${auditLog.entityId} = ${entityId}`);
}

/* ════════════════════════════════════════════════════════════════════════════
   Who may call what
   ══════════════════════════════════════════════════════════════════════════*/

describe("every order action refuses the callers it must", () => {
  test("anonymous and customer callers are turned away before anything is read or written", async () => {
    const order = await soldOrder();
    const customerBrowser = await signInAs(customer);
    const before = await snapshotTables(["orders", "payments", "refunds", "inventory_movements", "audit_log"]);

    const calls = [
      () => advanceOrderStatus(IDLE, form({ orderId: order.id, status: "scheduled" })),
      () => updateOrderNotes(IDLE, form({ orderId: order.id, notes: "x" })),
      () => markOrderPaid(IDLE, form({ orderId: order.id, amountCents: order.totalCents, confirm: "1" })),
      () => refundOrder(IDLE, form({ orderId: order.id, amount: "10.00", reason: "x" })),
      () => cancelOrder(IDLE, form({ orderId: order.id, reason: "x", confirm: "1" })),
    ];
    for (const call of calls) {
      const anonymous = await outcome(() => runAs(null, call));
      assert.ok(anonymous.redirect, "an anonymous caller is redirected to sign in");
      const asCustomer = await outcome(() => runAs(customerBrowser, call));
      assert.ok(asCustomer.redirect?.startsWith("/account"), `a customer is redirected away, got ${asCustomer.redirect}`);
    }
    assert.deepEqual(await snapshotTables(["orders", "payments", "refunds", "inventory_movements", "audit_log"]), before);
  });

  test("staff cannot mark paid, refund, or cancel once money has been taken", async () => {
    const unpaid = await soldOrder();
    const paid = await paidOrder();
    const staffBrowser = await signInAs(staff);
    const before = await snapshotTables(["orders", "payments", "refunds", "inventory_movements"]);

    const markPaid = await outcome(() =>
      runAs(staffBrowser, () => markOrderPaid(IDLE, form({ orderId: unpaid.id, amountCents: unpaid.totalCents, confirm: "1" }))),
    );
    assert.ok(markPaid.redirect?.startsWith("/account"), "mark paid is owner-only");

    const refund = await outcome(() =>
      runAs(staffBrowser, () => refundOrder(IDLE, form({ orderId: paid.id, amount: "10.00", reason: "x" }))),
    );
    assert.ok(refund.redirect?.startsWith("/account"), "refund is owner-only");

    const cancel = await runAs(staffBrowser, () =>
      cancelOrder(IDLE, form({ orderId: paid.id, reason: "Changed mind", confirm: "1" })),
    );
    assert.equal(cancel.ok, false);
    assert.match(cancel.error, /owner/);

    const refundWithCancel = await runAs(staffBrowser, () =>
      cancelOrder(IDLE, form({ orderId: unpaid.id, reason: "x", refund: "5.00", confirm: "1" })),
    );
    assert.equal(refundWithCancel.ok, false, "staff cannot attach a refund to a cancel");

    for (const status of ["paid", "refunded", "cancelled"]) {
      const result = await runAs(staffBrowser, () => advanceOrderStatus(IDLE, form({ orderId: paid.id, status })));
      assert.equal(result.ok, false, `staff move to ${status} is refused`);
    }
    assert.deepEqual(await snapshotTables(["orders", "payments", "refunds", "inventory_movements"]), before);
  });
});

/* ════════════════════════════════════════════════════════════════════════════
   Work status
   ══════════════════════════════════════════════════════════════════════════*/

describe("advanceOrderStatus", () => {
  test("staff move an unpaid order through the work: booked in, on the ramp, done — each move audited", async () => {
    const order = await soldOrder();
    for (const status of ["scheduled", "in_service", "fulfilled"]) {
      const result = await runAs(staff, () => advanceOrderStatus(IDLE, form({ orderId: order.id, status })));
      assert.equal(result.ok, true, result.error);
    }
    const row = await rowOf(orders, order.id);
    assert.equal(row.status, "fulfilled");
    assert.equal(row.paymentStatus, "unpaid", "finishing the work never says the money was taken");
    assert.equal(typeof row.fulfilledAt, "number");
    const history = await auditFor("order", order.id);
    assert.equal(history.length, 3);
    assert.ok(history.every((entry) => entry.userId === staff.id));
  });

  test("money moves are refused here even for the owner: they have their own forms", async () => {
    const order = await soldOrder();
    for (const status of ["paid", "cancelled"]) {
      const result = await runAs(owner, () => advanceOrderStatus(IDLE, form({ orderId: order.id, status })));
      assert.equal(result.ok, false);
    }
    const row = await rowOf(orders, order.id);
    assert.equal(row.status, "pending");
    assert.equal(row.paymentStatus, "unpaid");
    assert.equal((await rowsOf(payments)).length, 0, "no order is recorded paid without a payment row");
  });

  test("a move the map does not allow is refused, and junk statuses are refused", async () => {
    const order = await soldOrder({ status: "fulfilled" });
    for (const status of ["scheduled", "pending", "nonsense"]) {
      const result = await runAs(owner, () => advanceOrderStatus(IDLE, form({ orderId: order.id, status })));
      assert.equal(result.ok, false);
    }
    assert.equal((await rowOf(orders, order.id)).status, "fulfilled");
    const forged = await runAs(owner, () => advanceOrderStatus(IDLE, form({ orderId: 999_999, status: "scheduled" })));
    assert.equal(forged.ok, false);
  });

  test("a Kaissa-owned order cannot be advanced", async () => {
    const order = await soldOrder({ status: "paid", paymentStatus: "paid" });
    await db.insert(kaissaOrders).values({ orderId: order.id, externalOrderId: `web-${order.reference}`, requestBody: "{}", state: "sent" });
    const result = await runAs(owner, () => advanceOrderStatus(IDLE, form({ orderId: order.id, status: "fulfilled" })));
    assert.equal(result.ok, false);
    assert.match(result.error, /Kaissa/);
    assert.equal((await rowOf(orders, order.id)).status, "paid");
  });

  test("P-056: when Kaissa ownership cannot be read, the move is refused, not waved through", async () => {
    const order = await soldOrder();
    await db.execute(sql.raw(`alter table kaissa_orders rename to kaissa_orders_offline`));
    try {
      const result = await runAs(staff, () => advanceOrderStatus(IDLE, form({ orderId: order.id, status: "scheduled" })));
      assert.equal(result.ok, false);
      assert.match(result.error, /Could not confirm this order is not held by Kaissa/);
    } finally {
      await db.execute(sql.raw(`alter table kaissa_orders_offline rename to kaissa_orders`));
    }
    assert.equal((await rowOf(orders, order.id)).status, "pending");
    assert.equal((await auditFor("order", order.id)).length, 0);
  });
});

describe("updateOrderNotes (P-021)", () => {
  test("writes the internal staff note and never the customer's checkout note", async () => {
    const order = await soldOrder();
    const result = await runAs(staff, () =>
      updateOrderNotes(IDLE, form({ orderId: order.id, notes: "Rim rash on the front left, customer told." })),
    );
    assert.equal(result.ok, true, result.error);
    const row = await rowOf(orders, order.id);
    assert.equal(row.staffNote, "Rim rash on the front left, customer told.");
    assert.equal(row.notes, "Please call when ready.", "the customer's own note is untouched");
    const [entry] = await auditFor("order", order.id);
    assert.match(entry.summary, /internal note/);
  });
});

/* ════════════════════════════════════════════════════════════════════════════
   Mark paid at the counter
   ══════════════════════════════════════════════════════════════════════════*/

describe("markOrderPaid", () => {
  test("records a captured counter payment, marks the order paid, and audits it — in one go", async () => {
    const order = await paidOrder();
    const [payment] = await rowsOf(payments);
    assert.equal(payment.provider, "in_store");
    assert.equal(payment.state, "captured");
    assert.equal(payment.amountCents, order.totalCents);
    const row = await rowOf(orders, order.id);
    assert.equal(row.paymentStatus, "paid");
    assert.equal(row.status, "paid", "a pending reservation moves to paid");
    const [entry] = await auditFor("order", order.id);
    assert.equal(entry.action, "payment");
    assert.equal(entry.userId, owner.id);
  });

  test("marking paid twice at once records the money once", async () => {
    const order = await soldOrder();
    const a = await signInAs(owner);
    const b = await signInAs(owner);
    const pay = (browser) =>
      runAs(browser, () => markOrderPaid(IDLE, form({ orderId: order.id, amountCents: order.totalCents, confirm: "1" })));
    const results = await Promise.all([pay(a), pay(b)]);
    assert.equal(results.filter((result) => result.ok).length, 1);
    assert.equal((await rowsOf(payments)).length, 1);
    assert.equal((await auditFor("order", order.id)).length, 1);
  });

  test("the amount must be the total on screen, and the box must be ticked", async () => {
    const order = await soldOrder();
    const wrong = await runAs(owner, () =>
      markOrderPaid(IDLE, form({ orderId: order.id, amountCents: order.totalCents - 1, confirm: "1" })),
    );
    assert.equal(wrong.ok, false);
    assert.match(wrong.error, /changed since this page loaded/);
    const unticked = await runAs(owner, () => markOrderPaid(IDLE, form({ orderId: order.id, amountCents: order.totalCents })));
    assert.equal(unticked.ok, false);
    assert.equal((await rowsOf(payments)).length, 0);
  });

  test("a Kaissa order is paid at the Kaissa till, not here", async () => {
    const order = await soldOrder({ paymentMethod: "card" });
    // A card order on its way to Kaissa (pending, not held) is Kaissa's too.
    await db.insert(kaissaOrders).values({ orderId: order.id, externalOrderId: `web-${order.reference}`, requestBody: "{}", state: "pending" });
    const result = await runAs(owner, () =>
      markOrderPaid(IDLE, form({ orderId: order.id, amountCents: order.totalCents, confirm: "1" })),
    );
    assert.equal(result.ok, false);
    assert.equal((await rowsOf(payments)).length, 0);
  });
});

/* ════════════════════════════════════════════════════════════════════════════
   Refund
   ══════════════════════════════════════════════════════════════════════════*/

describe("refundOrder", () => {
  test("a partial refund leaves the work alone; more than is left is refused", async () => {
    const order = await paidOrder();
    const part = await runAs(owner, () => refundOrder(IDLE, form({ orderId: order.id, amount: "100.00", reason: "Price match" })));
    assert.equal(part.ok, true, part.error);
    let row = await rowOf(orders, order.id);
    assert.equal(row.refundedCents, 10_000);
    assert.equal(row.paymentStatus, "partially_refunded");
    assert.equal(row.status, "paid");

    const tooMuch = await runAs(owner, () =>
      refundOrder(IDLE, form({ orderId: order.id, amount: (order.totalCents / 100).toFixed(2), reason: "All of it" })),
    );
    assert.equal(tooMuch.ok, false);
    assert.match(tooMuch.error, /more than is left/);
    row = await rowOf(orders, order.id);
    assert.equal(row.refundedCents, 10_000);
    assert.equal((await rowsOf(refunds)).length, 1);
  });

  test("two refunds that each fit alone cannot both land", async () => {
    const order = await paidOrder();
    const sixty = ((order.totalCents * 0.6) / 100).toFixed(2);
    const a = await signInAs(owner);
    const b = await signInAs(owner);
    const refund = (browser) => runAs(browser, () => refundOrder(IDLE, form({ orderId: order.id, amount: sixty, reason: "Dup" })));
    const results = await Promise.all([refund(a), refund(b)]);
    assert.equal(results.filter((result) => result.ok).length, 1);
    assert.equal((await rowsOf(refunds)).length, 1);
    const row = await rowOf(orders, order.id);
    assert.ok(row.refundedCents <= row.totalCents);
  });

  test("restocks only what the ledger shows left the shelf, as a return movement with the true balance", async () => {
    const order = await paidOrder({ status: "pending" });
    await runAs(staff, () => advanceOrderStatus(IDLE, form({ orderId: order.id, status: "fulfilled" })));
    // Someone sells two of the same SKU meanwhile: the restock must add to that, not overwrite it.
    await db.update(products).set({ stock: 14 }).where(eq(products.id, order.product.id));

    const lineId = order.lineIds[0];
    const result = await runAs(owner, () =>
      refundOrder(IDLE, form({ orderId: order.id, amount: "200.00", reason: "One returned unfitted", [`restock:${lineId}`]: "1" })),
    );
    assert.equal(result.ok, true, result.error);
    assert.equal(await stockOf(order.product.id), 15);
    const returns = (await rowsOf(inventoryMovements)).filter((movement) => movement.reason === "return");
    assert.equal(returns.length, 1);
    assert.equal(returns[0].delta, 1);
    assert.equal(returns[0].balanceAfter, 15);
    assert.equal(returns[0].userId, owner.id);
    assert.equal((await rowsOf(refunds))[0].restocked, true);

    // Four sold, one back: four more is refused, and so is the refund that asked for it.
    const greedy = await runAs(owner, () =>
      refundOrder(IDLE, form({ orderId: order.id, amount: "10.00", reason: "x", [`restock:${lineId}`]: "4" })),
    );
    assert.equal(greedy.ok, false);
    assert.match(greedy.error, /Only 3/);
    assert.equal((await rowsOf(refunds)).length, 1, "a refused restock means no refund was recorded either");
    assert.equal(await stockOf(order.product.id), 15);
  });

  test("a line with no sale movement behind it cannot be restocked", async () => {
    const product = await seedProduct({ stock: 20 });
    const order = await seedOrder({ lines: [{ product, qty: 4 }], userId: customer.id });
    await runAs(owner, () => markOrderPaid(IDLE, form({ orderId: order.id, amountCents: order.row.totalCents, confirm: "1" })));
    const result = await runAs(owner, () =>
      refundOrder(IDLE, form({ orderId: order.id, amount: "10.00", reason: "x", [`restock:${order.lineIds[0]}`]: "4" })),
    );
    assert.equal(result.ok, false);
    assert.equal(await stockOf(product.id), 20, "no phantom tires");
    assert.equal((await rowsOf(refunds)).length, 0);
  });

  test("a full refund closes the order and releases its booking", async () => {
    const order = await paidOrder();
    const appointment = await seedAppointment({ orderId: order.id, userId: customer.id });
    const result = await runAs(owner, () =>
      refundOrder(IDLE, form({ orderId: order.id, amount: (order.totalCents / 100).toFixed(2), reason: "Cancelled by phone" })),
    );
    assert.equal(result.ok, true, result.error);
    const row = await rowOf(orders, order.id);
    assert.equal(row.status, "refunded");
    assert.equal(row.paymentStatus, "refunded");
    assert.equal((await rowsOf(payments))[0].state, "refunded");
    assert.equal((await rowOf(appointments, appointment.id)).status, "cancelled");
  });

  test("an order with no money taken has nothing to refund", async () => {
    const order = await soldOrder();
    const result = await runAs(owner, () => refundOrder(IDLE, form({ orderId: order.id, amount: "10.00", reason: "x" })));
    assert.equal(result.ok, false);
    assert.equal((await rowsOf(refunds)).length, 0);
  });

  test("amounts are taken exactly as typed: no exponent, no third decimal, a reason required", async () => {
    const order = await paidOrder();
    for (const amount of ["1e3", "12.345", "-5", "", "abc"]) {
      const result = await runAs(owner, () => refundOrder(IDLE, form({ orderId: order.id, amount, reason: "x" })));
      assert.equal(result.ok, false, `refused ${amount}`);
    }
    const noReason = await runAs(owner, () => refundOrder(IDLE, form({ orderId: order.id, amount: "10.00", reason: " " })));
    assert.equal(noReason.ok, false);
    assert.equal((await rowsOf(refunds)).length, 0);
  });
});

/* ════════════════════════════════════════════════════════════════════════════
   Cancel
   ══════════════════════════════════════════════════════════════════════════*/

describe("cancelOrder", () => {
  test("staff cancel an unpaid order: bookings, the empty rack position and the coupon use are released, tires restocked", async () => {
    const order = await soldOrder();
    const appointment = await seedAppointment({ orderId: order.id, userId: customer.id });
    const contract = await seedStorageContract({ userId: customer.id, orderId: order.id, status: "awaiting_dropoff" });
    const { promotionId } = await seedPromotion({ usageCount: 1 });
    await db.insert(promotionRedemptions).values({
      promotionId,
      orderId: order.id,
      userId: customer.id,
      amountCents: 1000,
      redeemedAt: Date.now(),
    });

    const result = await runAs(staff, () =>
      cancelOrder(IDLE, form({ orderId: order.id, reason: "Wrong size", confirm: "1", [`restock:${order.lineIds[0]}`]: "4" })),
    );
    assert.equal(result.ok, true, result.error);

    const row = await rowOf(orders, order.id);
    assert.equal(row.status, "cancelled");
    assert.equal(typeof row.cancelledAt, "number");
    assert.equal((await rowOf(appointments, appointment.id)).status, "cancelled");
    assert.equal((await rowOf(storageContracts, contract.id)).status, "cancelled");
    assert.equal((await rowsOf(promotionRedemptions)).length, 0);
    assert.equal((await rowOf(promotions, promotionId)).usageCount, 0);
    assert.equal(await stockOf(order.product.id), 20);
    const [entry] = await auditFor("order", order.id);
    assert.equal(entry.action, "cancel");
  });

  test("the owner cancels a paid order and refunds it in the same step", async () => {
    const order = await paidOrder();
    const result = await runAs(owner, () =>
      cancelOrder(
        IDLE,
        form({ orderId: order.id, reason: "Customer moved away", confirm: "1", refund: (order.totalCents / 100).toFixed(2) }),
      ),
    );
    assert.equal(result.ok, true, result.error);
    const row = await rowOf(orders, order.id);
    assert.equal(row.status, "cancelled");
    assert.equal(row.paymentStatus, "refunded");
    assert.equal(row.refundedCents, order.totalCents);
    assert.equal((await rowsOf(refunds)).length, 1);
  });

  test("a cancelled order cannot be cancelled again, and a Kaissa order is cancelled in Kaissa", async () => {
    const order = await soldOrder({ status: "cancelled" });
    const again = await runAs(owner, () => cancelOrder(IDLE, form({ orderId: order.id, reason: "x", confirm: "1" })));
    assert.equal(again.ok, false);

    const kaissa = await soldOrder();
    await db.insert(kaissaOrders).values({ orderId: kaissa.id, externalOrderId: `web-${kaissa.reference}`, requestBody: "{}", state: "sent" });
    const refused = await runAs(owner, () => cancelOrder(IDLE, form({ orderId: kaissa.id, reason: "x", confirm: "1" })));
    assert.equal(refused.ok, false);
    assert.match(refused.error, /Kaissa/);
    assert.equal((await rowOf(orders, kaissa.id)).status, "pending");
  });

  test("two cancels at once restock the set once", async () => {
    const order = await soldOrder();
    const a = await signInAs(staff);
    const b = await signInAs(owner);
    const cancel = (browser) =>
      runAs(browser, () =>
        cancelOrder(IDLE, form({ orderId: order.id, reason: "Dup", confirm: "1", [`restock:${order.lineIds[0]}`]: "4" })),
      );
    const results = await Promise.all([cancel(a), cancel(b)]);
    assert.equal(results.filter((result) => result.ok).length, 1);
    assert.equal(await stockOf(order.product.id), 20);
    assert.equal((await rowsOf(inventoryMovements)).filter((movement) => movement.reason === "return").length, 1);
  });
});

/* ════════════════════════════════════════════════════════════════════════════
   A pay-in-store reservation held back from Kaissa is the website's
   ══════════════════════════════════════════════════════════════════════════*/

describe("a held pay-in-store reservation (Kaissa mode, never sent)", () => {
  async function heldReservation() {
    const order = await soldOrder({ paymentMethod: "pay_in_store" });
    await db.insert(kaissaOrders).values({
      orderId: order.id,
      externalOrderId: `web-${order.reference}`,
      requestBody: "{}",
      state: "pending",
      lastErrorCode: "PAY_IN_STORE",
    });
    return order;
  }

  test("staff book it in and finish it; the owner marks it paid", async () => {
    const order = await heldReservation();
    for (const status of ["scheduled", "fulfilled"]) {
      const result = await runAs(staff, () => advanceOrderStatus(IDLE, form({ orderId: order.id, status })));
      assert.equal(result.ok, true, result.error);
    }
    const paid = await runAs(owner, () =>
      markOrderPaid(IDLE, form({ orderId: order.id, amountCents: order.totalCents, confirm: "1" })),
    );
    assert.equal(paid.ok, true, paid.error);
    const row = await rowOf(orders, order.id);
    assert.equal(row.status, "fulfilled");
    assert.equal(row.paymentStatus, "paid");
    const [kaissa] = await rowsOf(kaissaOrders);
    assert.equal(kaissa.state, "pending", "the Kaissa row stays held: nothing is sent");
    assert.equal(kaissa.paymentId, null);
  });

  test("staff cancel it, and its booking is released", async () => {
    const order = await heldReservation();
    const appointment = await seedAppointment({ orderId: order.id, userId: customer.id });
    const result = await runAs(staff, () => cancelOrder(IDLE, form({ orderId: order.id, reason: "No-show", confirm: "1" })));
    assert.equal(result.ok, true, result.error);
    assert.equal((await rowOf(orders, order.id)).status, "cancelled");
    assert.equal((await rowOf(appointments, appointment.id)).status, "cancelled");
  });

  test("once Kaissa has the order (sent), it is Kaissa's again", async () => {
    const order = await heldReservation();
    await db.update(kaissaOrders).set({ state: "sent" });
    const result = await runAs(staff, () => advanceOrderStatus(IDLE, form({ orderId: order.id, status: "scheduled" })));
    assert.equal(result.ok, false);
    assert.match(result.error, /Kaissa/);
  });
});
