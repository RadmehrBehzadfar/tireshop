/**
 * The admin read side, against the real migrated schema in PGlite.
 *
 * What this file is for, finding by finding:
 *
 *   P-015  every read comes back with its camelCase keys (a key snapshot per
 *          row shape), and every sort key runs — an ORDER BY naming an alias
 *          Postgres folded would fail with "column does not exist".
 *   P-016  no numeric field anywhere in any result is a string.
 *   P-017  boolean columns are read and filtered as booleans.
 *   P-053  search is case-insensitive, and `%`/`_` are taken literally.
 *   P-054  the product page's DISTINCT + ORDER BY runs.
 *   P-055  NULLs sort last in the admin sorts that can meet them.
 *   P-056  kaissaOrderFor fails closed; the order page degrades to read-only.
 *   P-060  lists are paged and the simulator and lookups are bounded.
 *   P-066  the tax summary and the CSV exports.
 *   P-067  revenue is money taken, net of refunds; unpaid is reported apart.
 *   P-087  a margin past $2,147.48 a unit does not overflow.
 *   P-091  the chat viewer is owner-only and bounded by retention.
 *   P-092  closed accounts and staff/owner rows stay out of customer screens.
 *   and    /admin/emails never returns an auth email's body, and withholds
 *          auth rows from staff entirely.
 */

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import "../../../test/setup.mjs";
import {
  createUser,
  outcome,
  runAs,
  seedAppointment,
  seedOrder,
  seedProduct,
  seedPromotion,
  seedStorageContract,
  setupTestDatabase,
  signInAs,
} from "../../../test/index.mjs";

setupTestDatabase();

const { sql } = await import("drizzle-orm");
const schema = await import("@/db");
const { db, rows } = schema;
const Q = await import("@/lib/admin/queries");
const { addDays, shopTime, startOfDay, startOfMonth } = await import("@/lib/admin/time");
const { SETUP_ERROR_SUFFIX } = await import("@/lib/email/providers");
const { AUTH_BODY_PLACEHOLDER } = await import("@/lib/email/kinds");
const { csvCell, csvLine } = await import("@/app/admin/exports/csv");

const DAY = 86_400_000;

/* ────────────────────────────────────────────────────────────────────────────
   The shop every test starts from
   ──────────────────────────────────────────────────────────────────────────*/

let shop;

async function seedShop() {
  const now = Date.now();
  const at = (days) => now - days * DAY;
  const privileged = { totpEnabledAt: now, password: null };

  const owner = await createUser({ role: "owner", name: "Olive Owner", ...privileged });
  const staff = await createUser({ role: "staff", name: "Sam Staff", ...privileged });
  const alice = await createUser({ name: "Alice Osei", email: "alice@example.test", city: "Markham", password: null });
  const bob = await createUser({ name: "Bob Tran", email: "bob@example.test", password: null });
  const carol = await createUser({ name: "Carol Nobuys", email: "carol@example.test", password: null });
  const erin = await createUser({ name: "Erin Trade", accountType: "trade", password: null });
  const closed = await createUser({
    name: "Closed account",
    email: "closed-1@account.invalid",
    deletedAt: at(3),
    password: null,
  });

  const tire = await seedProduct({ sku: "TRC-A", name: "Torch A", priceCents: 20000, costCents: 12000, stock: 3 });
  const inactive = await seedProduct({ sku: "TRC-OFF", name: "Torch Off", stock: 1, active: false });
  // A wheel-and-tire package: $5,000 with a $1 cost, so (price - cost) * 10000 > 2^31.
  const packageSku = await seedProduct({ sku: "PKG-BIG", name: "Package", priceCents: 500_000, costCents: 100, stock: 10 });
  const service = await seedProduct({ kind: "service", sku: "SVC-MOUNT", name: "Mount and balance", priceCents: 2500 });

  // Alice: two paid orders (a repeat customer), one unpaid reservation, one cancelled.
  const alicePaid1 = await seedOrder({
    userId: alice.id, name: alice.name, email: alice.email,
    status: "fulfilled", paymentStatus: "paid", placedAt: at(20), paidAt: at(20),
    lines: [{ product: tire, qty: 4 }],
  });
  const alicePaid2 = await seedOrder({
    userId: alice.id, name: alice.name, email: alice.email, notes: "Please torque by hand",
    status: "paid", paymentStatus: "paid", placedAt: at(5), paidAt: at(5), ecoFeeCents: 2340,
    lines: [{ product: tire, qty: 2 }, { product: service, qty: 1 }],
  });
  const alicePending = await seedOrder({
    userId: alice.id, name: alice.name, email: alice.email,
    status: "pending", paymentStatus: "unpaid", placedAt: at(1),
    lines: [{ product: tire, qty: 4 }],
  });
  await seedOrder({
    userId: alice.id, name: alice.name, email: alice.email,
    status: "cancelled", paymentStatus: "voided", placedAt: at(10),
    lines: [{ product: tire, qty: 4 }],
  });
  // Bob: one paid order, partly refunded.
  const bobPaid = await seedOrder({
    userId: bob.id, name: bob.name, email: bob.email,
    status: "fulfilled", paymentStatus: "partially_refunded", placedAt: at(8), paidAt: at(8),
    refundedCents: 5000,
    lines: [{ product: tire, qty: 1 }],
  });
  await db.insert(schema.refunds).values({
    orderId: bobPaid.id, amountCents: 5000, method: "in_store", reason: "Pricing error", recordedBy: owner.id,
    createdAt: at(7), updatedAt: at(7),
  });
  // A guest, paid.
  const guestPaid = await seedOrder({
    name: "Guest Gwen", email: "gwen@example.test",
    status: "paid", paymentStatus: "paid", placedAt: at(2), paidAt: at(2),
    lines: [{ product: packageSku, qty: 1 }],
  });

  // Promotion on the tire, redeemed on Alice's second order.
  const promo = await seedPromotion({
    name: "Winter set",
    rules: [
      { ruleType: "target", scope: "product", selectorKind: "sku", selectorValue: tire.sku },
      { ruleType: "benefit", benefitKind: "percent", percentBps: 1000, applyTo: "each" },
    ],
    coupon: "WINTER10",
  });
  await db.insert(schema.orderDiscounts).values({
    orderId: alicePaid2.id, promotionId: promo.promotionId, code: "WINTER10", label: "Winter set",
    amountCents: 4000, scope: "line", sku: tire.sku,
  });
  await db.insert(schema.promotionRedemptions).values({
    promotionId: promo.promotionId, couponId: promo.couponId, orderId: alicePaid2.id, userId: alice.id,
    code: "WINTER10", amountCents: 4000, redeemedAt: at(5),
  });

  // Storage: one live and renewing soon, one ready to swap, one long finished.
  const liveContract = await seedStorageContract({
    userId: alice.id, bay: "B-01-01", status: "active", autoRenew: true, endsAt: now + 30 * DAY, priceCents: 12000,
  });
  await seedStorageContract({ userId: bob.id, bay: "C-02-01", status: "ready_for_swap", endsAt: now + 10 * DAY });
  const finishedContract = await seedStorageContract({
    userId: bob.id, bay: "C-09-09", status: "completed", startsAt: at(400), endsAt: at(200),
  });

  // Appointments: today, tomorrow, and one in the past.
  const todayNoon = startOfDay(now) + 12 * 3_600_000;
  await seedAppointment({ userId: alice.id, orderId: alicePaid2.id, startsAt: todayNoon, bay: 2 });
  await seedAppointment({ userId: bob.id, startsAt: todayNoon + DAY, bay: 1 });
  await seedAppointment({ userId: bob.id, startsAt: todayNoon - 30 * DAY, bay: 3, status: "completed" });

  // Email: a customer confirmation, an OLD auth row that still has a live
  // reset link in its body, and a row held by a provider setup refusal.
  await db.insert(schema.emailOutbox).values([
    {
      kind: "order_confirmation", category: "transactional", toAddress: alice.email,
      subject: "Your order is in", bodyText: "Thanks Alice. Order torque-note inside.",
      orderId: alicePaid2.id, status: "sent", sentAt: at(5),
    },
    {
      kind: "password_reset", category: "transactional" /* a wrongly stored category */,
      toAddress: "olive@example.test", subject: "Reset your password",
      bodyText: "https://shop.example/reset/SECRET-TOKEN-123", status: "sent",
    },
    {
      kind: "password_changed", category: "auth", toAddress: "bob@example.test",
      subject: "Your password was changed", bodyText: AUTH_BODY_PLACEHOLDER, status: "sent",
    },
    {
      kind: "order_delayed", category: "operational", toAddress: "shop@example.test",
      subject: "Order delayed", bodyText: "Delayed.", status: "failed", attempts: 1,
      lastError: `postmark: HTTP 422 code 400${SETUP_ERROR_SUFFIX}`,
    },
  ]);

  // Chat: one recent conversation, one past the retention period.
  const [recentChat] = await db.insert(schema.chatConversations).values({
    token: "c_recent", userId: alice.id, provider: "scripted", startedAt: at(1), lastMessageAt: at(1), messageCount: 2,
  }).returning();
  await db.insert(schema.chatMessages).values([
    { conversationId: recentChat.id, role: "user", content: "Do you store tires?" },
    { conversationId: recentChat.id, role: "assistant", content: "Yes, every season.", toolsUsed: '["storage_price"]', latencyMs: 40 },
  ]);
  const [oldChat] = await db.insert(schema.chatConversations).values({
    token: "c_old", provider: "scripted", startedAt: at(120), lastMessageAt: at(120), messageCount: 1,
  }).returning();
  await db.insert(schema.chatMessages).values({ conversationId: oldChat.id, role: "user", content: "old" });

  // Kaissa: two listings (one orderable), one sync run, and Alice's second order held by Kaissa.
  await db.insert(schema.kaissaListings).values([
    { sku: "TRC-A", kaissaProductId: "kp_1", name: "Torch A", orderable: true, inStock: true, priceCents: 18000 },
    { sku: "TRC-X", kaissaProductId: "kp_2", name: "Torch X", orderable: false },
  ]);
  await db.insert(schema.kaissaSyncRuns).values({ kind: "catalog_full", status: "ok", pages: 2, finishedAt: now });
  await db.insert(schema.kaissaOrders).values({
    orderId: alicePaid2.id, externalOrderId: "web-1", requestBody: "{}", state: "sent", kaissaStatus: "accepted",
  });

  return {
    now, owner, staff, alice, bob, carol, erin, closed, tire, inactive, packageSku, service,
    alicePaid1, alicePaid2, alicePending, bobPaid, guestPaid, promo, liveContract, finishedContract,
    recentChat, oldChat,
  };
}

beforeEach(async () => {
  shop = await seedShop();
});

const asOwner = (fn) => runAs(shop.owner, fn, { mode: "component" });
const asStaff = (fn) => runAs(shop.staff, fn, { mode: "component" });

/* ────────────────────────────────────────────────────────────────────────────
   Helpers
   ──────────────────────────────────────────────────────────────────────────*/

/** Text fields that legitimately hold digits only. Anything else numeric-looking is an uncast aggregate. */
const DIGIT_TEXT_FIELDS = new Set(["loadIndex", "value", "selectorValue", "code", "reference"]);
const SKIP = new Set(["actor", "promotion", "draft"]);

function assertNoStringNumbers(value, path = "result") {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoStringNumbers(entry, `${path}[${index}]`));
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [key, entry] of Object.entries(value)) {
    if (SKIP.has(key)) continue;
    const where = `${path}.${key}`;
    assert.notEqual(entry, undefined, `${where} is undefined — a folded alias?`);
    if (typeof entry === "string" && /^-?\d+(\.\d+)?$/.test(entry) && !DIGIT_TEXT_FIELDS.has(key)) {
      assert.fail(`${where} is the string "${entry}" — an uncast int8/numeric`);
    }
    if (typeof entry === "number") assert.ok(Number.isFinite(entry), `${where} is ${entry}`);
    assertNoStringNumbers(entry, where);
  }
}

function assertKeys(row, expected, label) {
  assert.ok(row, `${label}: no row to check`);
  assert.deepEqual(Object.keys(row).sort(), [...expected].sort(), `${label}: keys`);
}

const RECENT_ORDER_KEYS = [
  "id", "reference", "placedAt", "name", "email", "userId", "status", "paymentStatus", "fulfilment",
  "totalCents", "refundedCents", "discountCents", "itemQty", "tireQty",
];
const APPOINTMENT_KEYS = [
  "id", "reference", "type", "bay", "startsAt", "endsAt", "status", "customerNote", "customerId",
  "customerName", "serviceName", "orderId", "orderReference", "vehicle",
];
const STORAGE_KEYS = [
  "id", "reference", "bay", "season", "status", "startsAt", "endsAt", "priceCents", "autoRenew", "tireCount",
  "tireDescription", "sizeCode", "reminderSentAt", "customerId", "customerName", "customerPhone", "vehicle",
];
const CUSTOMER_KEYS = [
  "id", "name", "email", "phone", "city", "accountType", "createdAt", "deletedAt", "orderCount",
  "lifetimeCents", "discountCents", "averageCents", "firstOrderAt", "lastOrderAt", "vehicleCount", "storageCount",
];
const PRODUCT_KEYS = [
  "id", "sku", "name", "kind", "category", "unit", "sizeCode", "loadIndex", "speedRating", "priceCents",
  "compareAtCents", "costCents", "marginBps", "stock", "active", "featured", "brandName", "brandSlug",
  "soldQty", "soldCents",
];

/* ────────────────────────────────────────────────────────────────────────────
   P-015 / P-016: shapes and types of every read
   ──────────────────────────────────────────────────────────────────────────*/

describe("every read: camelCase keys, real numbers, real booleans", () => {
  test("dashboard", async () => {
    const data = await asOwner(() => Q.getDashboard());
    assertNoStringNumbers(data);
    assertKeys(data.recentOrders[0], RECENT_ORDER_KEYS, "recentOrders");
    assertKeys(data.appointmentsToday[0], APPOINTMENT_KEYS, "appointmentsToday");
    assertKeys(data.storageExpiring[0], STORAGE_KEYS, "storageExpiring");
    assertKeys(data.lowStock[0], ["sku", "name", "sizeCode", "stock", "priceCents", "brandName", "soldQty"], "lowStock");
    assertKeys(data.topCustomers[0], ["id", "name", "orders", "lifetimeCents"], "topCustomers");
    assertKeys(data.openOrders[0], ["status", "count", "valueCents"], "openOrders");
    assert.equal(typeof data.storageExpiring[0].autoRenew, "boolean");
  });

  test("orders list and order detail", async () => {
    const list = await asOwner(() =>
      Q.listOrders({ status: "all", from: "", to: "", query: "", minAmount: "", maxAmount: "", sort: "recent", page: 1 }),
    );
    assertNoStringNumbers(list);
    assertKeys(list.rows[0], RECENT_ORDER_KEYS, "orders.rows");

    const detail = await asOwner(() => Q.getOrderDetail(shop.bobPaid.id));
    assertNoStringNumbers(detail);
    assert.equal(detail.order.paymentStatus, "partially_refunded");
    assert.equal(detail.order.refundedCents, 5000);
    assertKeys(detail.refunds[0], [
      "id", "amountCents", "method", "reason", "providerRef", "restocked", "createdAt", "recordedByEmail",
    ], "refunds");
    assert.equal(detail.refunds[0].restocked, false);
    assert.equal(detail.refunds[0].recordedByEmail, shop.owner.email);
    assert.equal(detail.kaissa, null);
    assert.equal(detail.kaissaUnknown, false);
    assert.ok(!("syncState" in detail.order), "the deleted POS push module's sync state is not read (P-057)");
  });

  test("the customer's own note and the shop's note are separate fields", async () => {
    const detail = await asOwner(() => Q.getOrderDetail(shop.alicePaid2.id));
    assert.equal(detail.order.notes, "Please torque by hand");
    assert.equal(detail.order.staffNote, null);
    assert.ok(detail.kaissa, "Alice's second order is held by Kaissa");
  });

  test("customers list and detail", async () => {
    const list = await asOwner(() => Q.listCustomers({ sort: "orders", query: "", page: 1, view: "open" }));
    assertNoStringNumbers(list);
    assertKeys(list.rows[0], CUSTOMER_KEYS, "customers.rows");

    const detail = await asOwner(() => Q.getCustomerDetail(shop.alice.id));
    assertNoStringNumbers(detail);
    assert.equal(typeof detail.customer.marketingOptIn, "boolean");
    assertKeys(detail.orders[0], RECENT_ORDER_KEYS, "customer.orders");
    assertKeys(detail.storage[0], STORAGE_KEYS, "customer.storage");
    assertKeys(detail.redemptions[0], [
      "id", "code", "amountCents", "redeemedAt", "promotionId", "promotionName", "promotionType", "orderId", "orderReference",
    ], "customer.redemptions");
    assert.equal(detail.cadenceDays, 15, "two paid orders fifteen days apart");
  });

  test("products list and detail", async () => {
    const list = await asOwner(() =>
      Q.listProducts({ kind: "all", category: "", brand: "", query: "", stock: "all", sort: "sku", page: 1 }),
    );
    assertNoStringNumbers(list);
    assertKeys(list.rows[0], PRODUCT_KEYS, "products.rows");
    assert.equal(typeof list.rows[0].active, "boolean");

    const detail = await asOwner(() => Q.getProductDetail(shop.tire.sku));
    assertNoStringNumbers(detail);
    for (const key of ["severeSnow", "mudSnow", "runFlat", "active", "featured"]) {
      assert.equal(typeof detail.product[key], "boolean", key);
    }
    assert.equal(detail.monthly.length, 12);
  });

  test("promotions list and editor", async () => {
    const list = await asOwner(() => Q.listPromotions());
    assertNoStringNumbers(list);
    assert.equal(list.rows[0].redemptions, 1);
    assert.equal(list.rows[0].givenAwayCents, 4000);

    const editor = await asOwner(() => Q.getPromotionEditor(shop.promo.promotionId));
    assertNoStringNumbers(editor);
    assert.equal(editor.monthly.reduce((sum, month) => sum + month.givenAwayCents, 0), 4000);
    assert.equal(editor.lookup.productNames[shop.tire.sku], shop.tire.name);
  });

  test("storage, appointments, reports", async () => {
    const storage = await asOwner(() => Q.listStorage({ status: "live", season: "all", query: "", page: 1 }));
    assertNoStringNumbers(storage);
    assertKeys(storage.rows[0], STORAGE_KEYS, "storage.rows");

    const appointments = await asOwner(() =>
      Q.listAppointments({ window: "all", type: "all", status: "all", page: 1 }),
    );
    assertNoStringNumbers(appointments);
    assertKeys(appointments.rows[0], APPOINTMENT_KEYS, "appointments.rows");

    const reports = await asOwner(() => Q.getReports());
    assertNoStringNumbers(reports);
    assertKeys(reports.tax[0], [
      "start", "label", "orders", "netSalesCents", "ecoFeeCents", "taxCents", "grossCents", "refunds", "refundedCents",
    ], "tax");
  });

  test("outbox, integrations, chat", async () => {
    const outbox = await asOwner(() => Q.listOutbox({ kind: "all", query: "", page: 1 }));
    assertNoStringNumbers(outbox);
    assertKeys(outbox.rows[0], [
      "id", "kind", "category", "auth", "toAddress", "subject", "bodyText", "orderId", "orderReference",
      "relatedRef", "status", "attempts", "createdAt", "sentAt", "lastError", "heldForSetup",
    ], "outbox.rows");

    const integrations = await asOwner(() => Q.getIntegrationsOverview());
    assertNoStringNumbers(integrations);
    assertKeys(integrations.kaissaOrders[0], [
      "orderId", "reference", "externalOrderId", "state", "orderNumber", "kaissaStatus", "attempts", "lastErrorCode",
      "lastHttpStatus", "lastRequestId", "lastUserMessage", "exceptionsJson", "updatedAt",
    ], "integrations.kaissaOrders");
    assertKeys(integrations.syncRuns[0], [
      "id", "kind", "startedAt", "finishedAt", "status", "pages", "productsSeen", "productsUpserted",
      "productsDeactivated", "errorCode", "requestId", "message",
    ], "integrations.syncRuns");

    const chats = await asOwner(() => Q.listChatConversations({ page: 1 }));
    assertNoStringNumbers(chats);
    assertKeys(chats.rows[0], [
      "id", "provider", "startedAt", "lastMessageAt", "messageCount", "customerId", "customerName", "opening",
    ], "chat.rows");
  });

  test("simulator catalogue", async () => {
    const catalogue = await asOwner(() => Q.simulatorCatalogue());
    assertNoStringNumbers(catalogue);
    assertKeys(catalogue.products[0], ["sku", "name", "kind", "category", "sizeCode", "priceCents", "brandName"], "products");
    assertKeys(catalogue.customers[0], ["id", "name", "accountType", "orderCount"], "customers");
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   P-015 / P-055: every sort key runs, and NULLs go last
   ──────────────────────────────────────────────────────────────────────────*/

describe("sorts", () => {
  for (const sort of Object.keys(Q.CUSTOMER_SORT_SQL)) {
    test(`customers sort "${sort}" runs on Postgres`, async () => {
      const result = await asOwner(() => Q.listCustomers({ sort, query: "", page: 1, view: "open" }));
      assert.ok(result.rows.length >= 4);
    });
  }

  test("customers by order count: Alice (2 paid) first; by recency: no-order accounts last", async () => {
    const byOrders = await asOwner(() => Q.listCustomers({ sort: "orders", query: "", page: 1, view: "open" }));
    assert.equal(byOrders.rows[0].id, shop.alice.id);
    assert.equal(byOrders.rows[0].orderCount, 2);

    const byRecent = await asOwner(() => Q.listCustomers({ sort: "recent", query: "", page: 1, view: "open" }));
    const withOrders = byRecent.rows.filter((row) => row.lastOrderAt != null).length;
    assert.ok(withOrders >= 2);
    assert.ok(
      byRecent.rows.slice(withOrders).every((row) => row.lastOrderAt == null),
      "every account with no order comes after every account with one",
    );
    assert.equal(byRecent.rows[0].id, shop.alice.id, "Alice paid most recently");
  });

  for (const sort of Object.keys(Q.PRODUCT_SORT_SQL)) {
    test(`products sort "${sort}" runs on Postgres`, async () => {
      const result = await asOwner(() =>
        Q.listProducts({ kind: "all", category: "", brand: "", query: "", stock: "all", sort, page: 1 }),
      );
      assert.equal(result.rows.length, 4);
    });
  }

  test("products by margin: highest first, no-cost lines last", async () => {
    const result = await asOwner(() =>
      Q.listProducts({ kind: "all", category: "", brand: "", query: "", stock: "all", sort: "margin", page: 1 }),
    );
    assert.equal(result.rows[0].sku, "PKG-BIG");
    const firstNull = result.rows.findIndex((row) => row.marginBps == null);
    assert.ok(firstNull > 0);
    assert.ok(result.rows.slice(firstNull).every((row) => row.marginBps == null));
  });

  test("staff cannot sort by margin or see cost", async () => {
    const result = await asStaff(() =>
      Q.listProducts({ kind: "all", category: "", brand: "", query: "", stock: "all", sort: "margin", page: 1 }),
    );
    assert.deepEqual(result.rows.map((row) => row.sku), [...result.rows.map((row) => row.sku)].sort());
    assert.ok(result.rows.every((row) => row.costCents === null && row.marginBps === null));
    assert.equal(result.stockValueCents, null);
  });

  for (const sort of Object.keys(Q.ORDER_SORT_SQL)) {
    test(`orders sort "${sort}" runs on Postgres`, async () => {
      const result = await asOwner(() =>
        Q.listOrders({ status: "all", from: "", to: "", query: "", minAmount: "", maxAmount: "", sort, page: 1 }),
      );
      assert.equal(result.total, 6);
    });
  }
});

/* ────────────────────────────────────────────────────────────────────────────
   P-067: revenue is money taken
   ──────────────────────────────────────────────────────────────────────────*/

describe("revenue", () => {
  test("counts paid orders net of refunds, and reports the unpaid reservation separately", async () => {
    const paid = [shop.alicePaid1, shop.alicePaid2, shop.bobPaid, shop.guestPaid];
    const expected = paid.reduce((sum, order) => sum + order.row.totalCents, 0) - 5000;

    const data = await asOwner(() => Q.getDashboard());
    assert.equal(data.lastThirty.orders, 4, "the pending and cancelled orders are not revenue");
    assert.equal(data.lastThirty.revenueCents, expected);
    assert.equal(data.dailyRevenue.reduce((sum, day) => sum + day.revenueCents, 0), expected);
    assert.equal(data.awaitingPayment.orders, 1);
    assert.equal(data.awaitingPayment.valueCents, shop.alicePending.row.totalCents);

    const reports = await asOwner(() => Q.getReports());
    assert.equal(reports.monthly.reduce((sum, month) => sum + month.revenueCents, 0), expected);
    assert.equal(reports.awaitingPayment.orders, 1);
    assert.equal(reports.repeatSplit.repeatOrders, 1, "Alice's second paid order is a repeat");
    assert.equal(reports.repeatSplit.firstOrders, 3);
  });

  test("customer lifetime value is paid orders net of refunds", async () => {
    const bob = await asOwner(() => Q.getCustomerDetail(shop.bob.id));
    assert.equal(bob.customer.orderCount, 1);
    assert.equal(bob.customer.lifetimeCents, shop.bobPaid.row.totalCents - 5000);
    const list = await asOwner(() => Q.listCustomers({ sort: "value", query: "", page: 1, view: "open" }));
    assert.equal(list.totals.orders, 3, "Alice 2 + Bob 1; the guest has no account");
    assert.equal(list.guests.orders, 1);
    assert.equal(list.repeatCount, 1);
  });

  test("the discount share is against the pre-discount subtotal", async () => {
    await db.update(schema.orders).set({ discountTotalCents: 1000, subtotalCents: 10000 }).where(sql`id = ${shop.guestPaid.id}`);
    const data = await asOwner(() => Q.getDashboard());
    const { subtotalCents, discountCents, discountShareBps } = data.lastThirty;
    assert.equal(discountShareBps, Math.round((discountCents * 10_000) / subtotalCents));
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   P-017, P-053, P-054, P-087
   ──────────────────────────────────────────────────────────────────────────*/

describe("Postgres semantics", () => {
  test("booleans: an inactive tire is not low stock; auto-renew counts", async () => {
    const data = await asOwner(() => Q.getDashboard());
    assert.ok(!data.lowStock.some((row) => row.sku === "TRC-OFF"));
    assert.ok(data.lowStock.some((row) => row.sku === "TRC-A"));
    assert.equal(data.storage.autoRenewShareBps, 5000, "one of two live contracts renews");

    const integrations = await asOwner(() => Q.getIntegrationsOverview());
    assert.deepEqual(integrations.listings, { listings: 2, orderable: 1 });
  });

  test("search is case-insensitive everywhere", async () => {
    const orderSearch = (query) =>
      asOwner(() =>
        Q.listOrders({ status: "all", from: "", to: "", query, minAmount: "", maxAmount: "", sort: "recent", page: 1 }),
      );
    // Alice has four orders; every casing of her name finds all four.
    for (const query of ["alice osei", "ALICE OSEI", "aLiCe OsEi"]) {
      assert.equal((await orderSearch(query)).total, 4, query);
    }
    assert.equal((await orderSearch("osei alice")).total, 0, "a phrase that is not in any field matches nothing");
    const byReference = await asOwner(() =>
      Q.listOrders({
        status: "all", from: "", to: "", query: shop.bobPaid.reference.toLowerCase(), minAmount: "", maxAmount: "", sort: "recent", page: 1,
      }),
    );
    assert.equal(byReference.total, 1);

    const customers = await asOwner(() => Q.listCustomers({ sort: "name", query: "MARKHAM", page: 1, view: "open" }));
    assert.deepEqual(customers.rows.map((row) => row.id), [shop.alice.id]);

    const products = await asOwner(() =>
      Q.listProducts({ kind: "all", category: "", brand: "", query: "pkg-big", stock: "all", sort: "sku", page: 1 }),
    );
    assert.equal(products.total, 1);

    const storage = await asOwner(() => Q.listStorage({ status: "all", season: "all", query: "b-01", page: 1 }));
    assert.equal(storage.total, 1);
  });

  test("every list filter runs on Postgres and narrows", async () => {
    const { APPOINTMENT_TYPES, EMAIL_KINDS, ORDER_STATUSES, STORAGE_STATUSES } = await import("@/db/enums");
    const today = (await import("@/lib/admin/time")).toDateInput(Date.now());

    for (const status of ORDER_STATUSES) {
      const result = await asOwner(() =>
        Q.listOrders({ status, from: "", to: "", query: "", minAmount: "", maxAmount: "", sort: "recent", page: 1 }),
      );
      assert.ok(result.rows.every((row) => row.status === status), status);
    }
    const ranged = await asOwner(() =>
      Q.listOrders({ status: "all", from: today, to: today, query: "", minAmount: "1", maxAmount: "$99,999.99", sort: "highest", page: 1 }),
    );
    assert.equal(ranged.total, 0, "nothing was placed today");
    const priced = await asOwner(() =>
      Q.listOrders({ status: "all", from: "", to: "", query: "", minAmount: "4000", maxAmount: "", sort: "lowest", page: 1 }),
    );
    assert.deepEqual(priced.rows.map((row) => row.id), [shop.guestPaid.id], "only the $5,000 package clears $4,000");

    for (const filters of [
      { kind: "tire", category: "", brand: "", stock: "low" },
      { kind: "service", category: "", brand: "", stock: "all" },
      { kind: "all", category: shop.tire.category, brand: "", stock: "out" },
      { kind: "all", category: "", brand: "no-such-brand", stock: "all" },
    ]) {
      const result = await asOwner(() => Q.listProducts({ ...filters, query: "", sort: "stock", page: 1 }));
      assertNoStringNumbers(result);
    }
    const low = await asOwner(() =>
      Q.listProducts({ kind: "tire", category: "", brand: "", query: "", stock: "low", sort: "sku", page: 1 }),
    );
    // Active tires only: the filter shows exactly what its "Low (N)" chip counts.
    assert.deepEqual(low.rows.map((row) => row.sku), ["TRC-A"]);
    assert.equal(low.rows.length, low.lowStockCount);
    await seedProduct({ sku: "TRC-GONE", name: "Torch Gone", stock: 0, active: false });
    await seedProduct({ sku: "TRC-ZERO", name: "Torch Zero", stock: 0 });
    const out = await asOwner(() =>
      Q.listProducts({ kind: "tire", category: "", brand: "", query: "", stock: "out", sort: "sku", page: 1 }),
    );
    assert.deepEqual(out.rows.map((row) => row.sku), ["TRC-ZERO"]);
    assert.equal(out.rows.length, out.outOfStockCount);
    const lowAgain = await asOwner(() =>
      Q.listProducts({ kind: "tire", category: "", brand: "", query: "", stock: "low", sort: "sku", page: 1 }),
    );
    assert.deepEqual(lowAgain.rows.map((row) => row.sku), ["TRC-A", "TRC-ZERO"]);
    assert.equal(lowAgain.rows.length, lowAgain.lowStockCount);

    for (const status of ["live", "all", ...STORAGE_STATUSES]) {
      for (const season of ["all", "winter", "summer"]) {
        const result = await asOwner(() => Q.listStorage({ status, season, query: "", page: 1 }));
        if (status !== "live" && status !== "all") assert.ok(result.rows.every((row) => row.status === status));
        if (season !== "all") assert.ok(result.rows.every((row) => row.season === season));
      }
    }

    for (const type of ["all", ...APPOINTMENT_TYPES]) {
      const result = await asOwner(() => Q.listAppointments({ window: "all", type, status: "all", page: 1 }));
      if (type !== "all") assert.ok(result.rows.every((row) => row.type === type));
    }

    for (const kind of EMAIL_KINDS) {
      const result = await asStaff(() => Q.listOutbox({ kind, query: "", page: 1 }));
      assert.ok(result.rows.every((row) => row.kind === kind), kind);
    }
  });

  test("a % in a search is a literal percent sign, not a wildcard", async () => {
    const result = await asOwner(() => Q.listCustomers({ sort: "name", query: "%", page: 1, view: "open" }));
    assert.equal(result.totals.customers, 0);
  });

  test("product detail with promotions: DISTINCT + ORDER BY runs, and the match is found", async () => {
    const detail = await asOwner(() => Q.getProductDetail(shop.tire.sku));
    assert.deepEqual(detail.promotions.map((promotion) => promotion.via), ["this SKU"]);
  });

  test("a $4,999 margin per unit does not overflow a 32-bit integer", async () => {
    const detail = await asOwner(() => Q.getProductDetail("PKG-BIG"));
    assert.equal(detail.product.marginBps, Math.trunc(((500_000 - 100) * 10_000) / 500_000));
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   P-056: kaissaOrderFor fails closed
   ──────────────────────────────────────────────────────────────────────────*/

describe("kaissaOrderFor under a database failure", () => {
  test("throws AdminReadError, never null; the order page renders read-only", async () => {
    await db.execute(sql`alter table kaissa_orders rename to kaissa_orders_gone`);
    try {
      await assert.rejects(() => Q.kaissaOrderFor(shop.alicePaid2.id), (error) => {
        assert.ok(error instanceof Q.AdminReadError);
        assert.doesNotMatch(error.message, /select|kaissa_orders_gone|\$1/i, "no SQL in the message");
        return true;
      });
      const detail = await asOwner(() => Q.getOrderDetail(shop.alicePaid2.id));
      assert.equal(detail.kaissa, null);
      assert.equal(detail.kaissaUnknown, true);
    } finally {
      await db.execute(sql`alter table kaissa_orders_gone rename to kaissa_orders`);
    }
  });

  test("runs on a transaction's executor", async () => {
    const view = await db.transaction(async (tx) => Q.kaissaOrderFor(shop.alicePaid2.id, tx));
    assert.equal(view.externalOrderId, "web-1");
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   P-092: who is a customer
   ──────────────────────────────────────────────────────────────────────────*/

describe("closed accounts and privileged rows", () => {
  test("the customer list leaves out closed accounts, owner and staff", async () => {
    const result = await asOwner(() => Q.listCustomers({ sort: "name", query: "", page: 1, view: "open" }));
    const ids = result.rows.map((row) => row.id);
    for (const hidden of [shop.closed.id, shop.owner.id, shop.staff.id]) assert.ok(!ids.includes(hidden));
    assert.equal(result.totals.customers, 4);
  });

  test("the owner can list closed accounts; staff asking for them get open ones", async () => {
    const owner = await asOwner(() => Q.listCustomers({ sort: "name", query: "", page: 1, view: "closed" }));
    assert.deepEqual(owner.rows.map((row) => row.id), [shop.closed.id]);
    const staff = await asStaff(() => Q.listCustomers({ sort: "name", query: "", page: 1, view: "closed" }));
    assert.equal(staff.view, "open");
    assert.ok(!staff.rows.some((row) => row.id === shop.closed.id));
  });

  test("customer detail opens customers only; closed accounts for the owner only", async () => {
    assert.equal(await asStaff(() => Q.getCustomerDetail(shop.owner.id)), null);
    assert.equal(await asOwner(() => Q.getCustomerDetail(shop.staff.id)), null);
    assert.equal(await asStaff(() => Q.getCustomerDetail(shop.closed.id)), null);
    assert.equal((await asOwner(() => Q.getCustomerDetail(shop.closed.id))).customer.id, shop.closed.id);
  });

  test("the simulator never offers a closed account", async () => {
    const catalogue = await asOwner(() => Q.simulatorCatalogue());
    assert.ok(!catalogue.customers.some((customer) => customer.id === shop.closed.id));
    assert.ok(catalogue.customers.some((customer) => customer.accountType === "trade"));
    assert.ok(catalogue.customers.some((customer) => customer.orderCount === 0));
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   P-060: bounded reads
   ──────────────────────────────────────────────────────────────────────────*/

describe("paging and bounds", () => {
  test("customers page at CUSTOMERS_PER_PAGE", async () => {
    for (let index = 0; index < Q.CUSTOMERS_PER_PAGE; index += 1) {
      await createUser({ name: `Bulk ${String(index).padStart(3, "0")}`, password: null });
    }
    const first = await asOwner(() => Q.listCustomers({ sort: "name", query: "", page: 1, view: "open" }));
    assert.equal(first.rows.length, Q.CUSTOMERS_PER_PAGE);
    assert.equal(first.totals.customers, Q.CUSTOMERS_PER_PAGE + 4);
    const second = await asOwner(() => Q.listCustomers({ sort: "name", query: "", page: 2, view: "open" }));
    assert.equal(second.rows.length, 4);
    assert.equal(second.pageCount, 2);
    // A page past the end clamps to the last one rather than coming back empty.
    const beyond = await asOwner(() => Q.listCustomers({ sort: "name", query: "", page: 99, view: "open" }));
    assert.equal(beyond.page, 2);
  });

  test("storage defaults to live contracts; renewal figures cover all of them", async () => {
    const live = await asOwner(() => Q.listStorage({ status: "live", season: "all", query: "", page: 1 }));
    assert.equal(live.total, 2);
    assert.ok(!live.rows.some((row) => row.id === shop.finishedContract.id));
    assert.equal(live.renewal.due, 2);
    assert.equal(live.renewal.dueAutoRenew, 1);
    assert.equal(live.renewal.toChase, 2);
    const everything = await asOwner(() => Q.listStorage({ status: "all", season: "all", query: "", page: 1 }));
    assert.equal(everything.total, 3);
  });

  test("past appointments read newest first and are paged", async () => {
    const past = await asOwner(() => Q.listAppointments({ window: "past", type: "all", status: "all", page: 1 }));
    assert.equal(past.total, 1);
    const all = await asOwner(() => Q.listAppointments({ window: "all", type: "all", status: "all", page: 1 }));
    assert.ok(all.rows[0].startsAt > all.rows[all.rows.length - 1].startsAt);
    const upcoming = await asOwner(() => Q.listAppointments({ window: "upcoming", type: "all", status: "all", page: 1 }));
    assert.ok(upcoming.rows[0].startsAt < upcoming.rows[upcoming.rows.length - 1].startsAt);
  });

  test("the promotion lookup names only the SKUs rules mention", async () => {
    const lookup = await asOwner(() => Q.describeLookup([shop.tire.sku]));
    assert.deepEqual(Object.keys(lookup.productNames), [shop.tire.sku]);
    const empty = await asStaff(() => Q.describeLookup([]));
    assert.equal(Object.keys(empty.productNames).length, 0);
  });

  test("simulatorPrices: staff may price a basket, at the storefront's price, and see no customers", async () => {
    const { withEnv } = await import("../../../test/index.mjs");
    const kaissa = await withEnv(
      { SALES_MODE: "kaissa", KAISSA_STOREFRONT_URL: "https://kaissa.test", KAISSA_STOREFRONT_KEY: "k" },
      () => asStaff(() => Q.simulatorPrices(["TRC-A", "SVC-MOUNT", "NOPE", "TRC-A"])),
    );
    assert.deepEqual(kaissa.map((row) => row.sku), ["SVC-MOUNT", "TRC-A"], "deduplicated; an unknown SKU is absent");
    assert.equal(kaissa.find((row) => row.sku === "TRC-A").priceCents, 18000, "Kaissa's price in Kaissa mode");
    assert.equal(kaissa.find((row) => row.sku === "SVC-MOUNT").priceCents, 2500, "no listing: the local price");
    assertKeys(kaissa[0], ["id", "sku", "name", "kind", "category", "brandSlug", "priceCents"], "simulatorPrices");
    assertNoStringNumbers(kaissa);
    const standalone = await withEnv({ SALES_MODE: "standalone" }, () => asOwner(() => Q.simulatorPrices(["TRC-A"])));
    assert.equal(standalone[0].priceCents, 20000);
    assert.deepEqual(await asStaff(() => Q.simulatorPrices([])), []);
  });

  test("the simulator prices at Kaissa's price in Kaissa mode", async () => {
    const { withEnv } = await import("../../../test/index.mjs");
    const kaissa = await withEnv(
      { SALES_MODE: "kaissa", KAISSA_STOREFRONT_URL: "https://kaissa.test", KAISSA_STOREFRONT_KEY: "k" },
      () => asOwner(() => Q.simulatorCatalogue()),
    );
    assert.equal(kaissa.products.find((product) => product.sku === "TRC-A").priceCents, 18000);
    const standalone = await withEnv({ SALES_MODE: "standalone" }, () => asOwner(() => Q.simulatorCatalogue()));
    assert.equal(standalone.products.find((product) => product.sku === "TRC-A").priceCents, 20000);
    assert.ok(!standalone.products.some((product) => product.sku === "TRC-OFF"), "inactive products are not offered");
  });

  /* More active products than the picker cap: what is dropped is chosen. */
  async function flood() {
    const [template] = await db.select().from(schema.products).where(sql`${schema.products.sku} = 'TRC-A'`);
    const base = { ...template };
    for (const generated of ["id", "createdAt", "updatedAt"]) delete base[generated];
    const values = Array.from({ length: Q.SIMULATOR_PRODUCTS }, (_, index) => {
      const n = String(index).padStart(4, "0");
      return { ...base, sku: `BULK-${n}`, slug: `bulk-${n}`, name: `Aaa bulk ${n}`, featured: false };
    });
    // 500 rows a statement: at 1000 rows (34,000 bind parameters, past a
    // signed 16-bit count) PGlite answers the NEXT query with an empty result.
    for (let start = 0; start < values.length; start += 500) {
      await db.insert(schema.products).values(values.slice(start, start + 500));
    }
    const [{ active }] = rows(await db.execute(sql`select count(*)::int as "active" from products where active`));
    return active;
  }

  test("past the cap: services and the promotion's own SKUs are kept, and the total is reported", async (t) => {
    const active = await flood();
    const plain = await asOwner(() => Q.simulatorCatalogue());
    assert.equal(plain.products.length, Q.SIMULATOR_PRODUCTS);
    assert.equal(plain.productTotal, active);
    assert.ok(plain.productTotal > plain.products.length, "the page can tell the list is short");
    assert.ok(plain.products.some((product) => product.sku === "SVC-MOUNT"), "a service survives the cap");
    assert.ok(!plain.products.some((product) => product.sku === "TRC-A"), "a tire sorting last is dropped");
    assertKeys(plain.products[0], ["sku", "name", "kind", "category", "sizeCode", "priceCents", "brandName"], "products");

    const pinned = await asOwner(() => Q.simulatorCatalogue(["TRC-A"]));
    assert.equal(pinned.products.length, Q.SIMULATOR_PRODUCTS);
    assert.ok(pinned.products.some((product) => product.sku === "TRC-A"), "a pinned SKU is kept");

    // The editor pins what its rules name, so the product-target select still holds its value.
    const editor = await asOwner(() => Q.getPromotionEditor(shop.promo.promotionId));
    assert.ok(editor.catalogue.products.some((product) => product.sku === "TRC-A"));
    assert.equal(editor.catalogue.productTotal, active);

    // The lookup names only the rules' SKUs: the catalogue's names are not sent a second time.
    assert.deepEqual(Object.keys(editor.lookup.productNames), ["TRC-A"]);
    const fresh = await asOwner(() => Q.getPromotionEditor(null));
    assert.deepEqual(fresh.lookup.productNames, {}, "a new promotion names no products");
    // The editor's payload at the cap is the catalogue once, not twice.
    const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
    const catalogueBytes = bytes(editor.catalogue);
    const editorBytes = bytes(editor);
    t.diagnostic(`editor payload at ${Q.SIMULATOR_PRODUCTS} products: ${editorBytes} bytes, catalogue ${catalogueBytes}`);
    assert.ok(editorBytes - catalogueBytes < 20_000, `everything but the catalogue is small (${editorBytes - catalogueBytes})`);

    // Display order is unchanged: kind desc, then category, then name.
    const keys = pinned.products.map((product) => `${product.kind === "tire" ? 0 : 1}|${product.category}|${product.name}`);
    assert.deepEqual(keys, [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  });

  test("under the cap: every active product, and productTotal says so", async () => {
    const catalogue = await asOwner(() => Q.simulatorCatalogue());
    assert.equal(catalogue.productTotal, catalogue.products.length);
  });

  test("searchSimulatorProducts reaches a SKU past the cap, for owner and staff", async () => {
    await flood();
    const found = await asStaff(() => Q.searchSimulatorProducts("trc-a"));
    assert.equal(found[0].sku, "TRC-A", "an exact SKU match comes first");
    assertKeys(found[0], ["sku", "name", "kind", "category", "sizeCode", "priceCents", "brandName"], "search");
    assertNoStringNumbers(found);
    assert.equal((await asOwner(() => Q.searchSimulatorProducts("bulk", 10_000))).length, Q.SIMULATOR_SEARCH_LIMIT);
    assert.equal((await asOwner(() => Q.searchSimulatorProducts("bulk", 3))).length, 3);
    assert.deepEqual(await asOwner(() => Q.searchSimulatorProducts("a")), [], "one character is not a search");
    assert.deepEqual(await asOwner(() => Q.searchSimulatorProducts("%%")), [], "% is literal");
    assert.deepEqual(await asOwner(() => Q.searchSimulatorProducts("Torch Off")), [], "inactive products are not offered");
    const outsider = await outcome(() => runAs(null, () => Q.searchSimulatorProducts("trc"), { mode: "component" }));
    assert.ok(outsider.redirect ?? outsider.status, "signed-out callers are refused");
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   The email log
   ──────────────────────────────────────────────────────────────────────────*/

describe("/admin/emails", () => {
  const all = { kind: "all", query: "", page: 1 };

  test("an auth email's body never comes back, even an old row that stored one", async () => {
    for (const run of [asOwner, asStaff]) {
      const result = await run(() => Q.listOutbox(all));
      const reset = result.rows.find((row) => row.kind === "password_reset");
      assert.equal(reset.auth, true, "auth by kind, whatever category the row says");
      assert.equal(reset.bodyText, Q.AUTH_BODY_NOTICE);
      assert.doesNotMatch(JSON.stringify(result.rows), /SECRET-TOKEN/);
    }
  });

  test("the owner sees who an auth email went to; staff see [withheld]", async () => {
    const owner = await asOwner(() => Q.listOutbox(all));
    assert.equal(owner.rows.find((row) => row.kind === "password_reset").toAddress, "olive@example.test");

    const staff = await asStaff(() => Q.listOutbox(all));
    for (const row of staff.rows.filter((entry) => entry.auth)) {
      assert.equal(row.toAddress, Q.WITHHELD);
      assert.equal(row.subject, Q.WITHHELD);
      assert.equal(row.relatedRef, null);
    }
    assert.doesNotMatch(JSON.stringify(staff.rows), /olive@example\.test/);
    // Ordinary mail is not withheld from staff.
    assert.equal(staff.rows.find((row) => row.kind === "order_confirmation").toAddress, shop.alice.email);
  });

  test("search cannot be used to probe a withheld field", async () => {
    const staffByAddress = await asStaff(() => Q.listOutbox({ ...all, query: "olive@" }));
    assert.equal(staffByAddress.total, 0);
    const ownerByBody = await asOwner(() => Q.listOutbox({ ...all, query: "secret-token" }));
    assert.equal(ownerByBody.total, 0, "an auth body is never searched");
    const ownerByAddress = await asOwner(() => Q.listOutbox({ ...all, query: "OLIVE@" }));
    assert.equal(ownerByAddress.total, 1);
    const staffByBody = await asStaff(() => Q.listOutbox({ ...all, query: "TORQUE-note" }));
    assert.equal(staffByBody.total, 1);
  });

  test("a row refused for the sender setup is flagged held, and the backlog says so", async () => {
    const result = await asOwner(() => Q.listOutbox(all));
    assert.equal(result.rows.find((row) => row.kind === "order_delayed").heldForSetup, true);
    assert.equal(result.rows.find((row) => row.kind === "order_confirmation").heldForSetup, false);
    assert.notEqual(result.backlog.setupRejectedAt, null);
    assert.equal(result.backlog.waiting, 1);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Owner-only reads
   ──────────────────────────────────────────────────────────────────────────*/

describe("owner-only reads refuse staff", () => {
  for (const [name, read] of [
    ["integrations", () => Q.getIntegrationsOverview()],
    ["chat list", () => Q.listChatConversations({ page: 1 })],
    ["chat transcript", () => Q.getChatTranscript(1)],
    ["promotion editor", () => Q.getPromotionEditor(null)],
    ["orders export", () => Q.openOrdersExport({ from: null, to: null })],
    ["customers export", () => Q.openCustomersExport()],
    ["hst export", () => Q.hstExport({ from: 0, to: Date.now() })],
    ["simulator catalogue (names customers)", () => Q.simulatorCatalogue()],
  ]) {
    test(name, async () => {
      const result = await outcome(() => asStaff(read));
      assert.match(result.redirect ?? "", /^\/account\?denied=owner/);
    });
  }

  test("signed-out visitors are sent to log in", async () => {
    const result = await outcome(() => runAs(null, () => Q.getDashboard(), { mode: "component" }));
    assert.match(result.redirect ?? "", /login/);
  });

  // Every exported read checks the role itself, not only the page that calls
  // it. kaissaOrderFor is the documented exception (it runs inside the status
  // action's transaction, after that action's own check).
  for (const [name, read] of [
    ["describeLookup", () => Q.describeLookup(["TRC-A"])],
    ["taxSummary", () => Q.taxSummary(0, Date.now())],
    ["simulatorPrices", () => Q.simulatorPrices(["TRC-A"])],
    ["simulatorCatalogue", () => Q.simulatorCatalogue()],
  ]) {
    test(`${name} refuses a signed-out caller`, async () => {
      const result = await outcome(() => runAs(null, read, { mode: "component" }));
      assert.match(result.redirect ?? "", /login/);
    });
  }

  test("taxSummary is readable by staff, who see the tax table on /admin/reports", async () => {
    const months = await asStaff(() => Q.taxSummary(Date.now() - 40 * DAY, Date.now()));
    assert.ok(months.length >= 1);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   P-091: chat
   ──────────────────────────────────────────────────────────────────────────*/

describe("chat transcripts", () => {
  test("lists only conversations inside the retention period", async () => {
    const result = await asOwner(() => Q.listChatConversations({ page: 1 }));
    assert.deepEqual(result.rows.map((row) => row.id), [shop.recentChat.id]);
    assert.equal(result.rows[0].opening, "Do you store tires?");
    assert.equal(result.rows[0].customerName, shop.alice.name);
    assert.equal(await asOwner(() => Q.getChatTranscript(shop.oldChat.id)), null);
  });

  test("a transcript reads in order with its tools", async () => {
    const transcript = await asOwner(() => Q.getChatTranscript(shop.recentChat.id));
    assert.deepEqual(transcript.messages.map((message) => message.role), ["user", "assistant"]);
    assert.deepEqual(transcript.messages[1].toolsUsed, ["storage_price"]);
    assert.equal(transcript.truncated, false);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Month buckets in SQL agree with ./time
   ──────────────────────────────────────────────────────────────────────────*/

describe("torontoMonthStart", () => {
  test("matches startOfMonth() for every day of three years and both DST edges", async () => {
    const instants = [];
    for (let day = shopTime(2025, 1, 1); day < shopTime(2028, 1, 1); day += DAY) {
      instants.push(day, day + DAY - 1);
    }
    // The first and last millisecond of months that start or end on a DST day.
    for (const [year, month] of [[2026, 3], [2026, 4], [2026, 11], [2026, 12], [2027, 3], [2027, 11]]) {
      const start = shopTime(year, month, 1);
      instants.push(start, start - 1, start + 1);
    }
    const values = sql.join(instants.map((ms) => sql`(${ms}::bigint)`), sql`, `);
    const result = rows(await db.execute(sql`
      select v.ms as "ms", ${Q.torontoMonthStart(sql`v.ms`)} as "start"
      from (values ${values}) as v(ms)
    `));
    assert.equal(result.length, instants.length);
    for (const row of result) assert.equal(row.start, startOfMonth(row.ms), `at ${new Date(row.ms).toISOString()}`);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   P-066: the tax summary and the exports
   ──────────────────────────────────────────────────────────────────────────*/

describe("tax summary", () => {
  test("sales by paid month, refunds by recorded month", async () => {
    const now = Date.now();
    const months = await asOwner(() => Q.hstExport({ from: addDays(startOfMonth(now), -40), to: addDays(now, 1) }));
    const sum = (key) => months.reduce((total, month) => total + month[key], 0);
    const paid = [shop.alicePaid1, shop.alicePaid2, shop.bobPaid, shop.guestPaid];
    assert.equal(sum("orders"), 4);
    assert.equal(sum("taxCents"), paid.reduce((total, order) => total + order.row.taxCents, 0));
    assert.equal(sum("grossCents"), paid.reduce((total, order) => total + order.row.totalCents, 0));
    assert.equal(sum("ecoFeeCents"), 2340);
    assert.equal(
      sum("netSalesCents"),
      paid.reduce((total, order) => total + order.row.subtotalCents - order.row.discountTotalCents, 0),
    );
    assert.equal(sum("refundedCents"), 5000);
    assert.equal(sum("refunds"), 1);
  });
});

describe("CSV", () => {
  test("cells: formulas neutralised, quotes doubled, money as dollars", () => {
    assert.equal(csvCell('=HYPERLINK("http://x","y")'), `"'=HYPERLINK(""http://x"",""y"")"`);
    assert.equal(csvCell("+1 416"), "'+1 416");
    assert.equal(csvCell("-5"), "'-5");
    assert.equal(csvCell("@cmd"), "'@cmd");
    assert.equal(csvCell("Smith, Jo"), '"Smith, Jo"');
    assert.equal(csvCell("line\nbreak"), '"line\nbreak"');
    assert.equal(csvCell({ cents: 24995 }), "249.95");
    assert.equal(csvCell({ cents: -1500 }), "-15.00");
    assert.equal(csvCell(-3), "-3");
    assert.equal(csvCell(null), "");
    assert.equal(csvCell(true), "yes");
    assert.equal(csvLine(["a", 1]), "a,1\r\n");
  });

  async function download(actor, path) {
    const url = `http://localhost${path}`;
    const route = await import(`@/app/admin/exports/${path.split("?")[0].split("/").pop()}/route`);
    return runAs(actor, async () => {
      const response = await route.GET(new Request(url));
      return { status: response.status, headers: response.headers, text: await response.text() };
    });
  }

  test("staff and visitors get a bare 404 from every export", async () => {
    for (const path of ["orders", "order-lines", "customers", "storage", "hst"]) {
      assert.equal((await download(shop.staff, `/admin/exports/${path}`)).status, 404, path);
      assert.equal((await download(null, `/admin/exports/${path}`)).status, 404, path);
    }
  });

  test("the orders export: headers, no-store, every order, a date range", async () => {
    const owner = await signInAs(shop.owner);
    const all = await download(owner, "/admin/exports/orders");
    assert.equal(all.status, 200);
    assert.match(all.headers.get("content-type"), /text\/csv/);
    assert.match(all.headers.get("cache-control"), /no-store/);
    assert.match(all.headers.get("content-disposition"), /attachment; filename="bandb-orders-/);
    const lines = all.text.replace(/^﻿/, "").trim().split("\r\n");
    assert.equal(lines[0].split(",")[0], "reference");
    assert.equal(lines.length, 1 + 6);
    const bob = lines.find((line) => line.startsWith(shop.bobPaid.reference)).split(",");
    assert.equal(bob[lines[0].split(",").indexOf("refunded")], "50.00");

    const today = new Date(Date.now()).toISOString().slice(0, 10);
    const { toDateInput } = await import("@/lib/admin/time");
    const recent = await download(owner, `/admin/exports/orders?from=${toDateInput(Date.now() - 3 * DAY)}&to=${toDateInput(Date.now())}`);
    assert.ok(today);
    assert.equal(recent.text.trim().split("\r\n").length, 1 + 2, "the pending (1 day) and the guest (2 days) orders");
  });

  test("the customers export streams across batch boundaries without losing a row", async () => {
    const extra = Q.EXPORT_BATCH + 3;
    const values = Array.from({ length: extra }, (_, index) => ({
      email: `bulk${index}@example.test`, name: `=cmd|${index}`, passwordHash: "00", passwordSalt: "00",
    }));
    await db.insert(schema.users).values(values);
    const owner = await signInAs(shop.owner);
    const result = await download(owner, "/admin/exports/customers");
    const lines = result.text.replace(/^﻿/, "").trim().split("\r\n");
    assert.equal(lines.length, 1 + 4 + extra, "header + four seeded open customers + the bulk ones");
    assert.ok(!result.text.includes(shop.closed.email), "closed accounts are not exported");
    assert.ok(lines.slice(1).every((line) => !line.split(",")[1].startsWith("=")), "no cell starts a formula");
  });

  test("the HST export matches the report", async () => {
    const owner = await signInAs(shop.owner);
    const result = await download(owner, "/admin/exports/hst");
    const lines = result.text.replace(/^﻿/, "").trim().split("\r\n");
    assert.equal(lines.length, 1 + 12 + 1, "header, twelve months, total");
    const total = lines[lines.length - 1].split(",");
    const reports = await asOwner(() => Q.getReports());
    const taxCents = reports.tax.reduce((sum, month) => sum + month.taxCents, 0);
    assert.equal(total[4], (taxCents / 100).toFixed(2));
  });

  test("money cells and totals past $10M: exact, and no RangeError", async () => {
    const { formatCents, formatCentsPlain } = await import("@/lib/money");
    const { formatStoredCents, formatStoredCentsPlain } = await import("@/lib/admin/status");
    // Same output as the money path for every in-range value.
    for (const cents of [0, 1, -1, 5, 99, 100, 24995, -1500, 123_456_789, 1_000_000_000, -1_000_000_000]) {
      assert.equal(formatStoredCents(cents), formatCents(cents), `display ${cents}`);
      assert.equal(formatStoredCentsPlain(cents), formatCentsPlain(cents), `plain ${cents}`);
    }
    // Past the cap: the money path throws (the reason for these), the stored-value formatters do not.
    assert.throws(() => formatCentsPlain(1_000_000_001), RangeError);
    assert.equal(formatStoredCentsPlain(1_000_000_001), "10000000.01");
    assert.equal(formatStoredCents(2_500_000_000), "$25,000,000.00");
    assert.equal(formatStoredCentsPlain(Number.MAX_SAFE_INTEGER), "90071992547409.91");
    assert.equal(formatStoredCentsPlain(-Number.MAX_SAFE_INTEGER), "-90071992547409.91");
    assert.equal(csvCell({ cents: 1_808_000_000 }), "18080000.00");
    // Not a safe integer is still a bug.
    assert.throws(() => formatStoredCentsPlain(1.5), TypeError);
    assert.throws(() => formatStoredCents(Number.NaN), TypeError);
    assert.throws(() => formatStoredCentsPlain(2 ** 53), TypeError);
  });

  test("a multi-month HST export over $10M downloads, and the orders tile sum formats", async () => {
    // Two $8M paid orders (each under the per-order cap) in different months: $18.08M charged.
    const big = await seedProduct({ sku: "PKG-FLEET", name: "Fleet contract", priceCents: 800_000_000, costCents: 100 });
    const lastMonth = startOfMonth(startOfMonth(Date.now()) - 1) + 3 * DAY;
    const thisMonth = startOfMonth(Date.now()) + 60_000;
    for (const paidAt of [lastMonth, Math.min(thisMonth, Date.now())]) {
      await seedOrder({
        name: "Fleet buyer", email: "fleet@example.test", status: "paid", paymentStatus: "paid",
        placedAt: paidAt, paidAt, lines: [{ product: big, qty: 1 }],
      });
    }
    const owner = await signInAs(shop.owner);
    const result = await download(owner, "/admin/exports/hst");
    assert.equal(result.status, 200);
    const lines = result.text.replace(/^﻿/, "").trim().split("\r\n");
    const header = lines[0].split(",");
    const total = lines[lines.length - 1].split(",");
    const charged = Number(total[header.indexOf("charged")]);
    assert.ok(charged > 10_000_000, `the totals row is past $10M (${charged})`);
    assert.match(total[header.indexOf("charged")], /^\d+\.\d{2}$/);

    const { formatStoredCents } = await import("@/lib/admin/status");
    const base = { status: "all", from: "", to: "", query: "", sort: "recent", page: 1, minAmount: "", maxAmount: "" };
    const orders = await asOwner(() => Q.listOrders(base));
    assert.ok(orders.matchedRevenueCents > 1_000_000_000, "the /admin/orders 'Value matching' tile is past $10M");
    assert.match(formatStoredCents(orders.matchedRevenueCents), /^\$\d{1,3}(,\d{3})+\.\d{2}$/);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Ids and amounts past Postgres `integer`
   ──────────────────────────────────────────────────────────────────────────*/

describe("out-of-range ids and amounts are a 404 or an empty result, never a database error", () => {
  const readFailures = (calls) =>
    calls.filter((call) => call.arguments.some((arg) => String(arg).includes("admin.read_failed")));

  test("detail readers answer null for ids outside 1..2147483647, and log nothing", async (t) => {
    const error = t.mock.method(console, "error", () => {});
    for (const id of [2 ** 31, 2 ** 53, 0, -1, 1.5]) {
      assert.equal(await asOwner(() => Q.getOrderDetail(id)), null, `order ${id}`);
      assert.equal(await asOwner(() => Q.getCustomerDetail(id)), null, `customer ${id}`);
      assert.equal(await asOwner(() => Q.getChatTranscript(id)), null, `chat ${id}`);
      assert.equal(await asOwner(() => Q.getPromotionEditor(id)), null, `promotion ${id}`);
      assert.equal(await Q.kaissaOrderFor(id), null, `kaissa ${id}`);
    }
    assert.deepEqual(readFailures(error.mock.calls), [], "no false admin.read_failed alert");
    // The top of the range is still a valid id: it is looked up, and is simply absent.
    assert.equal(await asOwner(() => Q.getOrderDetail(2_147_483_647)), null);
    assert.equal(Q.isRowId(2_147_483_647), true);
    assert.equal(Q.isRowId(2_147_483_648), false);
    // The role check still comes first: staff are refused the transcript whatever the id.
    const staff = await outcome(() => asStaff(() => Q.getChatTranscript(2 ** 31)));
    assert.match(staff.redirect ?? "", /^\/account\?denied=owner/);
  });

  test("an order amount filter past integer range clamps instead of failing", async (t) => {
    const error = t.mock.method(console, "error", () => {});
    const base = { status: "all", from: "", to: "", query: "", sort: "recent", page: 1 };
    const tooBig = await asOwner(() => Q.listOrders({ ...base, minAmount: "99999999999", maxAmount: "" }));
    assert.equal(tooBig.total, 0);
    const exponent = await asOwner(() => Q.listOrders({ ...base, minAmount: "1e20", maxAmount: "" }));
    assert.equal(exponent.total, 0);
    const everything = await asOwner(() => Q.listOrders({ ...base, minAmount: "", maxAmount: "1e20" }));
    const unfiltered = await asOwner(() => Q.listOrders({ ...base, minAmount: "", maxAmount: "" }));
    assert.equal(everything.total, unfiltered.total);
    assert.deepEqual(readFailures(error.mock.calls), []);
  });
});
