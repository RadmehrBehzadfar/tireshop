/**
 * src/app/(shop)/actions.ts — checkout integrity in Kaissa mode.
 *
 * Three regressions, all of them ways a customer could be charged for
 * something other than the order they placed:
 *
 *   1. two submits in flight each built a whole order, with a DIFFERENT
 *      external_order_id, and Kaissa accepted both (spec 6.4, hard rule 6);
 *   2. a cart discounted to nothing threw at the authorisation step instead
 *      of placing a free order (spec 6.4 step 3);
 *   3. a cart line kept the price it was added at, so a tab left open through
 *      a price change was charged yesterday's number (spec 6.2 and 8).
 *
 * And every SubmitOutcome the checkout has to handle (P-018, P-097): a
 * pay-in-store reservation held for the till, a payment that never became
 * ready, an answer in an unknown API version, a deferral and a send already
 * in flight. The card tests run on the simulated provider (a card hold); the
 * pay-in-store ones on the launch default.
 *
 * Kaissa is an injected fetch and the database is the shared Postgres harness
 * (src/test): the real migrated schema in memory, emptied before every test.
 * The action runs exactly as Next runs it, with next/headers, next/cache and
 * next/navigation stubbed. Nothing here touches a real database or the
 * network.
 */

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

import "../../../test/setup.mjs";
import {
  outcome,
  rowOf,
  rowsOf as tableRows,
  seedCart as seedCartRows,
  seedProduct,
  seedPromotion,
  setupTestDatabase,
  withEnv,
} from "../../../test/index.mjs";

/* ── the shared Postgres harness, and the environment Kaissa mode reads ──── */

process.env.SALES_MODE = "kaissa";
process.env.KAISSA_STOREFRONT_URL = "http://127.0.0.1:54321/functions/v1/storefront-api";
process.env.KAISSA_STOREFRONT_KEY = "test-key-all-scopes";
process.env.SHOP_NOTIFY_EMAIL = "shop@example.test";
process.env.SHOP_TAX_RATE = "0.13";
// A card hold, so the capture/void half of 6.4 runs. Pay-in-store tests unset it.
process.env.PAYMENT_PROVIDER = "simulated";

setupTestDatabase();

const { eq } = await import("drizzle-orm");
const { db, cartLines, carts, emailOutbox, inventoryMovements, kaissaOrders, orders, payments, products } =
  await import("@/db");
const { setKaissaFetchForTests, setKaissaSleepForTests } = await import("@/lib/kaissa/client");
const { resetAvailabilityCacheForTests } = await import("@/lib/kaissa/availability");
const { SimulatedPaymentProvider, setPaymentProviderForTests } = await import("@/lib/payments");
const { readCart } = await import("@/components/shop/cart");
const { cartFingerprint } = await import("@/app/(shop)/checkout/policy");
const { addServiceToCart, placeOrder } = await import("@/app/(shop)/actions");

/* ── the shop's system, faked ────────────────────────────────────────────── */

/** Every request the action made. */
let sent = [];
/** What POST /orders answers, taken in order; the last one repeats. */
let orderReplies = [];
/** Per-SKU availability overrides for the test in hand. */
let availabilityBySku = new Map();
/** Delays every /availability answer, so concurrent submits pile up behind one read. */
let gate = null;
/** When set, /availability answers with this response instead of rows. */
let availabilityReply = null;

const CART_TOKEN = "checkout-test-cart-token";
const TIRE_SKU = "TRC-W1-2256517";
const TIRE_PRICE_CENTS = 19995;

function envelope(extra) {
  return { success: true, requestId: "req-test", api_version: "1.0.0", deprecated_after: null, ...extra };
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-request-id": "req-test" },
  });
}

function availabilityRow(sku) {
  const overrides = availabilityBySku.get(sku) ?? {};
  return {
    sku,
    known: true,
    product_id: `kaissa-${sku}`,
    price: null,
    stocked: true,
    available: 20,
    in_stock: true,
    backorderable: false,
    orderable: true,
    ...overrides,
  };
}

function orderCreated() {
  return jsonResponse(
    201,
    envelope({
      channel: "web",
      idempotent_replay: false,
      order: {
        id: "kaissa-order-1",
        external_order_id: "web-FH-TEST",
        order_number: "OC-WEB-1",
        status: "received",
        currency: "CAD",
        online_order_lines: [],
      },
      exceptions: [],
    }),
  );
}

/**
 * Holds availability answers for `ms`. Identical fresh reads are single-
 * flighted (availability.ts), so two submits of one cart share ONE request:
 * holding it lets the second submit arrive and wait on the same answer, and
 * both then race for the cart — the real double-click.
 */
function gateAvailability(ms) {
  gate = { ms };
}

async function passGate() {
  if (!gate) return;
  await new Promise((resolve) => setTimeout(resolve, gate.ms));
}

before(() => {
  setKaissaSleepForTests(async () => {});
  setKaissaFetchForTests(async (url, init) => {
    const target = String(url);
    const method = init?.method ?? "GET";
    const body = init?.body == null ? null : JSON.parse(String(init.body));
    sent.push({ url: target, method, body });

    if (target.endsWith("/availability")) {
      await passGate();
      if (availabilityReply) return availabilityReply.clone();
      const skus = Array.isArray(body?.skus) ? body.skus : [];
      return jsonResponse(200, envelope({ data: skus.map(availabilityRow), unknown_skus: [] }));
    }
    if (target.endsWith("/orders")) {
      const next = orderReplies.length > 1 ? orderReplies.shift() : orderReplies[0];
      if (next === undefined) throw new Error(`the fake Kaissa had no reply for ${target}`);
      return next.clone();
    }
    throw new Error(`the fake Kaissa was not expecting ${method} ${target}`);
  });
});

after(() => {
  setKaissaFetchForTests(null);
  setKaissaSleepForTests(null);
});

// The harness has already emptied every table and forgotten every cookie.
beforeEach(() => {
  sent = [];
  orderReplies = [orderCreated()];
  availabilityBySku = new Map();
  gate = null;
  availabilityReply = null;
  resetAvailabilityCacheForTests();
  setPaymentProviderForTests(null);
});

/* ── fixtures ────────────────────────────────────────────────────────────── */

/** One tire in the catalogue and four of it in an open cart, whose cookie the browser holds. */
async function seedCart({ unitPriceCents = TIRE_PRICE_CENTS, catalogueCents = TIRE_PRICE_CENTS, qty = 4 } = {}) {
  const product = await seedProduct({
    sku: TIRE_SKU,
    slug: "torch-w1-2256517",
    name: "Torch W1",
    priceCents: catalogueCents,
    stock: 20,
  });
  const { cartId } = await seedCartRows({
    token: CART_TOKEN,
    fulfilment: "pickup",
    lines: [{ product, qty, unitPriceCents }],
  });
  return { cartId, productId: product.id };
}

/** An always-on promotion that takes the whole order to nothing. */
async function seedEverythingFree() {
  const { promotionId } = await seedPromotion({
    slug: "everything-free",
    name: "Everything free",
    type: "percent_off",
    requiresCode: false,
    stackable: true,
    exclusive: false,
    priority: 100,
    status: "active",
    audience: "all",
    percentBps: 10_000,
  });
  return promotionId;
}

/**
 * The form the checkout page renders for the cart as it stands now: contact
 * details, the terms ticked, and the fingerprint of the total on screen.
 */
async function checkoutForm() {
  const cart = await readCart();
  const form = new FormData();
  form.set("name", "Sarah Brown");
  form.set("email", "sarah@example.test");
  form.set("phone", "416-555-0134");
  form.set("terms", "accepted");
  form.set("fingerprint", cartFingerprint(cart));
  form.set("seenTotalCents", String(cart.price?.totalCents ?? ""));
  return form;
}

const EMPTY_STATE = { ok: false, message: "" };

/** Runs the action, turning Next's redirect throw into a plain result. */
async function submit(form) {
  const body = form ?? (await checkoutForm());
  const { value, redirect } = await outcome(() => placeOrder(EMPTY_STATE, body));
  return { redirected: redirect, state: redirect === null ? value : null };
}

const rowsOf = (table) => tableRows(table);
const cartRow = (cartId) => rowOf(carts, cartId);
const lineOf = async (cartId) => (await db.select().from(cartLines).where(eq(cartLines.cartId, cartId)).limit(1))[0];
const ordersPosted = () => sent.filter((call) => call.url.endsWith("/orders"));

/**
 * The confirmation page for `order`. The path carries the order's reference
 * (whatever prefix references.ts issues); a guest's link may add its access
 * token after it.
 */
function assertConfirmation(redirected, order, message) {
  assert.ok(order, "an order row exists to confirm");
  assert.match(
    redirected ?? "",
    new RegExp(`^/checkout/confirmation/${order.reference}(?:[/?#]|$)`),
    message ?? "the checkout finished on the order's confirmation page",
  );
}

/* ────────────────────────────────────────────────────────────────────────────
   1. Two submits in flight
   ──────────────────────────────────────────────────────────────────────────*/

test("a second submit of the same cart is refused, and Kaissa is sent one order", async () => {
  const { cartId } = await seedCart();
  availabilityBySku.set(TIRE_SKU, { price: 199.95 });
  // One page, one form, pressed twice. Both submits wait on the same held
  // availability read, so both are past the cart read and racing for the
  // same row. One browser, one cart cookie: the harness's default request.
  const form = await checkoutForm();
  gateAvailability(40);

  const [first, second] = await Promise.all([submit(form), submit(form)]);

  const results = [first, second];
  const winners = results.filter((result) => result.redirected !== null);
  const losers = results.filter((result) => result.redirected === null);
  assert.equal(winners.length, 1, "exactly one submit may finish the checkout");
  assert.equal(losers.length, 1);
  assert.equal(losers[0].state.ok, false);
  assert.match(losers[0].state.message, /already being placed/i);

  const placed = await rowsOf(orders);
  assert.equal(placed.length, 1, "one order row");
  assertConfirmation(winners[0].redirected, placed[0]);
  const pending = await rowsOf(kaissaOrders);
  assert.equal(pending.length, 1, "one pending Kaissa record");
  assert.equal(ordersPosted().length, 1, "one POST /orders");
  assert.equal(ordersPosted()[0].body.external_order_id, pending[0].externalOrderId);
  assert.equal(pending[0].state, "sent");

  const cart = await cartRow(cartId);
  assert.equal(cart.status, "converted");
  assert.equal(cart.convertedOrderId, placed[0].id);
  assert.equal((await rowsOf(payments)).length, 1, "one payment, not two");
});

test("a refused order hands the cart back so the customer can fix it", async () => {
  const { cartId } = await seedCart();
  availabilityBySku.set(TIRE_SKU, { price: 199.95 });
  orderReplies = [
    jsonResponse(422, {
      success: false,
      error: {
        success: false,
        class: "VAL_",
        code: "VAL_ORDER_UNFULFILLABLE",
        message: "for the logs",
        userMessage: "We have two of those, not four.",
        requestId: "req-test",
        timestamp: new Date().toISOString(),
        details: { lines: [{ sku: TIRE_SKU, reason: "insufficient_stock", requested: 4, available: 2 }] },
      },
    }),
  ];

  const { state } = await submit();

  assert.equal(state.ok, false);
  assert.match(state.message, /We have two of those/);
  // Released, not left locked: the cart has to be usable again.
  assert.equal((await cartRow(cartId)).status, "active");
  assert.equal((await lineOf(cartId)).qty, 2, "the cart was corrected from details.lines");
  assert.equal((await rowsOf(orders))[0].status, "cancelled");
});

/* ────────────────────────────────────────────────────────────────────────────
   2. A cart that owes nothing
   ──────────────────────────────────────────────────────────────────────────*/

test("a fully discounted cart places a free order and captures nothing", async () => {
  const { cartId } = await seedCart();
  await seedEverythingFree();
  availabilityBySku.set(TIRE_SKU, { price: 199.95 });

  const { redirected, state } = await submit();

  assert.equal(state, null, "the checkout must finish, not throw at the authorisation");

  const order = (await rowsOf(orders))[0];
  assertConfirmation(redirected, order);
  assert.equal(order.totalCents, 0);
  assert.equal(order.status, "paid");

  const posted = ordersPosted();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].body.channel_total, 0, "a zero channel_total is a real order");
  assert.equal(posted[0].body.tax_total, 0);

  const [payment, ...extra] = await rowsOf(payments);
  assert.equal(extra.length, 0, "one payment row for the order");
  assert.equal(payment.amountCents, 0);
  assert.equal(payment.state, "captured", "nothing was held and nothing was taken");
  assert.equal(payment.expiresAt, null, "there is no hold to lapse");

  assert.equal((await rowsOf(kaissaOrders))[0].state, "sent");
  assert.equal((await cartRow(cartId)).status, "converted");
});

/* ────────────────────────────────────────────────────────────────────────────
   3. The price the shop is selling at today
   ──────────────────────────────────────────────────────────────────────────*/

test("a price change stops the checkout, rewrites the cart and lets the customer resubmit", async () => {
  const { cartId } = await seedCart();
  availabilityBySku.set(TIRE_SKU, { price: 219.95 });

  const { state } = await submit();

  assert.equal(state.ok, false);
  assert.match(state.message, /\$219\.95/);
  assert.match(state.message, /up from \$199\.95/);
  assert.equal((await lineOf(cartId)).unitPriceCents, 21995, "the cart now holds today's price");
  assert.equal(ordersPosted().length, 0, "nothing may be sent to the shop");
  assert.equal((await rowsOf(orders)).length, 0);
  assert.equal((await rowsOf(payments)).length, 0, "nothing may be authorised");
  assert.equal((await cartRow(cartId)).status, "active", "the cart is still the customer's");

  // Told what changed, they place it again — at the price they can now see.
  sent = [];
  const again = await submit();
  const order = (await rowsOf(orders))[0];
  assertConfirmation(again.redirected, order);
  const posted = ordersPosted();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].body.lines[0].unit_price, 219.95);
  assert.equal(order.subtotalCents, 87980);
});

test("a price cut stops the checkout too, rather than overcharging quietly", async () => {
  const { cartId } = await seedCart();
  availabilityBySku.set(TIRE_SKU, { price: 179.95 });

  const { state } = await submit();

  assert.equal(state.ok, false);
  assert.match(state.message, /down from \$199\.95/);
  assert.equal((await lineOf(cartId)).unitPriceCents, 17995);
  assert.equal((await rowsOf(orders)).length, 0);
});

test("a null price on the availability row keeps the catalogue price and places the order", async () => {
  // Section 6.2: null is not a missing value, it means the shop never
  // published a web price and the catalogue price stands.
  await seedCart();
  availabilityBySku.set(TIRE_SKU, { price: null });

  const { redirected } = await submit();

  assertConfirmation(redirected, (await rowsOf(orders))[0]);
  assert.equal(ordersPosted()[0].body.lines[0].unit_price, 199.95);
});

/* ────────────────────────────────────────────────────────────────────────────
   Demo mode is untouched
   ──────────────────────────────────────────────────────────────────────────*/

test("demo mode places a pay-in-store reservation, takes the stock and asks nothing of Kaissa", async () => {
  const { cartId, productId } = await seedCart();
  // Demo is asked for by name now: a missing Kaissa variable is never
  // silently read as "demo" (src/lib/platform/settings.ts). And an unpaid
  // reservation is never recorded as paid (P-004, P-031).
  await withEnv({ SALES_MODE: "demo", KAISSA_STOREFRONT_URL: undefined, PAYMENT_PROVIDER: undefined }, async () => {
    const { redirected } = await submit();

    const placed = await rowsOf(orders);
    assert.equal(placed.length, 1);
    assertConfirmation(redirected, placed[0]);
    assert.equal(sent.length, 0, "demo mode never calls the shop's system");
    assert.equal(placed[0].status, "pending", "no bay, nothing paid: a reservation");
    assert.equal(placed[0].paymentStatus, "unpaid");
    assert.equal(placed[0].paymentMethod, "pay_in_store");
    assert.equal(placed[0].paidAt, null);
    assert.equal((await rowsOf(payments)).length, 0, "nothing was taken, so nothing says it was");
    assert.equal((await rowsOf(kaissaOrders)).length, 0);
    // The website owns the shelf here: four off, one ledger row.
    assert.equal((await rowOf(products, productId)).stock, 16);
    const movements = await rowsOf(inventoryMovements);
    assert.equal(movements.length, 1);
    assert.equal(movements[0].delta, -4);
    assert.equal(movements[0].balanceAfter, 16);
    // Converted inside the one transaction: no cart sits in `checking_out`.
    const cart = await cartRow(cartId);
    assert.equal(cart.status, "converted");
    assert.equal(cart.convertedOrderId, placed[0].id);
  });
});

test("a catalogue price that moved under an open cart also stops the checkout", async () => {
  // No published web price, but the catalogue has been re-synced since the
  // line was added: the line is still stale and must not be charged.
  const { cartId } = await seedCart({ unitPriceCents: 19995, catalogueCents: 20995 });
  availabilityBySku.set(TIRE_SKU, { price: null });

  const { state } = await submit();

  assert.equal(state.ok, false);
  assert.match(state.message, /\$209\.95/);
  assert.equal((await lineOf(cartId)).unitPriceCents, 20995);
  assert.equal((await rowsOf(orders)).length, 0);
});

/* ────────────────────────────────────────────────────────────────────────────
   4. Every outcome the shop's system can hand back
   ──────────────────────────────────────────────────────────────────────────*/

test("pay in store: the reservation is held for the till, never sent, and the customer gets their copy", async () => {
  const { cartId, productId } = await seedCart();
  availabilityBySku.set(TIRE_SKU, { price: 199.95 });

  await withEnv({ PAYMENT_PROVIDER: undefined }, async () => {
    const { redirected } = await submit();

    const [order, ...others] = await rowsOf(orders);
    assert.equal(others.length, 0);
    assertConfirmation(redirected, order);
    assert.equal(ordersPosted().length, 0, "Kaissa cannot record an unpaid web order, so none is posted");
    assert.equal(order.status, "pending");
    assert.equal(order.paymentStatus, "unpaid");
    assert.equal(order.paymentMethod, "pay_in_store");
    assert.equal((await rowsOf(payments)).length, 0);

    const [record] = await rowsOf(kaissaOrders);
    assert.equal(record.state, "pending");
    assert.equal(record.lastErrorCode, "PAY_IN_STORE");
    assert.equal(record.paymentId, null);

    const cart = await cartRow(cartId);
    assert.equal(cart.status, "converted");
    assert.equal(cart.convertedOrderId, order.id);
    // Kaissa owns the shelf in this mode: the website moves no stock.
    assert.equal((await rowOf(products, productId)).stock, 20);
    assert.equal((await rowsOf(inventoryMovements)).length, 0);

    const mail = await rowsOf(emailOutbox);
    const copy = mail.find((row) => row.kind === "order_confirmation");
    assert.ok(copy, "the customer's written copy is queued");
    assert.equal(copy.toAddress, "sarah@example.test");
    assert.equal(copy.dedupeKey, `order_confirmation:${order.id}`);
    assert.match(copy.bodyText, /Sarah Brown/);
    assert.match(copy.bodyText, /Pay in store/);
    assert.ok(
      mail.some((row) => row.kind === "integration_alert" && /write it up at the till/i.test(row.subject)),
      "the shop is told to write it up at the till",
    );
  });
});

/** A provider that holds funds but records no payment: the row is never ready to send. */
function providerWithoutPayment() {
  return {
    id: "simulated",
    method: "card",
    holdsFunds: true,
    async authorize() {
      return { paymentId: null, reference: null, expiresAt: null, paymentStatus: "authorised" };
    },
    async capture() {},
    async void() {},
    async refund() {
      throw new Error("not used");
    },
  };
}

test("a payment that never became ready is an authorisation failure: cancelled, released, nothing sent", async () => {
  const { cartId } = await seedCart();
  availabilityBySku.set(TIRE_SKU, { price: 199.95 });
  setPaymentProviderForTests(providerWithoutPayment());

  const { state } = await submit();

  assert.equal(state.ok, false);
  assert.match(state.message, /Nothing has been charged/);
  assert.equal(ordersPosted().length, 0);
  assert.equal((await rowsOf(orders))[0].status, "cancelled");
  const [record] = await rowsOf(kaissaOrders);
  assert.equal(record.state, "failed", "closed, so the retry job can never send it");
  assert.equal(record.lastErrorCode, "PAYMENT_NOT_READY");
  assert.equal((await cartRow(cartId)).status, "active", "the basket is handed back");
});

test("an answer in an unknown API version is not voided, cancelled or released (P-097)", async () => {
  const { cartId } = await seedCart();
  availabilityBySku.set(TIRE_SKU, { price: 199.95 });
  orderReplies = [
    jsonResponse(
      201,
      envelope({
        api_version: "2.0.0",
        channel: "web",
        idempotent_replay: false,
        order: { id: "kaissa-order-2", order_number: "OC-WEB-2", status: "received" },
        exceptions: [],
      }),
    ),
  ];

  const { redirected } = await submit();

  const [order] = await rowsOf(orders);
  assertConfirmation(redirected, order, "the customer is told the order is being checked, not that it failed");
  assert.equal(order.status, "pending", "never cancelled: Kaissa probably holds it");
  const [record] = await rowsOf(kaissaOrders);
  assert.equal(record.lastErrorCode, "API_MAJOR_MISMATCH");
  const [payment] = await rowsOf(payments);
  assert.equal(payment.state, "authorised", "the hold is kept for the person who checks");
  const cart = await cartRow(cartId);
  assert.equal(cart.status, "converted", "never handed back for a second order");
  assert.equal(cart.convertedOrderId, order.id);
});

test("a deferral is received and being confirmed: the cart is finished and the retry job owns the order", async () => {
  const { cartId } = await seedCart();
  availabilityBySku.set(TIRE_SKU, { price: 199.95 });
  orderReplies = [jsonResponse(503, { success: false, error: { code: "SRV_UNAVAILABLE", userMessage: "Down." } })];

  const { redirected } = await submit();

  const [order] = await rowsOf(orders);
  assertConfirmation(redirected, order);
  assert.equal(order.status, "pending");
  const [record] = await rowsOf(kaissaOrders);
  assert.equal(record.state, "pending");
  assert.ok(record.nextAttemptAt > Date.now(), "backed off for the retry job");
  assert.equal((await rowsOf(payments))[0].state, "authorised");
  assert.equal((await cartRow(cartId)).status, "converted");
});

test("a send already in flight (IN_FLIGHT) is treated like any deferral, with no second POST", async () => {
  const { cartId } = await seedCart();
  availabilityBySku.set(TIRE_SKU, { price: 199.95 });
  // The retry job claims the row for its own POST the moment the payment exists.
  const card = new SimulatedPaymentProvider();
  setPaymentProviderForTests({
    id: card.id,
    method: card.method,
    holdsFunds: card.holdsFunds,
    authorize: async (input, tx) => {
      const authorisation = await card.authorize(input, tx);
      await db
        .update(kaissaOrders)
        .set({ lastErrorCode: "IN_FLIGHT", nextAttemptAt: Date.now() + 90_000, attempts: 1 })
        .where(eq(kaissaOrders.orderId, input.orderId));
      return authorisation;
    },
    capture: (id) => card.capture(id),
    void: (id, reason) => card.void(id, reason),
    refund: (tx, input) => card.refund(tx, input),
  });

  const { redirected } = await submit();

  const [order] = await rowsOf(orders);
  assertConfirmation(redirected, order);
  assert.equal(ordersPosted().length, 0, "the other worker is sending it; checkout does not");
  assert.equal(order.status, "pending", "never cancelled under a POST in flight");
  assert.equal((await cartRow(cartId)).status, "converted");
});

test("a refused order hands back its bay and its coupon use with the cart (P-037)", async () => {
  // Four tires to be fitted: a bay is booked in the order transaction, before Kaissa answers.
  const tire = await seedProduct({ sku: TIRE_SKU, slug: "torch-w1-2256517", name: "Torch W1", priceCents: TIRE_PRICE_CENTS });
  const fitting = await seedProduct({
    kind: "service",
    sku: "SVC-MOUNT-BALANCE",
    slug: "mount-balance",
    name: "Mount and balance",
    category: "install",
    unit: "per tire",
    priceCents: 2500,
  });
  const { cartId } = await seedCartRows({
    token: CART_TOKEN,
    fulfilment: "install",
    lines: [{ product: tire, qty: 4 }, { product: fitting, qty: 4 }],
  });
  const { code, promotionId } = await seedPromotion({ coupon: "SAVE10", percentBps: 1000 });
  await db.update(carts).set({ couponCodes: JSON.stringify([code]) }).where(eq(carts.id, cartId));
  orderReplies = [
    jsonResponse(422, {
      success: false,
      error: {
        code: "VAL_ORDER_UNFULFILLABLE",
        userMessage: "We have none of those.",
        details: { lines: [{ sku: TIRE_SKU, reason: "insufficient_stock", requested: 4, available: 0 }] },
      },
    }),
  ];
  const { availableSlots } = await import("@/components/shop/scheduling");
  const slot = (await availableSlots())[0].slots[0].startsAt;
  const form = await checkoutForm();
  form.set("slot", String(slot));

  const { state } = await submit(form);

  assert.equal(state.ok, false);
  assert.equal((await rowsOf(orders))[0].status, "cancelled");
  const { appointments, promotions, promotionRedemptions } = await import("@/db");
  const [booking] = await rowsOf(appointments);
  assert.ok(booking, "the bay was booked with the order");
  assert.equal(booking.status, "cancelled", "and released when Kaissa refused it");
  assert.equal((await rowOf(promotions, promotionId)).usageCount, 0, "the use taken in the order transaction is given back");
  assert.equal((await rowsOf(promotionRedemptions)).length, 0);
  const cart = await cartRow(cartId);
  assert.equal(cart.status, "active");
  const left = await db.select().from(cartLines).where(eq(cartLines.cartId, cartId));
  assert.equal(left.length, 0, "no tires left to fill, so the per-tire fitting went with them (P-041)");
});

/* ────────────────────────────────────────────────────────────────────────────
   5. Adding to the cart in Kaissa mode
   ──────────────────────────────────────────────────────────────────────────*/

test("a service enters the cart at the shop's live web price, not the synced catalogue's (P-098)", async () => {
  const job = await seedProduct({
    kind: "service",
    sku: "SVC-ALIGNMENT",
    slug: "alignment",
    name: "Wheel alignment",
    category: "labour",
    unit: "per vehicle",
    priceCents: 8995,
  });
  availabilityBySku.set(job.sku, { price: 99.95, stocked: false, available: null });
  const form = new FormData();
  form.set("sku", job.sku);

  const result = await addServiceToCart(EMPTY_STATE, form);

  assert.equal(result.ok, true, result.message);
  const [line] = await rowsOf(cartLines);
  assert.equal(line.unitPriceCents, 9995, "checkout would otherwise refuse it as a price change");
  const call = sent.find((entry) => entry.url.endsWith("/availability"));
  assert.ok(call, "a fresh read was made before anything reached the cart");
});

test("a busy shop system says busy, adds nothing, and is not reported as down (P-052)", async () => {
  const job = await seedProduct({ kind: "service", sku: "SVC-ALIGNMENT", slug: "alignment", category: "labour" });
  availabilityReply = jsonResponse(429, {
    success: false,
    error: { code: "RATE_LIMITED", userMessage: "Slow down.", requestId: "req-test" },
  });
  const form = new FormData();
  form.set("sku", job.sku);

  const result = await addServiceToCart(EMPTY_STATE, form);

  assert.equal(result.ok, false);
  assert.match(result.message, /busy/);
  assert.equal((await rowsOf(cartLines)).length, 0);
  assert.equal((await rowsOf(carts)).length, 0, "no cart is created for a refused add");
});

/* ────────────────────────────────────────────────────────────────────────────
   6. Review findings B, D, F
   ──────────────────────────────────────────────────────────────────────────*/

const availabilityCalls = () => sent.filter((call) => call.url.endsWith("/availability")).length;

test("B: a junk submit is refused before it costs the shop's key a Kaissa read", async () => {
  const { cartId } = await seedCart();
  const junk = await checkoutForm();
  junk.set("fingerprint", "nope");
  const before = availabilityCalls();

  for (let attempt = 0; attempt < 20; attempt++) {
    const { state } = await submit(junk);
    assert.match(state.message, /changed since this page loaded/);
  }

  assert.equal(availabilityCalls() - before, 0, "no fresh read for a submit refused locally");
  assert.equal((await rowsOf(orders)).length, 0);
  assert.equal((await cartRow(cartId)).status, "active");
});

test("B: a caller over its order limit costs no Kaissa read either", async () => {
  await seedCart();
  // Kaissa is down, so every submit that reaches it fails there and writes nothing.
  availabilityReply = jsonResponse(503, { success: false, error: { code: "SRV_UNAVAILABLE", userMessage: "Down." } });
  const form = await checkoutForm();
  const before = availabilityCalls();

  const messages = [];
  for (let attempt = 0; attempt < 12; attempt++) {
    const { state } = await submit(form);
    messages.push(state.message);
  }

  assert.equal(messages.filter((message) => /could not reach the shop's system/.test(message)).length, 5);
  assert.ok(messages.slice(5).every((message) => /Too many orders/.test(message)));
  assert.ok(availabilityCalls() - before <= 5 * 2, "at most the five allowed submits' reads (a retry each)");
});

/** Kaissa has `available` of every SKU, stocked, not backorderable: a hard shelf. */
function shelfOf(available) {
  return { price: null, stocked: true, available, in_stock: available > 0, backorderable: false };
}

test("D: pay in store, one set on the shelf, two customers: only one reservation is accepted", async () => {
  await withEnv({ PAYMENT_PROVIDER: undefined }, async () => {
    const tire = await seedProduct({ sku: TIRE_SKU, slug: "torch-w1-2256517", name: "Torch W1", priceCents: TIRE_PRICE_CENTS, stock: 0 });
    availabilityBySku.set(TIRE_SKU, shelfOf(4));
    const buyers = [];
    for (const name of ["first", "second"]) {
      const browser = (await import("../../../test/index.mjs")).newBrowser();
      const { token } = await seedCartRows({ cookie: false, fulfilment: "pickup", lines: [{ product: tire, qty: 4 }] });
      browser.setCookie("fh_cart", token);
      const { runAs } = await import("../../../test/index.mjs");
      const form = await runAs(browser, () => checkoutForm());
      form.set("email", `${name}@example.test`);
      form.set("phone", name === "first" ? "416-555-0101" : "416-555-0102");
      buyers.push({ browser, form, runAs });
    }

    const results = await Promise.all(
      buyers.map(({ browser, form, runAs }) => runAs(browser, () => outcome(() => placeOrder(EMPTY_STATE, form)))),
    );

    const won = results.filter((result) => result.redirect !== null);
    const lost = results.filter((result) => result.redirect === null);
    assert.equal(won.length, 1, "Kaissa holds nothing for a reservation, so the website must");
    assert.equal(lost.length, 1);
    assert.match(lost[0].value.message, /just been reserved by another customer/);
    assert.equal((await rowsOf(orders)).filter((order) => order.status !== "cancelled").length, 1);
    assert.equal(ordersPosted().length, 0);

    // Once the first reservation is released, the set can be reserved again.
    const [held] = await rowsOf(orders);
    await db.update(orders).set({ status: "cancelled", cancelledAt: Date.now() }).where(eq(orders.id, held.id));
    const loser = buyers[results.indexOf(lost[0])];
    const again = await loser.runAs(loser.browser, () => outcome(() => placeOrder(EMPTY_STATE, loser.form)));
    assert.ok(again.redirect, again.value?.message);
  });
});

test("D: fewer left than asked is refused with what can still be promised", async () => {
  await withEnv({ PAYMENT_PROVIDER: undefined }, async () => {
    const tire = await seedProduct({ sku: TIRE_SKU, slug: "torch-w1-2256517", name: "Torch W1", priceCents: TIRE_PRICE_CENTS, stock: 0 });
    availabilityBySku.set(TIRE_SKU, shelfOf(6));
    const { newBrowser, runAs } = await import("../../../test/index.mjs");
    const buy = async (qty, email, phone) => {
      const browser = newBrowser();
      const { token } = await seedCartRows({ cookie: false, fulfilment: "pickup", lines: [{ product: tire, qty }] });
      browser.setCookie("fh_cart", token);
      const form = await runAs(browser, () => checkoutForm());
      form.set("email", email);
      form.set("phone", phone);
      return runAs(browser, () => outcome(() => placeOrder(EMPTY_STATE, form)));
    };

    assert.ok((await buy(4, "a@example.test", "416-555-0101")).redirect);
    const second = await buy(4, "b@example.test", "416-555-0102");
    assert.equal(second.redirect, null);
    assert.match(second.value.message, /We can promise 2 of Torch W1/);
  });
});

/** Makes every update that cancels an appointment fail, `times` times (then succeed), with a deadlock code. */
async function failCancellations(times) {
  const { sql } = await import("drizzle-orm");
  await db.execute(sql.raw("drop sequence if exists fail_release_seq"));
  await db.execute(sql.raw("create sequence fail_release_seq"));
  await db.execute(
    sql.raw(`
    create or replace function fail_release() returns trigger language plpgsql as $$
    begin
      if new.status = 'cancelled' and old.status <> 'cancelled' and nextval('fail_release_seq') <= ${times} then
        raise exception 'simulated transient failure' using errcode = '40P01';
      end if;
      return new;
    end $$`),
  );
  await db.execute(sql.raw("drop trigger if exists fail_release on appointments"));
  await db.execute(sql.raw("create trigger fail_release before update on appointments for each row execute function fail_release()"));
  return async () => {
    await db.execute(sql.raw("drop trigger if exists fail_release on appointments"));
  };
}

async function bookedKaissaCart() {
  const tire = await seedProduct({ sku: TIRE_SKU, slug: "torch-w1-2256517", name: "Torch W1", priceCents: TIRE_PRICE_CENTS });
  const fitting = await seedProduct({
    kind: "service",
    sku: "SVC-MOUNT-BALANCE",
    slug: "mount-balance",
    name: "Mount and balance",
    category: "install",
    unit: "per tire",
    priceCents: 2500,
  });
  const { cartId } = await seedCartRows({
    token: CART_TOKEN,
    fulfilment: "install",
    lines: [{ product: tire, qty: 4 }, { product: fitting, qty: 4 }],
  });
  const { availableSlots } = await import("@/components/shop/scheduling");
  const form = await checkoutForm();
  form.set("slot", String((await availableSlots())[0].slots[0].startsAt));
  return { cartId, form };
}

const decliningCard = {
  id: "simulated",
  method: "card",
  holdsFunds: true,
  async authorize() {
    throw new Error("declined");
  },
  async capture() {},
  async void() {},
  async refund() {
    throw new Error("not used");
  },
};

test("F: a failed checkout that cannot be tidied away keeps the basket locked and alerts the shop", async () => {
  const { cartId, form } = await bookedKaissaCart();
  const restore = await failCancellations(1_000);
  setPaymentProviderForTests(decliningCard);
  try {
    const { state } = await submit(form);

    assert.equal(state.ok, false);
    assert.match(state.message, /call the shop/);
    const [order] = await rowsOf(orders);
    assert.equal(order.status, "pending", "rolled back whole: nothing half-released");
    assert.equal((await cartRow(cartId)).status, "checking_out", "never handed back while the order holds its bay");
    const alert = (await rowsOf(emailOutbox)).find((row) => row.kind === "integration_alert" && /could not be cancelled/.test(row.subject));
    assert.ok(alert, "the shop is told to cancel it by hand");
  } finally {
    await restore();
  }
});

test("F: a transient failure is retried, and then everything is released together", async () => {
  const { cartId, form } = await bookedKaissaCart();
  const restore = await failCancellations(1);
  setPaymentProviderForTests(decliningCard);
  try {
    const { state } = await submit(form);

    assert.equal(state.ok, false);
    assert.match(state.message, /Nothing has been charged/);
    const [order] = await rowsOf(orders);
    assert.equal(order.status, "cancelled");
    const { appointments } = await import("@/db");
    assert.equal((await rowsOf(appointments))[0].status, "cancelled");
    assert.equal((await rowsOf(kaissaOrders))[0].state, "failed", "closed in the same transaction");
    assert.equal((await cartRow(cartId)).status, "active");
  } finally {
    await restore();
  }
});
