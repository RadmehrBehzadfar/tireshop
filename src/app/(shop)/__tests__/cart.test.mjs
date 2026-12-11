/**
 * src/app/(shop)/actions.ts — the cart actions, standalone mode.
 *
 *   P-079  a product that has left the catalogue never enters a cart, by any
 *          door, and a quantity stepper only edits lines already there;
 *   P-041  per-tire services follow the tire count after every change;
 *   P-047  a browser only ever opens a cart that is its own to open;
 *   P-042  coupon entry is throttled, says one thing for every code it will
 *          not apply, and stores only codes it accepted;
 *   P-035  a basket claimed by a checkout that died can be brought back.
 */

import assert from "node:assert/strict";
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
  seedCart,
  seedOrder,
  seedProduct,
  seedPromotion,
  setupTestDatabase,
  signInAs,
} from "../../../test/index.mjs";

process.env.SALES_MODE = "standalone";

setupTestDatabase();

const { eq } = await import("drizzle-orm");
const { db, cartLines, carts, emailOutbox, sessions } = await import("@/db");
const actions = await import("@/app/(shop)/actions");
const { readCart } = await import("@/components/shop/cart");

const IDLE = { ok: false };

function form(fields) {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    for (const item of Array.isArray(value) ? value : [value]) body.append(name, String(item));
  }
  return body;
}

const linesOf = async (cartId) =>
  Object.fromEntries(
    (await db.select().from(cartLines).where(eq(cartLines.cartId, cartId))).map((line) => [line.sku, line.qty]),
  );

async function service(sku, overrides = {}) {
  return seedProduct({ kind: "service", sku, slug: sku.toLowerCase(), name: sku, unit: "per tire", ...overrides });
}

/** A browser with a cart of four tires and four of each per-tire service. */
async function fittedCart() {
  const tire = await seedProduct({ stock: 20 });
  const mount = await service("SVC-MOUNT-BALANCE", { category: "install" });
  const stems = await service("SVC-VALVE-STEM", { category: "labour" });
  const browser = newBrowser();
  const { cartId, token } = await seedCart({
    cookie: false,
    fulfilment: "install",
    lines: [
      { product: tire, qty: 4 },
      { product: mount, qty: 4 },
      { product: stems, qty: 4 },
    ],
  });
  browser.setCookie(CART_COOKIE, token);
  return { browser, cartId, tire };
}

/* ────────────────────────────────────────────────────────────────────────────
   P-079
   ──────────────────────────────────────────────────────────────────────────*/

describe("a product that has left the catalogue never enters a cart", () => {
  test("not as a tire, not as a service, not through quick book", async () => {
    const tire = await seedProduct({ active: false });
    const job = await service("SVC-RETIRED", { active: false });
    const browser = newBrowser();

    const asTire = await runAs(browser, () => actions.addTireToCart(IDLE, form({ sku: tire.sku, qty: 4 })));
    const asService = await runAs(browser, () => actions.addServiceToCart(IDLE, form({ sku: job.sku })));
    const quick = await runAs(browser, () => outcome(() => actions.bookAndGoToCart(form({ sku: job.sku }))));

    assert.equal(asTire.ok, false);
    assert.equal(asService.ok, false);
    assert.equal(quick.redirect, "/services");
    assert.equal((await rowsOf(cartLines)).length, 0);
  });

  test("not as a ticked add-on, and not as the fitting a fulfilment choice implies", async () => {
    const tire = await seedProduct({ stock: 20 });
    const stems = await service("SVC-VALVE-STEM", { active: false });
    await service("SVC-MOUNT-BALANCE", { category: "install", active: false });
    const browser = newBrowser();

    const added = await runAs(browser, () =>
      actions.addTireToCart(IDLE, form({ sku: tire.sku, qty: 4, fulfilment: "install", addon: stems.sku })),
    );

    assert.equal(added.ok, true);
    const [cart] = await rowsOf(carts);
    assert.deepEqual(await linesOf(cart.id), { [tire.sku]: 4 });
  });

  test("a quantity stepper cannot add a SKU that is not already in the cart", async () => {
    const { browser, cartId } = await fittedCart();
    const other = await seedProduct({ stock: 20 });

    await runAs(browser, () => actions.updateCartLine(form({ sku: other.sku, qty: 4 })));

    assert.equal((await linesOf(cartId))[other.sku], undefined);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   P-041
   ──────────────────────────────────────────────────────────────────────────*/

describe("per-tire services follow the tires", () => {
  test("four tires down to two takes the fitting and the stems down to two", async () => {
    const { browser, cartId, tire } = await fittedCart();

    await runAs(browser, () => actions.updateCartLine(form({ sku: tire.sku, qty: 2 })));

    assert.deepEqual(await linesOf(cartId), { [tire.sku]: 2, "SVC-MOUNT-BALANCE": 2, "SVC-VALVE-STEM": 2 });
  });

  test("taking the last tire out takes the per-tire services with it", async () => {
    const { browser, cartId, tire } = await fittedCart();

    await runAs(browser, () => actions.updateCartLine(form({ sku: tire.sku, qty: 0 })));

    assert.deepEqual(await linesOf(cartId), {});
  });

  test("a per-tire service cannot be stepped above the tire count", async () => {
    const { browser, cartId, tire } = await fittedCart();

    await runAs(browser, () => actions.updateCartLine(form({ sku: "SVC-VALVE-STEM", qty: 6 })));

    assert.deepEqual(await linesOf(cartId), { [tire.sku]: 4, "SVC-MOUNT-BALANCE": 4, "SVC-VALVE-STEM": 4 });
  });

  test("a valve stem bought on its own, with no tires, is left as the customer set it", async () => {
    const stems = await service("SVC-VALVE-STEM", { category: "labour" });
    const browser = newBrowser();

    await runAs(browser, () => actions.addServiceToCart(IDLE, form({ sku: stems.sku, qty: 2 })));

    const [cart] = await rowsOf(carts);
    assert.deepEqual(await linesOf(cart.id), { [stems.sku]: 2 });
  });

  test("a tire add cannot put more in the cart than the shelf holds", async () => {
    const tire = await seedProduct({ stock: 3 });
    const browser = newBrowser();

    const refused = await runAs(browser, () => actions.addTireToCart(IDLE, form({ sku: tire.sku, qty: 4 })));

    assert.equal(refused.ok, false);
    assert.match(refused.message, /We have 3/);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   P-047
   ──────────────────────────────────────────────────────────────────────────*/

test("a signed-out browser holding a customer's cart cookie cannot see, edit or check out that cart", async () => {
  const customer = await createUser({ emailVerifiedAt: Date.now(), password: null });
  const tire = await seedProduct({ stock: 20 });
  const job = await service("SVC-ALIGNMENT", { unit: "per vehicle", category: "labour" });
  const { cartId, token } = await seedCart({ cookie: false, userId: customer.id, lines: [{ product: tire, qty: 4 }] });
  const shared = newBrowser({ cookies: { [CART_COOKIE]: token } });

  const seen = await runAs(shared, () => readCart());
  await runAs(shared, () => actions.updateCartLine(form({ sku: tire.sku, qty: 1 })));
  await runAs(shared, () => actions.addServiceToCart(IDLE, form({ sku: job.sku })));

  assert.equal(seen.id, null, "the cart page shows nothing");
  assert.deepEqual(await linesOf(cartId), { [tire.sku]: 4 }, "the customer's basket is untouched");
  assert.notEqual(shared.cookie(CART_COOKIE), token, "the browser was given a cart of its own");
  const own = await rowsOf(carts);
  assert.equal(own.length, 2);
  assert.equal(own.find((row) => row.id !== cartId).userId, null);

  // And the customer, signed in on their own browser, still has theirs.
  const browser = await signInAs(customer);
  browser.setCookie(CART_COOKIE, token);
  assert.equal((await runAs(browser, () => readCart())).id, cartId);
});

/* ────────────────────────────────────────────────────────────────────────────
   P-042
   ──────────────────────────────────────────────────────────────────────────*/

describe("coupon entry", () => {
  const apply = (browser, code, headers = {}) =>
    runAs(browser, () => actions.applyCoupon(IDLE, form({ code })), { headers });

  async function cartBrowser() {
    const tire = await seedProduct({ stock: 20 });
    const browser = newBrowser();
    const { cartId, token } = await seedCart({ cookie: false, lines: [{ product: tire, qty: 4 }] });
    browser.setCookie(CART_COOKIE, token);
    return { browser, cartId };
  }

  test("an unknown code and an expired one get the same words, and neither is stored", async () => {
    await seedPromotion({ coupon: "SPRING20", endsAt: Date.now() - 86_400_000 });
    const { browser, cartId } = await cartBrowser();

    const unknown = await apply(browser, "NOSUCHCODE");
    const expired = await apply(browser, "SPRING20");

    assert.equal(unknown.ok, false);
    assert.equal(expired.ok, false);
    assert.equal(unknown.message, expired.message);
    assert.doesNotMatch(unknown.message, /NOSUCHCODE|recognise/);
    assert.equal((await rowOf(carts, cartId)).couponCodes, null);
  });

  test("a refused code from a browser with no cart creates no cart", async () => {
    const browser = newBrowser();
    await apply(browser, "NOSUCHCODE");
    assert.equal((await rowsOf(carts)).length, 0);
  });

  test("a first-order code asks a guest to sign in, and is not stored", async () => {
    await seedPromotion({ coupon: "WELCOME25", audience: "first_order" });
    const { browser, cartId } = await cartBrowser();

    const result = await apply(browser, "welcome25");

    assert.equal(result.ok, false);
    assert.match(result.message, /Sign in to use WELCOME25/);
    assert.equal((await rowOf(carts, cartId)).couponCodes, null);
  });

  test("a good code is stored and applied; a fourth code is one too many", async () => {
    for (const code of ["ONE", "TWO", "THREE", "FOUR"]) await seedPromotion({ coupon: code, percentBps: 100 });
    const { browser, cartId } = await cartBrowser();

    for (const code of ["ONE", "TWO", "THREE"]) {
      const result = await apply(browser, code);
      assert.equal(result.ok, true, `${code}: ${result.message}`);
    }
    const fourth = await apply(browser, "FOUR");

    assert.equal(fourth.ok, false);
    assert.match(fourth.message, /3 codes/);
    assert.deepEqual(JSON.parse((await rowOf(carts, cartId)).couponCodes), ["ONE", "TWO", "THREE"]);
  });

  test("ten tries per IP in fifteen minutes, across browsers", async () => {
    const headers = { "x-real-ip": "203.0.113.7" };
    for (let attempt = 0; attempt < 10; attempt++) {
      const result = await apply(newBrowser(), `GUESS${attempt}`, headers);
      assert.doesNotMatch(result.message, /Too many/);
    }
    const blocked = await apply(newBrowser(), "GUESS10", headers);
    assert.equal(blocked.ok, false);
    assert.match(blocked.message, /Too many codes tried/);
    // Another caller is not affected.
    const other = await apply(newBrowser(), "GUESS11", { "x-real-ip": "198.51.100.4" });
    assert.doesNotMatch(other.message, /Too many/);
  });

  test("ten tries per cart, whatever IP the requests arrive from", async () => {
    const { browser } = await cartBrowser();
    for (let attempt = 0; attempt < 10; attempt++) {
      await apply(browser, `GUESS${attempt}`, { "x-real-ip": `203.0.113.${attempt + 1}` });
    }
    const blocked = await apply(browser, "GUESS10", { "x-real-ip": "203.0.113.200" });
    assert.match(blocked.message, /Too many codes tried/);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   P-035
   ──────────────────────────────────────────────────────────────────────────*/

describe("a basket a dead checkout left claimed", () => {
  async function claimedCart(minutesAgo, convertedOrderId = null) {
    const tire = await seedProduct({ stock: 20 });
    const browser = newBrowser();
    const claimedAt = Date.now() - minutesAgo * 60_000;
    const { cartId, token } = await seedCart({
      cookie: false,
      lines: [{ product: tire, qty: 4 }],
      status: "checking_out",
      checkoutClaimedAt: claimedAt,
      convertedOrderId,
    });
    browser.setCookie(CART_COOKIE, token);
    return { browser, cartId };
  }

  test("comes back once the claim is older than any checkout can run", async () => {
    const { browser, cartId } = await claimedCart(20);
    assert.equal((await runAs(browser, () => readCart())).id, null, "hidden while claimed");

    await runAs(browser, () => actions.restoreStrandedCart());

    const cart = await rowOf(carts, cartId);
    assert.equal(cart.status, "active");
    assert.equal(cart.checkoutClaimedAt, null);
    assert.equal((await runAs(browser, () => readCart())).id, cartId);
  });

  test("stays claimed while a checkout may still be running", async () => {
    const { browser, cartId } = await claimedCart(2);
    await runAs(browser, () => actions.restoreStrandedCart());
    assert.equal((await rowOf(carts, cartId)).status, "checking_out");
  });

  test("is finished as converted when the order it made stands", async () => {
    const { id: orderId } = await seedOrder({ status: "pending" });
    const { browser, cartId } = await claimedCart(20, orderId);
    await runAs(browser, () => actions.restoreStrandedCart());
    assert.equal((await rowOf(carts, cartId)).status, "converted");
  });

  test("is released by the next add to cart too, without the button", async () => {
    const { browser, cartId } = await claimedCart(20);
    const job = await service("SVC-ALIGNMENT", { unit: "per vehicle", category: "labour" });

    await runAs(browser, () => actions.addServiceToCart(IDLE, form({ sku: job.sku })));

    assert.equal((await rowOf(carts, cartId)).status, "active");
    assert.equal((await linesOf(cartId))[job.sku], 1, "the add landed in the customer's own basket");
    assert.equal((await rowsOf(carts)).length, 1);
  });
});


/* ────────────────────────────────────────────────────────────────────────────
   Review findings A, G, H, I
   ──────────────────────────────────────────────────────────────────────────*/

test("A: one network gets thirty adds to cart in ten minutes outside Kaissa mode", async () => {
  const job = await service("SVC-ALIGNMENT", { unit: "per vehicle", category: "labour" });
  const headers = { "x-real-ip": "203.0.113.9" };
  for (let attempt = 0; attempt < 30; attempt++) {
    const result = await runAs(newBrowser(), () => actions.addServiceToCart(IDLE, form({ sku: job.sku })), { headers });
    assert.equal(result.ok, true, `add ${attempt}: ${result.message}`);
  }
  const blocked = await runAs(newBrowser(), () => actions.addServiceToCart(IDLE, form({ sku: job.sku })), { headers });
  assert.equal(blocked.ok, false);
  assert.match(blocked.message, /a lot of baskets/);
  const other = await runAs(newBrowser(), () => actions.addServiceToCart(IDLE, form({ sku: job.sku })), {
    headers: { "x-real-ip": "198.51.100.8" },
  });
  assert.equal(other.ok, true);
});

test("G: a dead checkout whose order stands is finished, never handed back, and its copy is sent", async () => {
  const tire = await seedProduct({ stock: 20 });
  const { id: orderId } = await seedOrder({ status: "pending", paymentMethod: "pay_in_store", lines: [{ product: tire, qty: 4 }] });
  const browser = newBrowser();
  const { cartId, token } = await seedCart({
    cookie: false,
    lines: [{ product: tire, qty: 4 }],
    status: "checking_out",
    checkoutClaimedAt: Date.now() - 20 * 60_000,
    convertedOrderId: orderId,
  });
  browser.setCookie(CART_COOKIE, token);

  await runAs(browser, () => actions.restoreStrandedCart());

  assert.equal((await rowOf(carts, cartId)).status, "converted", "the basket is not offered for a second order");
  const copies = (await rowsOf(emailOutbox)).filter((row) => row.kind === "order_confirmation");
  assert.equal(copies.length, 1, "the written copy the dead checkout owed");
  assert.equal(copies[0].orderId, orderId);
  await runAs(browser, () => actions.restoreStrandedCart());
  assert.equal((await rowsOf(emailOutbox)).filter((row) => row.kind === "order_confirmation").length, 1);
});

describe("H: coupon limits", () => {
  test("one address hammering the form cannot lock everybody else out", async () => {
    await seedPromotion({ coupon: "WINTER10" });
    for (let attempt = 0; attempt < 60; attempt++) {
      await runAs(newBrowser(), () => actions.applyCoupon(IDLE, form({ code: `JUNK${attempt}` })), {
        headers: { "x-real-ip": "203.0.113.66" },
      });
    }
    const tire = await seedProduct({ stock: 20 });
    const customer = newBrowser({ headers: { "x-real-ip": "198.51.100.77" } });
    const { token } = await seedCart({ cookie: false, lines: [{ product: tire, qty: 4 }] });
    customer.setCookie(CART_COOKIE, token);

    const result = await runAs(customer, () => actions.applyCoupon(IDLE, form({ code: "WINTER10" })));

    assert.equal(result.ok, true, result.message);
    const { rateLimits } = await import("@/db");
    const [sitewide] = await db.select().from(rateLimits).where(eq(rateLimits.key, "coupon:sitewide"));
    assert.ok(sitewide.count <= 11, `only tries the caller's own buckets allowed are counted sitewide (got ${sitewide.count})`);
  });

  test("an IPv6 /64 is one caller, whichever address in it each request uses", async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      await runAs(newBrowser(), () => actions.applyCoupon(IDLE, form({ code: `GUESS${attempt}` })), {
        headers: { "x-real-ip": `2001:db8:1:2::${(attempt + 1).toString(16)}` },
      });
    }
    const blocked = await runAs(newBrowser(), () => actions.applyCoupon(IDLE, form({ code: "GUESS10" })), {
      headers: { "x-real-ip": "2001:0db8:0001:0002:ffff:ffff:ffff:fffe" },
    });
    assert.match(blocked.message, /Too many codes tried/);
    const neighbour = await runAs(newBrowser(), () => actions.applyCoupon(IDLE, form({ code: "GUESS11" })), {
      headers: { "x-real-ip": "2001:db8:1:3::1" },
    });
    assert.doesNotMatch(neighbour.message, /Too many/);
  });
});

test("I: a signed-in customer working in an unowned basket makes it theirs, so the next visitor cannot open it", async () => {
  const customer = await createUser({ emailVerifiedAt: Date.now(), password: null });
  const tire = await seedProduct({ stock: 20 });
  const { cartId, token } = await seedCart({ cookie: false, lines: [], userId: null });
  const browser = newBrowser();
  browser.setCookie(CART_COOKIE, token);
  // A sign-in path that did not adopt the basket.
  await signInAs(customer, { browser });

  const added = await runAs(browser, () => actions.addTireToCart(IDLE, form({ sku: tire.sku, qty: 4, fulfilment: "pickup" })));
  assert.equal(added.ok, true, added.message);
  assert.equal((await rowOf(carts, cartId)).userId, customer.id);

  await db.delete(sessions).where(eq(sessions.userId, customer.id));
  const seen = await runAs(browser, () => readCart());
  assert.equal(seen.lines.length, 0, "a signed-out browser no longer opens the customer's basket");
});
