/**
 * The independent reviews of this unit (money/concurrency and authority),
 * one test per finding, plus the owner's decisions D1 (the season fee at
 * intake) and D2 (internal notes). Each asserts the corrected behaviour; the
 * reviewers' probes asserted the old one.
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
  seedPayment,
  seedProduct,
  seedStorageContract,
  setupTestDatabase,
  signInAs,
  withEnv,
} from "../../../test/index.mjs";

setupTestDatabase();

const { sql, eq } = await import("drizzle-orm");
const schema = await import("@/db");
const {
  db,
  appointments,
  auditLog,
  consentEvents,
  emailOutbox,
  inventoryMovements,
  orders,
  payments,
  products,
  refunds,
  storageContracts,
  users,
} = schema;
const { cancelOrder, markOrderPaid, refundOrder, returnOrderGoods } = await import("@/lib/admin/money-actions");
const { advanceOrderStatus } = await import("@/lib/admin/order-actions");
const { parseDollarsStrict } = await import("@/lib/admin/order-effects");
const { createStorageContract, sendStorageReminder, setCounterAccountEmail } = await import(
  "@/lib/admin/storage-actions"
);
const { updateAppointmentStatus } = await import("@/lib/admin/appointment-actions");
const { sendCustomerResetLinkAction } = await import("@/lib/admin/customer-actions");
const { queueEmail, sendAuthEmail } = await import("@/lib/email/outbox");
const { sendStorageReminders } = await import("@/lib/jobs/storage-reminders");
const { csvCell } = await import("@/app/admin/exports/csv");
const customersRoute = await import("@/app/admin/exports/customers/route");
const { storageSeasonOptions } = await import("@/components/shop/scheduling");

const IDLE = { ok: false, message: null, error: null };
const FIELD_IDLE = { ok: false, errors: {}, message: null };
const LINKS = { APP_ENCRYPTION_KEY: "ab".repeat(32), SITE_ORIGIN: "https://shop.example.test" };
const DAY = 86_400_000;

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
  customer = await createUser({ password: null, emailVerifiedAt: Date.now(), name: "Priya Shah", email: "priya@example.test" });
});

async function soldOrder(overrides = {}) {
  const product = await seedProduct({ stock: 16, priceCents: 20_000 });
  const order = await seedOrder({ lines: [{ product, qty: 4 }], userId: customer.id, ...overrides });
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

async function pay(order) {
  const result = await runAs(owner, () =>
    markOrderPaid(IDLE, form({ orderId: order.id, amountCents: order.totalCents, confirm: "1" })),
  );
  assert.equal(result.ok, true, result.error);
}

const stockOf = async (id) => (await rowOf(products, id)).stock;
const auditWhere = (condition) => db.select().from(auditLog).where(condition);

/* ── 1 ─────────────────────────────────────────────────────────────────── */

describe("1. amounts: a comma is only a thousands separator", () => {
  test("'12,50' is refused, not read as $1,250.00; '1,250.00' is $1,250.00", async () => {
    assert.equal(parseDollarsStrict("12,50"), null);
    assert.equal(parseDollarsStrict("1,2,3"), null);
    assert.equal(parseDollarsStrict(",,5"), null);
    assert.equal(parseDollarsStrict("1,250.00"), 125_000);
    assert.equal(parseDollarsStrict("$1,250"), 125_000);
    assert.equal(parseDollarsStrict("12.50"), 1250);

    const order = await soldOrder({ fulfilment: "pickup" });
    await pay(order);
    const result = await runAs(owner, () => refundOrder(IDLE, form({ orderId: order.id, amount: "12,50", reason: "goodwill" })));
    assert.equal(result.ok, false);
    assert.equal((await rowsOf(refunds)).length, 0);
  });
});

/* ── 2 ─────────────────────────────────────────────────────────────────── */

describe("2. fitted tires are never restocked", () => {
  test("a fulfilled install order: a refund asking to restock is refused, and nothing is recorded", async () => {
    const order = await soldOrder({ fulfilment: "install" });
    await pay(order);
    await runAs(staff, () => advanceOrderStatus(IDLE, form({ orderId: order.id, status: "fulfilled" })));
    const result = await runAs(owner, () =>
      refundOrder(IDLE, form({ orderId: order.id, amount: "50.00", reason: "x", [`restock:${order.lineIds[0]}`]: "4" })),
    );
    assert.equal(result.ok, false);
    assert.match(result.error, /may be on the car/);
    assert.equal(await stockOf(order.product.id), 16);
    assert.equal((await rowsOf(refunds)).length, 0);
  });

  test("an install order whose appointment was checked in: a cancel asking to restock is refused", async () => {
    const order = await soldOrder({ fulfilment: "install" });
    await seedAppointment({ orderId: order.id, userId: customer.id, status: "in_service" });
    const result = await runAs(staff, () =>
      cancelOrder(IDLE, form({ orderId: order.id, reason: "x", confirm: "1", [`restock:${order.lineIds[0]}`]: "4" })),
    );
    assert.equal(result.ok, false);
    assert.equal((await rowOf(orders, order.id)).status, "pending");
    assert.equal(await stockOf(order.product.id), 16);
  });

  test("an install order on the ramp (in service): a cancel asking to restock is refused", async () => {
    const order = await soldOrder({ fulfilment: "install", status: "in_service" });
    const result = await runAs(staff, () =>
      cancelOrder(IDLE, form({ orderId: order.id, reason: "walked out", confirm: "1", [`restock:${order.lineIds[0]}`]: "4" })),
    );
    assert.equal(result.ok, false);
    assert.equal((await rowOf(orders, order.id)).status, "in_service");
    assert.equal(await stockOf(order.product.id), 16);
  });

  test("an install order that was started and later cancelled is still never restocked", async () => {
    const order = await soldOrder({ fulfilment: "install" });
    await runAs(staff, () => advanceOrderStatus(IDLE, form({ orderId: order.id, status: "in_service" })));
    const cancelled = await runAs(staff, () => cancelOrder(IDLE, form({ orderId: order.id, reason: "walked out", confirm: "1" })));
    assert.equal(cancelled.ok, true, cancelled.error);
    const late = await runAs(owner, () =>
      returnOrderGoods(IDLE, form({ orderId: order.id, reason: "x", [`restock:${order.lineIds[0]}`]: "4" })),
    );
    assert.equal(late.ok, false);
    assert.equal(await stockOf(order.product.id), 16);
  });

  test("a pickup order that was never fitted can still be restocked", async () => {
    const order = await soldOrder({ fulfilment: "pickup" });
    const result = await runAs(staff, () =>
      cancelOrder(IDLE, form({ orderId: order.id, reason: "x", confirm: "1", [`restock:${order.lineIds[0]}`]: "4" })),
    );
    assert.equal(result.ok, true, result.error);
    assert.equal(await stockOf(order.product.id), 20);
  });
});

/* ── 3 ─────────────────────────────────────────────────────────────────── */

describe("3. return goods to stock on a closed order", () => {
  test("after a full refund without restock, the owner returns the set: capped, audited, owner only", async () => {
    const order = await soldOrder({ fulfilment: "pickup" });
    await pay(order);
    const full = (order.totalCents / 100).toFixed(2);
    await runAs(owner, () => refundOrder(IDLE, form({ orderId: order.id, amount: full, reason: "changed mind" })));
    assert.equal((await rowOf(orders, order.id)).status, "refunded");

    const asStaff = await outcome(() =>
      runAs(staff, () =>
        returnOrderGoods(IDLE, form({ orderId: order.id, reason: "came back", [`restock:${order.lineIds[0]}`]: "4" })),
      ),
    );
    assert.ok(asStaff.redirect?.startsWith("/account"), "owner only");
    assert.equal(await stockOf(order.product.id), 16);

    const result = await runAs(owner, () =>
      returnOrderGoods(IDLE, form({ orderId: order.id, reason: "came back unmounted", [`restock:${order.lineIds[0]}`]: "4" })),
    );
    assert.equal(result.ok, true, result.error);
    assert.equal(await stockOf(order.product.id), 20);
    const [entry] = await auditWhere(sql`${auditLog.action} = 'restock'`);
    assert.equal(entry.entityId, order.id);
    assert.equal(entry.userId, owner.id);

    const again = await runAs(owner, () =>
      returnOrderGoods(IDLE, form({ orderId: order.id, reason: "x", [`restock:${order.lineIds[0]}`]: "1" })),
    );
    assert.equal(again.ok, false, "nothing left to return");
    assert.equal(await stockOf(order.product.id), 20);
  });

  test("an open order is restocked with its refund or cancel, not here", async () => {
    const order = await soldOrder({ fulfilment: "pickup" });
    const result = await runAs(owner, () =>
      returnOrderGoods(IDLE, form({ orderId: order.id, reason: "x", [`restock:${order.lineIds[0]}`]: "4" })),
    );
    assert.equal(result.ok, false);
    assert.equal(await stockOf(order.product.id), 16);
  });
});

/* ── 4 and 10 ──────────────────────────────────────────────────────────── */

describe("4 + 10. the reminder email waits for its window and for a confirmed address", () => {
  async function remindable(endsAt, verified = true) {
    await db
      .update(users)
      .set({ marketingOptIn: true, emailVerifiedAt: verified ? Date.now() : null })
      .where(eq(users.id, customer.id));
    return seedStorageContract({ userId: customer.id, endsAt, status: "active" });
  }

  test("140 days early is refused and nothing is stamped, so the job still sends it in the window", async () => {
    const endsAt = Date.now() + 140 * DAY;
    const contract = await remindable(endsAt);
    await withEnv(LINKS, async () => {
      const early = await runAs(staff, () => sendStorageReminder(IDLE, form({ contractId: contract.id })));
      assert.equal(early.ok, false);
      assert.match(early.error, /can go from/);
      assert.equal((await rowOf(storageContracts, contract.id)).reminderSentAt, null);
      const report = await sendStorageReminders({ now: endsAt - 10 * DAY });
      assert.equal(report.sent, 1);
    });
  });

  test("an unconfirmed address is not emailed", async () => {
    const contract = await remindable(Date.now() + 5 * DAY, false);
    await withEnv(LINKS, async () => {
      const result = await runAs(staff, () => sendStorageReminder(IDLE, form({ contractId: contract.id })));
      assert.equal(result.ok, false);
      assert.match(result.error, /not been confirmed/);
    });
    assert.equal((await rowsOf(emailOutbox)).length, 0);
  });

  test("a walk-in with an email gets a claim link at intake; reminders wait until it is used", async () => {
    await seedProduct({ kind: "service", sku: "SVC-STORAGE-SEASON", category: "storage", priceCents: 12_000 });
    const season = storageSeasonOptions()[0];
    await withEnv(LINKS, () =>
      outcome(() =>
        runAs(staff, () =>
          createStorageContract(
            FIELD_IDLE,
            form({
              customerMode: "new",
              newName: "Walk In",
              newEmail: "walk.in@example.test",
              reminders: "1",
              vehicleMode: "none",
              tireCount: "4",
              season: season.key,
              status: "active",
              bay: "A-02-02",
            }),
          ),
        ),
      ),
    );
    const [account] = await db.select().from(users).where(eq(users.email, "walk.in@example.test"));
    assert.equal(account.emailVerifiedAt, null);
    const claim = await db.select().from(emailOutbox).where(eq(emailOutbox.toAddress, "walk.in@example.test"));
    assert.equal(claim.length, 1);
    assert.equal(claim[0].kind, "password_reset");
    assert.equal(claim[0].category, "auth");
  });
});

/* ── 5 ─────────────────────────────────────────────────────────────────── */

describe("5. mark paid records what the till took, fee and all", () => {
  test("the payment row is the order total; the audit line names the recycling fee and its HST", async () => {
    const order = await soldOrder({ fulfilment: "pickup" });
    await pay(order);
    const [payment] = await rowsOf(payments);
    assert.equal(payment.amountCents, order.totalCents);
    const [entry] = await auditWhere(sql`${auditLog.action} = 'payment'`);
    const after = JSON.parse(entry.after);
    // Four tires at $5.85, and 13% HST on the $23.40: $3.04.
    assert.equal(after.ecoFeeCollectedCents, 2340);
    assert.equal(after.ecoFeeTaxCollectedCents, 304);
    assert.equal(after.collectedAtCounterCents, order.totalCents + 2340 + 304);
    assert.match(entry.summary, /recycling fee/);
  });
});

/* ── 6 ─────────────────────────────────────────────────────────────────── */

describe("6. re-booking a cancelled appointment", () => {
  test("into a slot that has passed is refused", async () => {
    const past = Date.now() - 3 * DAY;
    const appointment = await seedAppointment({ startsAt: past, endsAt: past + 3_600_000, status: "cancelled" });
    const result = await runAs(staff, () => updateAppointmentStatus(IDLE, form({ appointmentId: appointment.id, status: "booked" })));
    assert.equal(result.ok, false);
    assert.equal((await rowOf(appointments, appointment.id)).status, "cancelled");
  });

  test("for an order that was cancelled is refused", async () => {
    const order = await seedOrder({ userId: customer.id, status: "cancelled" });
    const appointment = await seedAppointment({ orderId: order.id, status: "cancelled" });
    const result = await runAs(staff, () => updateAppointmentStatus(IDLE, form({ appointmentId: appointment.id, status: "booked" })));
    assert.equal(result.ok, false);
    assert.match(result.error, /cancelled/);
    assert.equal((await rowOf(appointments, appointment.id)).status, "cancelled");
  });
});

/* ── 7 ─────────────────────────────────────────────────────────────────── */

describe("7. a walk-in's placeholder address is never mailed", () => {
  async function walkIn() {
    return createUser({ password: null, name: "No Email", email: "walk-in-abc123@counter.invalid" });
  }

  test("queueEmail and sendAuthEmail refuse a placeholder recipient and write nothing", async () => {
    const id = await queueEmail({ kind: "storage_reminder", to: "walk-in-x@counter.invalid", subject: "s", text: "t" });
    assert.equal(id, null);
    const auth = await sendAuthEmail({ kind: "password_reset", to: "closed-1@account.invalid", subject: "s", text: "t" });
    assert.deepEqual(auth, { sent: false, outboxId: null });
    assert.equal((await rowsOf(emailOutbox)).length, 0);
  });

  test("staff cannot send a reset link to a placeholder", async () => {
    const account = await walkIn();
    const result = await withEnv(LINKS, () =>
      runAs(staff, () => sendCustomerResetLinkAction(IDLE, form({ userId: account.id }))),
    );
    assert.equal(result.ok, false);
    assert.equal((await rowsOf(emailOutbox)).length, 0);
  });

  test("the owner gives the account its real address: unconfirmed, consent recorded, a claim link sent", async () => {
    const account = await walkIn();
    const asStaff = await outcome(() =>
      runAs(staff, () => setCounterAccountEmail(IDLE, form({ userId: account.id, email: "real@example.test" }))),
    );
    assert.ok(asStaff.redirect?.startsWith("/account"), "owner only");

    const result = await withEnv(LINKS, () =>
      runAs(owner, () => setCounterAccountEmail(IDLE, form({ userId: account.id, email: "Real@Example.test", reminders: "1" }))),
    );
    assert.equal(result.ok, true, result.error);
    const row = await rowOf(users, account.id);
    assert.equal(row.email, "real@example.test");
    assert.equal(row.emailVerifiedAt, null);
    const [consent] = await db.select().from(consentEvents).where(eq(consentEvents.userId, account.id));
    assert.equal(consent.action, "granted");
    assert.equal(consent.recordedBy, owner.id);
    const [claim] = await db.select().from(emailOutbox).where(eq(emailOutbox.toAddress, "real@example.test"));
    assert.equal(claim.kind, "password_reset");

    const again = await runAs(owner, () => setCounterAccountEmail(IDLE, form({ userId: customer.id, email: "x@example.test" })));
    assert.equal(again.ok, false, "a real address is never overwritten here");
    assert.equal((await rowOf(users, customer.id)).email, "priya@example.test");
  });
});

/* ── 8 and 9 ───────────────────────────────────────────────────────────── */

describe("8. CSV cells cannot be split into a formula", () => {
  test("semicolons, tabs, leading spaces and full-width forms are neutralised", () => {
    assert.equal(csvCell("Bob;=1+1"), '"Bob;=1+1"');
    assert.equal(csvCell("x\t=1+1"), '"x\t=1+1"');
    assert.equal(csvCell(" =1+1"), "' =1+1");
    assert.equal(csvCell("＝1+1"), "'＝1+1");
    assert.equal(csvCell("+1 416"), "'+1 416");
  });
});

describe("9. exports refuse a download started from another site", () => {
  test("cross-site: 404, no audit line; same-origin: served", async () => {
    const browser = await signInAs(owner);
    const crossSite = await runAs(browser, () => customersRoute.GET(), { headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(crossSite.status, 404);
    assert.equal((await auditWhere(sql`${auditLog.entity} = 'export'`)).length, 0);

    const sameOrigin = await runAs(browser, () => customersRoute.GET(), { headers: { "sec-fetch-site": "same-origin" } });
    assert.equal(sameOrigin.status, 200);
    await sameOrigin.text();
    assert.equal((await auditWhere(sql`${auditLog.entity} = 'export'`)).length, 1);
  });
});

/* ── 11 ────────────────────────────────────────────────────────────────── */

describe("11. releasing a card hold after a cancel is audited", () => {
  test("the owner cancels an order with a live hold: the hold is voided and a 'void' line is written", async () => {
    const order = await seedOrder({ userId: customer.id, paymentStatus: "authorised" });
    const hold = await seedPayment({ orderId: order.id, amountCents: order.row.totalCents });
    const result = await runAs(owner, () => cancelOrder(IDLE, form({ orderId: order.id, reason: "x", confirm: "1" })));
    assert.equal(result.ok, true, result.error);
    assert.equal((await rowOf(payments, hold.id)).state, "voided");
    const [entry] = await auditWhere(sql`${auditLog.action} = 'void'`);
    assert.equal(entry.entityId, order.id);
    assert.match(entry.summary, /Released the card hold/);
  });
});

/* ── D1 ────────────────────────────────────────────────────────────────── */

describe("D1. the season fee at intake", () => {
  function intake(fields) {
    return form({
      customerMode: "existing",
      customerId: customer.id,
      vehicleMode: "none",
      tireCount: "4",
      season: storageSeasonOptions()[0].key,
      status: "active",
      bay: "B-01-01",
      ...fields,
    });
  }

  test("staff: a different fee (even $0) is refused; a blank fee is the catalogue's standard price", async () => {
    await seedProduct({ kind: "service", sku: "SVC-STORAGE-SEASON", category: "storage", priceCents: 8_995 });
    const zero = await runAs(staff, () => createStorageContract(FIELD_IDLE, intake({ price: "0.00" })));
    assert.equal(zero.ok, false);
    assert.ok(zero.errors.price);
    assert.equal((await rowsOf(storageContracts)).length, 0);

    const standard = await outcome(() => runAs(staff, () => createStorageContract(FIELD_IDLE, intake({ price: "" }))));
    assert.ok(standard.redirect);
    assert.equal((await rowsOf(storageContracts))[0].priceCents, 8_995);
  });

  test("the owner may write another fee", async () => {
    await seedProduct({ kind: "service", sku: "SVC-STORAGE-SEASON", category: "storage", priceCents: 8_995 });
    const result = await outcome(() => runAs(owner, () => createStorageContract(FIELD_IDLE, intake({ price: "50.00" }))));
    assert.ok(result.redirect);
    assert.equal((await rowsOf(storageContracts))[0].priceCents, 5_000);
  });

  test("with no standard fee in the catalogue, staff cannot write a contract at all", async () => {
    const result = await runAs(staff, () => createStorageContract(FIELD_IDLE, intake({ price: "89.95" })));
    assert.equal(result.ok, false);
    assert.match(result.errors.price, /owner sets the fee/);
  });
});
