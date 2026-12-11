/**
 * src/app/(shop)/actions.ts — placing an order where the website owns the
 * shelf (SALES_MODE=standalone) and the customer pays at the counter.
 *
 * What these lock in, each a way the old checkout went wrong:
 *   - an unpaid reservation is never recorded as paid, and there is no
 *     payment row for money nobody took (P-004, P-031);
 *   - stock moves by a conditional decrement with one ledger row, and the
 *     last unit cannot be sold twice (P-034);
 *   - one cart is one order however often Place order is pressed (P-031);
 *   - a coupon's last use goes to exactly one order (P-036);
 *   - the price, the total the customer saw and the slot are re-checked on
 *     the server (P-039, P-040), and the terms must be accepted (P-023);
 *   - production refuses to sell on a demo, a simulated or a missing setting;
 *   - a guest's confirmation needs their token, not just the reference (P-080);
 *   - a customer can cancel only their own order, and cancelling gives back
 *     the bay, the coupon use and the tires, once (P-037).
 *
 * Every call runs as a real request from a real browser (runAs), against the
 * migrated schema in PGlite.
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import "../../../test/setup.mjs";
import {
  CART_COOKIE,
  createUser,
  newBrowser,
  outcome,
  rowOf,
  rowsOf,
  runAs,
  seedAppointment,
  seedCart,
  seedProduct,
  seedPromotion,
  setupTestDatabase,
  signInAs,
  withEnv,
} from "../../../test/index.mjs";

process.env.SALES_MODE = "standalone";
process.env.SHOP_NOTIFY_EMAIL = "shop@example.test";
process.env.SITE_ORIGIN = "https://shop.example.test";

setupTestDatabase();

const { eq } = await import("drizzle-orm");
const {
  db,
  appointments,
  carts,
  emailOutbox,
  inventoryMovements,
  orders,
  payments,
  products,
  promotionRedemptions,
  promotions,
  storageContracts,
} = await import("@/db");
const { placeOrder, requestOrderCancellation } = await import("@/app/(shop)/actions");
const { cartFingerprint, confirmationPermission } = await import("@/app/(shop)/checkout/policy");
const { readCart } = await import("@/components/shop/cart");
const { availableSlots, storageSeasonOptions, torontoParts, torontoToUtc } = await import("@/components/shop/scheduling");
const { currentTermsVersion, useLegalDirectory } = await import("@/lib/compliance/legal");
const { hashToken } = await import("@/lib/platform/tokens");

const IDLE = { ok: false };

/* ── fixtures ────────────────────────────────────────────────────────────── */

async function tire(overrides = {}) {
  return seedProduct({ sku: "TRC-W1-2256517", slug: "torch-w1-2256517", name: "Torch W1", priceCents: 19995, stock: 20, ...overrides });
}

async function fitting() {
  return seedProduct({
    kind: "service",
    sku: "SVC-MOUNT-BALANCE",
    slug: "mount-balance",
    name: "Mount and balance",
    category: "install",
    unit: "per tire",
    priceCents: 2500,
  });
}

/**
 * A browser holding a cart. `user` signs it in and makes the cart theirs.
 * `install` adds four of the fitting service, which books a bay.
 */
async function shopper({ product, qty = 4, install = false, user = null, couponCodes = null, ip = null } = {}) {
  const browser = user ? await signInAs(user) : newBrowser();
  if (ip) browser.headers["x-real-ip"] = ip;
  const lines = [{ product, qty }];
  if (install) lines.push({ product: await fitting(), qty });
  const { cartId, token } = await seedCart({
    cookie: false,
    lines,
    fulfilment: install ? "install" : "pickup",
    userId: user?.id ?? null,
    couponCodes: couponCodes ? JSON.stringify(couponCodes) : null,
  });
  browser.setCookie(CART_COOKIE, token);
  return { browser, cartId };
}

/** The form the checkout page renders for this browser's cart right now. */
async function checkoutForm(browser, fields = {}) {
  return runAs(browser, async () => {
    const cart = await readCart();
    const form = new FormData();
    form.set("name", "Sarah Anne Brown");
    form.set("email", "sarah@example.test");
    form.set("phone", "416-555-0134");
    form.set("terms", "accepted");
    form.set("fingerprint", cartFingerprint(cart));
    form.set("seenTotalCents", String(cart.price?.totalCents ?? ""));
    for (const [name, value] of Object.entries(fields)) {
      if (value === undefined) form.delete(name);
      else form.set(name, String(value));
    }
    return form;
  });
}

/** Presses Place order. Next's redirect comes back as `redirected`. */
async function place(browser, form) {
  const { value, redirect } = await runAs(browser, () => outcome(() => placeOrder(IDLE, form)));
  return { redirected: redirect, state: redirect === null ? value : null };
}

async function firstSlot() {
  const days = await availableSlots();
  assert.ok(days.length > 0, "the shop offers slots in the next two weeks");
  return days[0].slots[0].startsAt;
}

const stockOf = async (productId) => (await rowOf(products, productId)).stock;

/* ────────────────────────────────────────────────────────────────────────────
   The happy path
   ──────────────────────────────────────────────────────────────────────────*/

describe("a guest reserves four tires and a fitting", () => {
  test("the order is an unpaid reservation with its stock, its bay, its terms and its written copy", async () => {
    const product = await tire();
    const { browser, cartId } = await shopper({ product, install: true });
    const slot = await firstSlot();

    const { redirected, state } = await place(browser, await checkoutForm(browser, { slot }));
    assert.equal(state, null, `the order must go through, got: ${state?.message}`);

    const [order, ...others] = await rowsOf(orders);
    assert.equal(others.length, 0);
    // Reserved, booked, and never paid: nothing moved (P-004, P-031).
    assert.equal(order.status, "scheduled");
    assert.equal(order.paymentStatus, "unpaid");
    assert.equal(order.paymentMethod, "pay_in_store");
    assert.equal(order.paidAt, null);
    assert.equal((await rowsOf(payments)).length, 0);
    assert.equal(order.totalCents, Math.round((19995 * 4 + 2500 * 4) * 1.13));
    assert.equal(order.name, "Sarah Anne Brown");

    // The terms accepted, by version (P-023, P-009).
    assert.equal(order.termsVersion, currentTermsVersion());
    assert.ok(order.termsAcceptedAt > 0);

    // The guest's way back in is a token only they hold (P-080).
    const url = new URL(redirected, "https://shop.example.test");
    assert.equal(url.pathname, `/checkout/confirmation/${order.reference}`);
    const key = url.searchParams.get("k");
    assert.ok(key && key.length >= 43);
    assert.equal(order.accessTokenHash, hashToken(key));

    // Four off the shelf, one ledger row with the balance it produced (P-034).
    assert.equal(await stockOf(product.id), 16);
    const movements = await rowsOf(inventoryMovements);
    assert.equal(movements.length, 1);
    assert.equal(movements[0].reason, "sale");
    assert.equal(movements[0].delta, -4);
    assert.equal(movements[0].balanceAfter, 16);
    assert.equal(movements[0].orderId, order.id);

    // The bay, with a reference from the sequence (P-019).
    const [booking] = await rowsOf(appointments);
    assert.equal(booking.status, "booked");
    assert.equal(booking.startsAt, slot);
    assert.equal(booking.bay, 1);
    assert.equal(booking.orderId, order.id);
    assert.match(booking.reference, /^APT-\d{4}-0001$/);

    // The written copy, to the customer, once (P-010).
    const mail = (await rowsOf(emailOutbox)).filter((row) => row.kind === "order_confirmation");
    assert.equal(mail.length, 1);
    assert.equal(mail[0].toAddress, "sarah@example.test");
    assert.equal(mail[0].dedupeKey, `order_confirmation:${order.id}`);
    assert.match(mail[0].bodyText, /Sarah Anne Brown/, "the consumer's full name");
    assert.match(mail[0].bodyText, new RegExp(order.reference));
    assert.match(mail[0].bodyText, /Pay in store/);
    assert.ok(mail[0].bodyText.includes(`/checkout/confirmation/${order.reference}?k=`), "a guest's copy links back with their token");

    // The cart is finished, and the browser forgets it.
    const cart = await rowOf(carts, cartId);
    assert.equal(cart.status, "converted");
    assert.equal(cart.convertedOrderId, order.id);
    assert.equal(browser.cookie(CART_COOKIE), null);
  });

  test("a signed-in customer's order links to their account and needs no guest token", async () => {
    const customer = await createUser({ emailVerifiedAt: Date.now(), password: null });
    const product = await tire();
    const { browser } = await shopper({ product, user: customer });

    const { redirected } = await place(browser, await checkoutForm(browser));

    const [order] = await rowsOf(orders);
    assert.equal(order.userId, customer.id);
    assert.equal(order.status, "pending", "collected loose, no bay: a reservation awaiting pickup");
    assert.equal(order.accessTokenHash, null);
    assert.equal(redirected, `/checkout/confirmation/${order.reference}`);
  });
});

test("a signed-in customer's storage season books a rack with its own reference, and cancelling frees it", async () => {
  const customer = await createUser({ emailVerifiedAt: Date.now(), password: null });
  const season = await seedProduct({
    kind: "service",
    sku: "SVC-STORAGE-SEASON",
    slug: "storage-season",
    name: "Seasonal storage",
    category: "storage",
    unit: "per season",
    priceCents: 12000,
  });
  const browser = await signInAs(customer);
  const { token } = await seedCart({ cookie: false, userId: customer.id, fulfilment: "storage", lines: [{ product: season, qty: 1 }] });
  browser.setCookie(CART_COOKIE, token);
  const option = storageSeasonOptions()[0];

  const { state } = await place(browser, await checkoutForm(browser, { slot: await firstSlot(), storageSeason: option.key }));
  assert.equal(state, null, `the order must go through, got: ${state?.message}`);

  const [order] = await rowsOf(orders);
  const [contract] = await rowsOf(storageContracts);
  assert.equal(contract.orderId, order.id);
  assert.equal(contract.userId, customer.id);
  assert.equal(contract.status, "awaiting_dropoff");
  assert.equal(contract.season, option.season);
  assert.match(contract.reference, /^STG-\d{4}-0001$/);
  assert.match(contract.bay, /^A-01-01$/, "the first free rack position");
  assert.equal(contract.priceCents, 12000);
  const [booking] = await rowsOf(appointments);
  assert.equal(booking.type, "storage_dropoff");

  const cancel = new FormData();
  cancel.set("orderId", String(order.id));
  await runAs(browser, () => requestOrderCancellation(cancel));
  assert.equal((await rowOf(storageContracts, contract.id)).status, "cancelled", "the rack position is free again");
  assert.equal((await rowOf(appointments, booking.id)).status, "cancelled");
});

/* ────────────────────────────────────────────────────────────────────────────
   Stock
   ──────────────────────────────────────────────────────────────────────────*/

describe("stock", () => {
  test("more than the shelf holds is refused, and nothing at all is written", async () => {
    const product = await tire({ stock: 3 });
    const { browser, cartId } = await shopper({ product, qty: 4 });

    const { state } = await place(browser, await checkoutForm(browser));

    assert.equal(state.ok, false);
    assert.match(state.message, /only have 3/);
    assert.equal((await rowsOf(orders)).length, 0);
    assert.equal((await rowsOf(inventoryMovements)).length, 0);
    assert.equal(await stockOf(product.id), 3);
    assert.equal((await rowOf(carts, cartId)).status, "active", "the claim rolled back with everything else");
  });

  test("two buyers for the last unit: one order, the shelf at zero, one ledger row", async () => {
    const product = await tire({ stock: 1 });
    const first = await shopper({ product, qty: 1 });
    const second = await shopper({ product, qty: 1 });
    const forms = [await checkoutForm(first.browser), await checkoutForm(second.browser)];

    const results = await Promise.all([place(first.browser, forms[0]), place(second.browser, forms[1])]);

    const won = results.filter((result) => result.redirected !== null);
    const lost = results.filter((result) => result.redirected === null);
    assert.equal(won.length, 1, "exactly one buyer gets the tire");
    assert.equal(lost.length, 1);
    assert.match(lost[0].state.message, /sold out|only have/i);
    assert.equal((await rowsOf(orders)).length, 1);
    assert.equal(await stockOf(product.id), 0);
    const movements = await rowsOf(inventoryMovements);
    assert.equal(movements.length, 1);
    assert.equal(movements[0].balanceAfter, 0);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Double submit
   ──────────────────────────────────────────────────────────────────────────*/

test("Place order pressed twice at once makes one order", async () => {
  const product = await tire();
  const { browser, cartId } = await shopper({ product });
  const form = await checkoutForm(browser);

  const results = await Promise.all([place(browser, form), place(browser, form)]);

  const won = results.filter((result) => result.redirected !== null);
  const lost = results.filter((result) => result.redirected === null);
  assert.equal(won.length, 1);
  assert.equal(lost.length, 1);
  assert.match(lost[0].state.message, /already being placed/i);
  assert.equal((await rowsOf(orders)).length, 1);
  assert.equal(await stockOf(product.id), 16, "the shelf moved once");
  assert.equal((await rowsOf(inventoryMovements)).length, 1);
  assert.equal((await rowOf(carts, cartId)).status, "converted");
});

/* ────────────────────────────────────────────────────────────────────────────
   Coupons
   ──────────────────────────────────────────────────────────────────────────*/

test("the last use of a coupon goes to exactly one of two racing orders (P-036)", async () => {
  const product = await tire();
  const { promotionId, code } = await seedPromotion({ coupon: "LASTONE", percentBps: 1000, usageLimit: 1 });
  const first = await shopper({ product, couponCodes: [code] });
  const second = await shopper({ product, couponCodes: [code] });
  const forms = [await checkoutForm(first.browser), await checkoutForm(second.browser)];

  const results = await Promise.all([place(first.browser, forms[0]), place(second.browser, forms[1])]);

  const won = results.filter((result) => result.redirected !== null);
  const lost = results.filter((result) => result.redirected === null);
  assert.equal(won.length, 1);
  assert.equal(lost.length, 1);
  assert.match(lost[0].state.message, /reached its limit|no longer available/);
  const placed = await rowsOf(orders);
  assert.equal(placed.length, 1, "the loser's order rolled back whole");
  assert.ok(placed[0].discountTotalCents > 0);
  assert.equal((await rowOf(promotions, promotionId)).usageCount, 1);
  assert.equal((await rowsOf(promotionRedemptions)).length, 1);
  assert.equal(await stockOf(product.id), 16, "the refused order took no stock");
});

/* ────────────────────────────────────────────────────────────────────────────
   What the customer saw is what they are charged (P-040)
   ──────────────────────────────────────────────────────────────────────────*/

describe("price integrity", () => {
  test("a catalogue price that moved under an open cart stops the order and reprices the cart", async () => {
    const product = await tire();
    const { browser, cartId } = await shopper({ product });
    await db.update(products).set({ priceCents: 20995 }).where(eq(products.id, product.id));

    const { state } = await place(browser, await checkoutForm(browser));

    assert.equal(state.ok, false);
    assert.match(state.message, /\$209\.95, up from \$199\.95/);
    assert.equal((await rowsOf(orders)).length, 0);
    const lines = await runAs(browser, () => readCart());
    assert.equal(lines.id, cartId);
    assert.equal(lines.lines[0].unitPriceCents, 20995);
  });

  test("a basket changed in another tab after the page loaded is refused with both totals", async () => {
    const product = await tire();
    const { browser, cartId } = await shopper({ product });
    const form = await checkoutForm(browser);
    const { cartLines } = await import("@/db");
    await db.update(cartLines).set({ qty: 2 }).where(eq(cartLines.cartId, cartId));

    const { state } = await place(browser, form);

    assert.equal(state.ok, false);
    assert.match(state.message, /total changed from \$903\.77 to \$451\.89/);
    assert.equal((await rowsOf(orders)).length, 0);
  });

  test("a form with no fingerprint is refused rather than trusted", async () => {
    const product = await tire();
    const { browser } = await shopper({ product });

    const { state } = await place(browser, await checkoutForm(browser, { fingerprint: undefined, seenTotalCents: undefined }));

    assert.equal(state.ok, false);
    assert.match(state.message, /changed since this page loaded/);
    assert.equal((await rowsOf(orders)).length, 0);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Slots (P-039, P-019)
   ──────────────────────────────────────────────────────────────────────────*/

/** The next Sunday at 10:00 in Toronto, inside the booking horizon: the shop is closed. */
function nextSunday() {
  for (let day = 1; day <= 8; day++) {
    const parts = torontoParts(Date.now() + day * 86_400_000);
    if (parts.weekday === 0) return torontoToUtc(parts.year, parts.month, parts.day, 10);
  }
  throw new Error("no Sunday in the next week");
}

describe("only an offered slot can be booked", () => {
  for (const [name, pick] of [
    ["a time in the past", async () => torontoToUtc(2020, 1, 6, 10)],
    ["an instant off the hourly grid", async () => (await firstSlot()) + 1],
    ["a closed day", async () => nextSunday()],
    ["something that is not a time", async () => "tomorrow at ten"],
  ]) {
    test(`${name} is refused and nothing is written`, async () => {
      const product = await tire();
      const { browser } = await shopper({ product, install: true });

      const { state } = await place(browser, await checkoutForm(browser, { slot: await pick() }));

      assert.equal(state.ok, false);
      assert.ok(state.errors?.slot, "the slot field is marked");
      assert.equal((await rowsOf(orders)).length, 0);
      assert.equal((await rowsOf(appointments)).length, 0);
      assert.equal(await stockOf(product.id), 20);
    });
  }

  test("a full slot is refused; once a booking in it is cancelled, it can be booked again", async () => {
    const product = await tire();
    const slot = await firstSlot();
    const taken = [];
    for (let bay = 1; bay <= 4; bay++) taken.push(await seedAppointment({ startsAt: slot, bay }));
    const { browser } = await shopper({ product, install: true });

    const refused = await place(browser, await checkoutForm(browser, { slot }));
    assert.equal(refused.state.ok, false);
    assert.ok(refused.state.errors?.slot);

    // The partial index ignores cancelled bookings: the freed bay is a real bay again.
    await db.update(appointments).set({ status: "cancelled" }).where(eq(appointments.id, taken[2].id));
    const placed = await place(browser, await checkoutForm(browser, { slot }));
    assert.equal(placed.state, null, `the freed bay must be bookable, got: ${placed.state?.message}`);
    const booking = (await rowsOf(appointments)).find((row) => row.orderId != null);
    assert.equal(booking.bay, 3);
    assert.equal(booking.startsAt, slot);
  });

  test("a basket that needs a bay must name a slot while any is offered", async () => {
    const product = await tire();
    const { browser } = await shopper({ product, install: true });

    const { state } = await place(browser, await checkoutForm(browser));

    assert.equal(state.ok, false);
    assert.match(state.message, /Pick a time/);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Terms and configuration
   ──────────────────────────────────────────────────────────────────────────*/

describe("the terms of sale", () => {
  test("the order is refused until the customer ticks the box", async () => {
    const product = await tire();
    const { browser } = await shopper({ product });

    const { state } = await place(browser, await checkoutForm(browser, { terms: undefined }));

    assert.equal(state.ok, false);
    assert.ok(state.errors?.terms);
    assert.equal((await rowsOf(orders)).length, 0);
  });

  test("terms that cannot be read refuse the order rather than record nothing", async () => {
    const product = await tire();
    const { browser } = await shopper({ product });
    const form = await checkoutForm(browser);
    useLegalDirectory(mkdtempSync(path.join(tmpdir(), "no-terms-")));
    try {
      const { state } = await place(browser, form);
      assert.equal(state.ok, false);
      assert.match(state.message, /Online ordering is switched off/);
      assert.equal((await rowsOf(orders)).length, 0);
    } finally {
      useLegalDirectory(null);
    }
  });
});

describe("production refuses to sell on anything but a real setting (P-004)", () => {
  for (const [name, env] of [
    ["the demo sales mode", { SALES_MODE: "demo" }],
    ["the simulated card provider", { SALES_MODE: "standalone", PAYMENT_PROVIDER: "simulated" }],
    ["no sales mode at all", { SALES_MODE: undefined }],
    ["a payment mode that is not built", { SALES_MODE: "standalone", PAYMENT_MODE: "card" }],
  ]) {
    test(`${name}`, async () => {
      const product = await tire();
      const { browser, cartId } = await shopper({ product });
      const form = await checkoutForm(browser);

      const { state } = await withEnv({ APP_ENV: "production", ...env }, () => place(browser, form));

      assert.equal(state.ok, false);
      assert.match(state.message, /Online ordering is switched off/);
      assert.equal((await rowsOf(orders)).length, 0);
      assert.equal((await rowsOf(payments)).length, 0);
      assert.equal(await stockOf(product.id), 20);
      assert.equal((await rowOf(carts, cartId)).status, "active");
    });
  }
});

/* ────────────────────────────────────────────────────────────────────────────
   Who can see and cancel an order
   ──────────────────────────────────────────────────────────────────────────*/

describe("the confirmation page (P-080)", () => {
  test("a guest's order opens with their token, and never with the reference alone", async () => {
    const product = await tire();
    const { browser } = await shopper({ product });
    const { redirected } = await place(browser, await checkoutForm(browser));
    const [order] = await rowsOf(orders);
    const key = new URL(redirected, "https://shop.example.test").searchParams.get("k");
    const stranger = await createUser({ emailVerifiedAt: Date.now(), password: null });
    const staff = await createUser({ role: "staff", password: null, totpEnabledAt: Date.now() });

    const ask = (input) => confirmationPermission({ reference: order.reference, session: null, key: null, ...input });
    assert.equal(await ask({}), null, "the reference alone opens nothing");
    assert.equal(await ask({ key: "x".repeat(43) }), null, "a wrong token opens nothing");
    assert.deepEqual(await ask({ key }), { orderId: order.id, viewer: "guest" });
    assert.equal(
      await ask({ session: { id: stranger.id, email: stranger.email, name: stranger.name, role: "customer" } }),
      null,
      "another customer's session opens nothing",
    );
    assert.deepEqual(await ask({ session: { id: staff.id, email: staff.email, name: staff.name, role: "staff" } }), {
      orderId: order.id,
      viewer: "staff",
    });
  });

  test("the page refuses anyone the permission check refuses, and no longer trusts a prefix", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("../checkout/confirmation/[ref]/page.tsx", import.meta.url), "utf8");
    assert.match(source, /const permitted = await confirmationPermission\(\{ reference, key, session \}\);/);
    assert.match(source, /if \(!permitted\) notFound\(\);/);
    assert.doesNotMatch(source, /startsWith\("F[HT]-"\)/);
  });
});

describe("cancelling (P-037)", () => {
  async function bookedOrderFor(customer) {
    const product = await tire();
    const { code, promotionId } = await seedPromotion({ coupon: "TENOFF", percentBps: 1000 });
    const { browser } = await shopper({ product, install: true, user: customer, couponCodes: [code] });
    const { state } = await place(browser, await checkoutForm(browser, { slot: await firstSlot() }));
    assert.equal(state, null, `setup order failed: ${state?.message}`);
    const [order] = await rowsOf(orders);
    return { order, product, promotionId, browser };
  }

  function cancelForm(orderId) {
    const form = new FormData();
    form.set("orderId", String(orderId));
    form.set("reason", "Plans changed");
    return form;
  }

  test("another customer, or nobody, cannot cancel it: nothing changes", async () => {
    const owner = await createUser({ emailVerifiedAt: Date.now(), password: null });
    const other = await createUser({ emailVerifiedAt: Date.now(), password: null });
    const { order, product } = await bookedOrderFor(owner);

    await runAs(other, () => requestOrderCancellation(cancelForm(order.id)));
    await runAs(null, () => requestOrderCancellation(cancelForm(order.id)));

    assert.equal((await rowOf(orders, order.id)).status, "scheduled");
    assert.equal((await rowsOf(appointments))[0].status, "booked");
    assert.equal(await stockOf(product.id), 16);
    assert.ok(!(await rowsOf(emailOutbox)).some((row) => row.kind === "customer_cancel_request"));
  });

  test("the owner cancels: the bay, the coupon use and the tires come back, once, even pressed twice", async () => {
    const owner = await createUser({ emailVerifiedAt: Date.now(), password: null });
    const { order, product, promotionId, browser } = await bookedOrderFor(owner);
    assert.equal((await rowOf(promotions, promotionId)).usageCount, 1);

    await Promise.all([
      runAs(browser, () => requestOrderCancellation(cancelForm(order.id))),
      runAs(browser, () => requestOrderCancellation(cancelForm(order.id))),
    ]);

    const after = await rowOf(orders, order.id);
    assert.equal(after.status, "cancelled");
    assert.ok(after.cancelledAt > 0);
    assert.equal((await rowsOf(appointments))[0].status, "cancelled", "the slot is free again");
    assert.equal((await rowOf(promotions, promotionId)).usageCount, 0);
    assert.equal((await rowsOf(promotionRedemptions)).length, 0);
    assert.equal(await stockOf(product.id), 20, "restocked exactly once");
    const returns = (await rowsOf(inventoryMovements)).filter((row) => row.reason === "return");
    assert.equal(returns.length, 1);
    assert.equal(returns[0].delta, 4);
    assert.equal(returns[0].balanceAfter, 20);
    const notices = (await rowsOf(emailOutbox)).filter((row) => row.kind === "customer_cancel_request");
    assert.equal(notices.length, 1, "the shop hears once");
  });

  test("a paid order is not cancelled online: the shop is asked instead", async () => {
    const owner = await createUser({ emailVerifiedAt: Date.now(), password: null });
    const { order, browser } = await bookedOrderFor(owner);
    await db.update(orders).set({ paymentStatus: "paid", paidAt: Date.now() }).where(eq(orders.id, order.id));

    await runAs(browser, () => requestOrderCancellation(cancelForm(order.id)));

    assert.equal((await rowOf(orders, order.id)).status, "scheduled");
    const notices = (await rowsOf(emailOutbox)).filter((row) => row.kind === "customer_cancel_request");
    assert.equal(notices.length, 1);
    assert.match(notices[0].subject, /asked to cancel/);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Abuse limits (review finding A)
   ──────────────────────────────────────────────────────────────────────────*/

describe("one caller cannot reserve the shop", () => {
  test("one network places at most five orders an hour, however many fresh carts it brings", async () => {
    const product = await tire({ stock: 60 });
    const results = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      const { browser } = await shopper({ product, qty: 1, ip: "203.0.113.66" });
      const form = await checkoutForm(browser, {
        email: `buyer${attempt}@example.test`,
        phone: `416-555-01${String(attempt).padStart(2, "0")}`,
      });
      results.push(await place(browser, form));
    }

    assert.equal(results.filter((result) => result.redirected !== null).length, 5);
    const sixth = results[5];
    assert.equal(sixth.state.ok, false);
    assert.match(sixth.state.message, /Too many orders from here/);
    assert.equal((await rowsOf(orders)).length, 5);
    assert.equal(await stockOf(product.id), 55, "the refused attempt reserved nothing");

    // Another network is not affected.
    const other = await shopper({ product, qty: 1, ip: "198.51.100.4" });
    const allowed = await place(other.browser, await checkoutForm(other.browser, { email: "other@example.test", phone: "905-555-0177" }));
    assert.equal(allowed.state, null, allowed.state?.message);
  });

  test("an email address, or a phone number, holds at most two unpaid reservations at once", async () => {
    const product = await tire({ stock: 60 });
    const placeAs = async (ip, email, phone) => {
      const { browser } = await shopper({ product, qty: 1, ip });
      return place(browser, await checkoutForm(browser, { email, phone }));
    };

    assert.equal((await placeAs("203.0.113.1", "Sam@Example.test", "416-555-0101")).state, null);
    assert.equal((await placeAs("203.0.113.2", "sam@example.test", "416 555 0102")).state, null);
    const thirdByEmail = await placeAs("203.0.113.3", " SAM@example.test", "416-555-0103");
    assert.equal(thirdByEmail.state.ok, false);
    assert.match(thirdByEmail.state.message, /already 2 reservations waiting/);

    assert.equal((await placeAs("203.0.113.4", "pat@example.test", "(905) 555-0199")).state, null);
    assert.equal((await placeAs("203.0.113.5", "lee@example.test", "905.555.0199")).state, null);
    const thirdByPhone = await placeAs("203.0.113.6", "kim@example.test", "905-555-0199");
    assert.equal(thirdByPhone.state.ok, false, "the same digits however they are typed");

    assert.equal((await rowsOf(orders)).length, 4);
    assert.equal(await stockOf(product.id), 56);

    // Paying for one (or cancelling it) frees a place.
    const [first] = await rowsOf(orders);
    await db.update(orders).set({ paymentStatus: "paid", paidAt: Date.now() }).where(eq(orders.id, first.id));
    assert.equal((await placeAs("203.0.113.7", "sam@example.test", "416-555-0104")).state, null);
  });

  test("a phone number with too few digits is refused before anything else", async () => {
    const product = await tire();
    const { browser } = await shopper({ product });
    const { state } = await place(browser, await checkoutForm(browser, { phone: "call me!" }));
    assert.equal(state.ok, false);
    assert.ok(state.errors?.phone);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Cancelling once the work has started (review finding C)
   ──────────────────────────────────────────────────────────────────────────*/

describe("a customer cannot cancel online once the work has started", () => {
  const cases = [
    ["the car is checked in", { status: "in_service" }],
    ["the fitting is done", { status: "completed" }],
    ["the appointment time has passed", { startsAt: Date.now() - 60 * 60_000, endsAt: Date.now() - 1 }],
  ];
  for (const [name, change] of cases) {
    test(`${name}: nothing is restocked or released, and the shop is asked instead`, async () => {
      const owner = await createUser({ emailVerifiedAt: Date.now(), password: null });
      const product = await tire();
      const { browser } = await shopper({ product, install: true, user: owner });
      const { state } = await place(browser, await checkoutForm(browser, { slot: await firstSlot() }));
      assert.equal(state, null, state?.message);
      const [order] = await rowsOf(orders);
      const [booking] = await rowsOf(appointments);
      await db.update(appointments).set(change).where(eq(appointments.id, booking.id));

      const form = new FormData();
      form.set("orderId", String(order.id));
      await runAs(browser, () => requestOrderCancellation(form));

      assert.equal((await rowOf(orders, order.id)).status, "scheduled");
      assert.equal(await stockOf(product.id), 16, "tires on the car are never put back on the shelf");
      assert.equal((await rowsOf(inventoryMovements)).filter((row) => row.reason === "return").length, 0);
      const notices = (await rowsOf(emailOutbox)).filter((row) => row.kind === "customer_cancel_request");
      assert.equal(notices.length, 1);
      assert.match(notices[0].subject, /asked to cancel/);
    });
  }

  test("a set already on the rack: the storage order is not cancelled online", async () => {
    const owner = await createUser({ emailVerifiedAt: Date.now(), password: null });
    const season = await seedProduct({
      kind: "service",
      sku: "SVC-STORAGE-SEASON",
      slug: "storage-season",
      name: "Seasonal storage",
      category: "storage",
      unit: "per season",
      priceCents: 12000,
    });
    const browser = await signInAs(owner);
    const { token } = await seedCart({ cookie: false, userId: owner.id, fulfilment: "storage", lines: [{ product: season, qty: 1 }] });
    browser.setCookie(CART_COOKIE, token);
    const { state } = await place(
      browser,
      await checkoutForm(browser, { slot: await firstSlot(), storageSeason: storageSeasonOptions()[0].key }),
    );
    assert.equal(state, null, state?.message);
    const [order] = await rowsOf(orders);
    const [contract] = await rowsOf(storageContracts);
    await db.update(storageContracts).set({ status: "active" }).where(eq(storageContracts.id, contract.id));

    const form = new FormData();
    form.set("orderId", String(order.id));
    await runAs(browser, () => requestOrderCancellation(form));

    assert.equal((await rowOf(orders, order.id)).status, "scheduled");
    assert.equal((await rowOf(storageContracts, contract.id)).status, "active");
  });
});
