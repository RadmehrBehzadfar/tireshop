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
 * Kaissa is an injected fetch and the database is a scratch SQLite file built
 * from the project's own DDL, thrown away at the end. Nothing here touches
 * the demo database or the network.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";

import "./checkout-setup.mjs";
import { cookieJar, RedirectError } from "./next-stubs.mjs";

/* ── a scratch database, before anything imports @/db ────────────────────── */

const SCRATCH = mkdtempSync(path.join(tmpdir(), "fh-checkout-"));
const DB_FILE = path.join(SCRATCH, "test.db");
process.env.DATABASE_PATH = DB_FILE;
process.env.KAISSA_STOREFRONT_URL = "http://127.0.0.1:54321/functions/v1/storefront-api";
process.env.KAISSA_STOREFRONT_KEY = "test-key-all-scopes";
process.env.SHOP_NOTIFY_EMAIL = "shop@example.test";
process.env.SHOP_TAX_RATE = "0.13";

const REPO = new URL("../../../../", import.meta.url);
const { openDatabase, applySchema } = await import(new URL("scripts/db-reset.mjs", REPO).href);
{
  const database = openDatabase(DB_FILE);
  applySchema(database);
  database.close();
}

const { eq } = await import("drizzle-orm");
const { db, sqlite, schema } = await import("@/db");
const { setKaissaFetchForTests, setKaissaSleepForTests } = await import("@/lib/kaissa/client");
const { resetAvailabilityCacheForTests } = await import("@/lib/kaissa/availability");
const { placeOrder } = await import("@/app/(shop)/actions");

const { brands, cartLines, carts, kaissaOrders, orders, payments, products, promotionRules, promotions } =
  schema;

/* ── the shop's system, faked ────────────────────────────────────────────── */

/** Every request the action made. */
let sent = [];
/** What POST /orders answers, taken in order; the last one repeats. */
let orderReplies = [];
/** Per-SKU availability overrides for the test in hand. */
let availabilityBySku = new Map();
/** Holds every /availability call until `openAfter` of them have arrived. */
let gate = null;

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

/** Arms a gate that releases only once `count` availability calls are waiting. */
function gateAvailability(count) {
  let release;
  const opened = new Promise((resolve) => {
    release = resolve;
  });
  gate = { count, arrived: 0, opened, release };
}

async function passGate() {
  if (!gate) return;
  gate.arrived += 1;
  if (gate.arrived >= gate.count) gate.release();
  await gate.opened;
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
  sqlite.close();
  rmSync(SCRATCH, { recursive: true, force: true });
});

beforeEach(() => {
  sent = [];
  orderReplies = [orderCreated()];
  availabilityBySku = new Map();
  gate = null;
  resetAvailabilityCacheForTests();
  cookieJar.clear();
  sqlite.exec(`
    DELETE FROM email_outbox;
    DELETE FROM kaissa_orders;
    DELETE FROM payments;
    DELETE FROM promotion_redemptions;
    DELETE FROM order_discounts;
    DELETE FROM order_lines;
    DELETE FROM orders;
    DELETE FROM cart_lines;
    DELETE FROM carts;
    DELETE FROM promotion_rules;
    DELETE FROM promotions;
    DELETE FROM products;
    DELETE FROM brands;
  `);
});

/* ── fixtures ────────────────────────────────────────────────────────────── */

/** One tire in the catalogue and four of it in an open cart. */
function seedCart({ unitPriceCents = TIRE_PRICE_CENTS, catalogueCents = TIRE_PRICE_CENTS, qty = 4 } = {}) {
  const brand = db.insert(brands).values({ slug: "torch", name: "Torch" }).returning({ id: brands.id }).get();
  const product = db
    .insert(products)
    .values({
      sku: TIRE_SKU,
      slug: "torch-w1-2256517",
      kind: "tire",
      name: "Torch W1",
      brandId: brand.id,
      category: "winter",
      priceCents: catalogueCents,
      unit: "per tire",
      sizeCode: "225/65R17",
      loadIndex: "102",
      speedRating: "H",
      stock: 20,
      active: 1,
    })
    .returning({ id: products.id })
    .get();

  const cart = db
    .insert(carts)
    .values({ token: CART_TOKEN, status: "active", fulfilment: "pickup" })
    .returning({ id: carts.id })
    .get();

  db.insert(cartLines)
    .values({
      cartId: cart.id,
      productId: product.id,
      sku: TIRE_SKU,
      kind: "tire",
      category: "winter",
      brandSlug: "torch",
      qty,
      unitPriceCents,
    })
    .run();

  cookieJar.set("fh_cart", CART_TOKEN);
  return { cartId: cart.id, productId: product.id };
}

/** An always-on promotion that takes the whole order to nothing. */
function seedEverythingFree() {
  const promotion = db
    .insert(promotions)
    .values({
      slug: "everything-free",
      name: "Everything free",
      type: "percent_off",
      requiresCode: 0,
      stackable: 1,
      exclusive: 0,
      priority: 100,
      status: "active",
      audience: "all",
    })
    .returning({ id: promotions.id })
    .get();

  db.insert(promotionRules)
    .values([
      { promotionId: promotion.id, ruleType: "target", scope: "order", selectorKind: "any" },
      {
        promotionId: promotion.id,
        ruleType: "benefit",
        benefitKind: "percent",
        percentBps: 10_000,
        applyTo: "order",
      },
    ])
    .run();
  return promotion.id;
}

function checkoutForm() {
  const form = new FormData();
  form.set("name", "Sarah Brown");
  form.set("email", "sarah@example.ca");
  form.set("phone", "416-555-0134");
  return form;
}

const EMPTY_STATE = { ok: false, message: "" };

/** Runs the action, turning Next's redirect throw into a plain result. */
async function submit() {
  try {
    return { redirected: null, state: await placeOrder(EMPTY_STATE, checkoutForm()) };
  } catch (error) {
    if (error instanceof RedirectError) return { redirected: error.url, state: null };
    throw error;
  }
}

const rowsOf = (table) => db.select().from(table).all();
const cartRow = (cartId) => db.select().from(carts).where(eq(carts.id, cartId)).get();
const lineOf = (cartId) =>
  db.select().from(cartLines).where(eq(cartLines.cartId, cartId)).get();
const ordersPosted = () => sent.filter((call) => call.url.endsWith("/orders"));

/* ────────────────────────────────────────────────────────────────────────────
   1. Two submits in flight
   ──────────────────────────────────────────────────────────────────────────*/

test("a second submit of the same cart is refused, and Kaissa is sent one order", async () => {
  const { cartId } = seedCart();
  availabilityBySku.set(TIRE_SKU, { price: 199.95 });
  // Both submits are held inside their first availability call, so both are
  // past the cart read and racing for the same row — the real double-click.
  gateAvailability(2);

  const [first, second] = await Promise.all([submit(), submit()]);

  const results = [first, second];
  const winners = results.filter((result) => result.redirected !== null);
  const losers = results.filter((result) => result.redirected === null);
  assert.equal(winners.length, 1, "exactly one submit may finish the checkout");
  assert.equal(losers.length, 1);
  assert.equal(losers[0].state.ok, false);
  assert.match(losers[0].state.message, /already being placed/i);

  assert.equal(rowsOf(orders).length, 1, "one order row");
  const pending = rowsOf(kaissaOrders);
  assert.equal(pending.length, 1, "one pending Kaissa record");
  assert.equal(ordersPosted().length, 1, "one POST /orders");
  assert.equal(ordersPosted()[0].body.external_order_id, pending[0].externalOrderId);
  assert.equal(pending[0].state, "sent");

  assert.equal(cartRow(cartId).status, "converted");
  assert.equal(cartRow(cartId).convertedOrderId, rowsOf(orders)[0].id);
  assert.equal(rowsOf(payments).length, 1, "one payment, not two");
});

test("a refused order hands the cart back so the customer can fix it", async () => {
  const { cartId } = seedCart();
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
  assert.equal(cartRow(cartId).status, "active");
  assert.equal(lineOf(cartId).qty, 2, "the cart was corrected from details.lines");
  assert.equal(rowsOf(orders)[0].status, "cancelled");
});

/* ────────────────────────────────────────────────────────────────────────────
   2. A cart that owes nothing
   ──────────────────────────────────────────────────────────────────────────*/

test("a fully discounted cart places a free order and captures nothing", async () => {
  const { cartId } = seedCart();
  seedEverythingFree();
  availabilityBySku.set(TIRE_SKU, { price: 199.95 });

  const { redirected, state } = await submit();

  assert.equal(state, null, "the checkout must finish, not throw at the authorisation");
  assert.match(redirected, /^\/checkout\/confirmation\/FH-/);

  const order = rowsOf(orders)[0];
  assert.equal(order.totalCents, 0);
  assert.equal(order.status, "paid");

  const posted = ordersPosted();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].body.channel_total, 0, "a zero channel_total is a real order");
  assert.equal(posted[0].body.tax_total, 0);

  const [payment, ...extra] = rowsOf(payments);
  assert.equal(extra.length, 0, "one payment row for the order");
  assert.equal(payment.amountCents, 0);
  assert.equal(payment.state, "captured", "nothing was held and nothing was taken");
  assert.equal(payment.expiresAt, null, "there is no hold to lapse");

  assert.equal(rowsOf(kaissaOrders)[0].state, "sent");
  assert.equal(cartRow(cartId).status, "converted");
});

/* ────────────────────────────────────────────────────────────────────────────
   3. The price the shop is selling at today
   ──────────────────────────────────────────────────────────────────────────*/

test("a price change stops the checkout, rewrites the cart and lets the customer resubmit", async () => {
  const { cartId } = seedCart();
  availabilityBySku.set(TIRE_SKU, { price: 219.95 });

  const { state } = await submit();

  assert.equal(state.ok, false);
  assert.match(state.message, /\$219\.95/);
  assert.match(state.message, /up from \$199\.95/);
  assert.equal(lineOf(cartId).unitPriceCents, 21995, "the cart now holds today's price");
  assert.equal(ordersPosted().length, 0, "nothing may be sent to the shop");
  assert.equal(rowsOf(orders).length, 0);
  assert.equal(rowsOf(payments).length, 0, "nothing may be authorised");
  assert.equal(cartRow(cartId).status, "active", "the cart is still the customer's");

  // Told what changed, they place it again — at the price they can now see.
  sent = [];
  const again = await submit();
  assert.match(again.redirected, /^\/checkout\/confirmation\/FH-/);
  const posted = ordersPosted();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].body.lines[0].unit_price, 219.95);
  assert.equal(rowsOf(orders)[0].subtotalCents, 87980);
});

test("a price cut stops the checkout too, rather than overcharging quietly", async () => {
  const { cartId } = seedCart();
  availabilityBySku.set(TIRE_SKU, { price: 179.95 });

  const { state } = await submit();

  assert.equal(state.ok, false);
  assert.match(state.message, /down from \$199\.95/);
  assert.equal(lineOf(cartId).unitPriceCents, 17995);
  assert.equal(rowsOf(orders).length, 0);
});

test("a null price on the availability row keeps the catalogue price and places the order", async () => {
  // Section 6.2: null is not a missing value, it means the shop never
  // published a web price and the catalogue price stands.
  seedCart();
  availabilityBySku.set(TIRE_SKU, { price: null });

  const { redirected } = await submit();

  assert.match(redirected, /^\/checkout\/confirmation\/FH-/);
  assert.equal(ordersPosted()[0].body.lines[0].unit_price, 199.95);
});

/* ────────────────────────────────────────────────────────────────────────────
   Demo mode is untouched
   ──────────────────────────────────────────────────────────────────────────*/

test("demo mode still places an order, with no claim and nothing asked of Kaissa", async () => {
  const { cartId } = seedCart();
  const url = process.env.KAISSA_STOREFRONT_URL;
  delete process.env.KAISSA_STOREFRONT_URL;
  try {
    const { redirected } = await submit();

    assert.match(redirected, /^\/checkout\/confirmation\/FH-/);
    assert.equal(sent.length, 0, "demo mode never calls the shop's system");
    assert.equal(rowsOf(orders).length, 1);
    assert.equal(rowsOf(orders)[0].status, "paid");
    assert.equal(rowsOf(orders)[0].paymentMethod, "demo");
    assert.equal(rowsOf(payments).length, 0);
    assert.equal(rowsOf(kaissaOrders).length, 0);
    // Converted inside the one transaction, exactly as before: no cart ever
    // sits in `checking_out` in demo mode.
    assert.equal(cartRow(cartId).status, "converted");
  } finally {
    process.env.KAISSA_STOREFRONT_URL = url;
  }
});

test("a catalogue price that moved under an open cart also stops the checkout", async () => {
  // No published web price, but the catalogue has been re-synced since the
  // line was added: the line is still stale and must not be charged.
  const { cartId } = seedCart({ unitPriceCents: 19995, catalogueCents: 20995 });
  availabilityBySku.set(TIRE_SKU, { price: null });

  const { state } = await submit();

  assert.equal(state.ok, false);
  assert.match(state.message, /\$209\.95/);
  assert.equal(lineOf(cartId).unitPriceCents, 20995);
  assert.equal(rowsOf(orders).length, 0);
});
