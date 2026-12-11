/**
 * Attaching a guest basket at sign-in (src/lib/cart/claim.ts), and what the
 * sign-in does with the cookie afterwards (src/lib/auth/sign-in.ts).
 *
 * P-075  the four cases, a foreign cart left alone, sums, stock caps, and the
 *        whole thing in one transaction
 * P-047  a cookie naming another customer's cart is dropped, not adopted
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import "../../../test/setup.mjs";
import {
  CART_COOKIE,
  createUser,
  newBrowser,
  outcome,
  runAs,
  seedBrand,
  seedCart,
  seedProduct,
  setupTestDatabase,
} from "../../../test/index.mjs";
import { EMPTY, form } from "../../auth/__tests__/helpers.mjs";

setupTestDatabase();

const { eq } = await import("drizzle-orm");
const { db, carts, cartLines, products } = await import("@/db");
const { claimCartForUser } = await import("@/lib/cart/claim");
const { loginAction } = await import("@/lib/auth/actions");

async function catalogue() {
  const brand = await seedBrand({ slug: "torch-claim" });
  return {
    tire: await seedProduct({ brand: brand.id, stock: 6 }),
    other: await seedProduct({ brand: brand.id, stock: 20 }),
    service: await seedProduct({ kind: "service" }),
  };
}

async function cartRow(id) {
  const [row] = await db.select().from(carts).where(eq(carts.id, id));
  return row;
}

async function linesOf(cartId) {
  return db.select({ sku: cartLines.sku, qty: cartLines.qty }).from(cartLines).where(eq(cartLines.cartId, cartId)).orderBy(cartLines.sku);
}

test("nothing anywhere: nothing to do", async () => {
  const user = await createUser({ password: null });
  assert.deepEqual(await claimCartForUser(null, user.id), { cartId: null, token: null, merged: false, clearCookie: false });
});

test("guest full, account empty: the guest cart becomes the account's", async () => {
  const { tire } = await catalogue();
  const user = await createUser({ password: null });
  const guest = await seedCart({ lines: [{ product: tire, qty: 2 }], cookie: false });
  const outcome = await claimCartForUser(guest.token, user.id);
  assert.equal(outcome.cartId, guest.cartId);
  assert.equal((await cartRow(guest.cartId)).userId, user.id);
});

test("guest empty, account full: the cookie moves to the account's cart and the empty one is abandoned", async () => {
  const { tire } = await catalogue();
  const user = await createUser({ password: null });
  const guest = await seedCart({ cookie: false });
  const own = await seedCart({ userId: user.id, lines: [{ product: tire, qty: 1 }], cookie: false });
  const outcome = await claimCartForUser(guest.token, user.id);
  assert.deepEqual(outcome, { cartId: own.cartId, token: own.token, merged: false, clearCookie: false });
  assert.equal((await cartRow(guest.cartId)).status, "abandoned");
});

test("both full: merged into the account's cart, quantities summed, tires capped at stock, services never capped", async () => {
  const { tire, other, service } = await catalogue();
  const user = await createUser({ password: null });
  const own = await seedCart({ userId: user.id, lines: [{ product: tire, qty: 4 }, { product: service, qty: 1 }], cookie: false });
  const guest = await seedCart({ lines: [{ product: tire, qty: 4 }, { product: other, qty: 2 }, { product: service, qty: 3 }], cookie: false });

  const outcome = await claimCartForUser(guest.token, user.id);
  assert.equal(outcome.merged, true);
  assert.equal(outcome.cartId, own.cartId);
  assert.deepEqual(
    Object.fromEntries((await linesOf(own.cartId)).map((line) => [line.sku, line.qty])),
    { [tire.sku]: 6, [other.sku]: 2, [service.sku]: 4 },
    "4 + 4 tires capped at the 6 on the shelf",
  );
  assert.equal((await cartRow(guest.cartId)).status, "abandoned");

  // Signing in again does not add the guest's lines a second time.
  await claimCartForUser(guest.token, user.id);
  assert.equal((await linesOf(own.cartId)).find((line) => line.sku === other.sku).qty, 2);
});

test("a deactivated product does not come across in a merge", async () => {
  const { tire, other } = await catalogue();
  const user = await createUser({ password: null });
  const own = await seedCart({ userId: user.id, lines: [{ product: tire, qty: 1 }], cookie: false });
  const guest = await seedCart({ lines: [{ product: other, qty: 2 }], cookie: false });
  await db.update(products).set({ active: false }).where(eq(products.id, other.id));
  await claimCartForUser(guest.token, user.id);
  assert.deepEqual((await linesOf(own.cartId)).map((line) => line.sku), [tire.sku]);
});

test("another customer's cart under the cookie is never touched; the cookie is pointed home or dropped", async () => {
  const { tire } = await catalogue();
  const alice = await createUser({ password: null });
  const bob = await createUser({ password: null });
  const alicesCart = await seedCart({ userId: alice.id, lines: [{ product: tire, qty: 4 }], cookie: false });

  assert.deepEqual(await claimCartForUser(alicesCart.token, bob.id), { cartId: null, token: null, merged: false, clearCookie: true });
  const bobsOwn = await seedCart({ userId: bob.id, cookie: false });
  const pointed = await claimCartForUser(alicesCart.token, bob.id);
  assert.equal(pointed.cartId, bobsOwn.cartId);

  const row = await cartRow(alicesCart.cartId);
  assert.equal(row.userId, alice.id);
  assert.equal(row.status, "active");
  assert.equal((await linesOf(alicesCart.cartId))[0].qty, 4);
});

test("a failure mid-merge rolls the whole claim back", async () => {
  const { tire, other } = await catalogue();
  const user = await createUser({ password: null });
  const own = await seedCart({ userId: user.id, lines: [{ product: tire, qty: 1 }], cookie: false });
  const guest = await seedCart({ lines: [{ product: tire, qty: 1 }, { product: other, qty: 1 }], cookie: false });

  // Make the second write fail: an INSERT into the account's cart that violates qty > 0 is
  // impossible from the code, so break it at the database instead.
  await db.execute((await import("drizzle-orm")).sql.raw(
    "create function fail_insert() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$",
  ));
  await db.execute((await import("drizzle-orm")).sql.raw(
    "create trigger fail_cart_line_insert before insert on cart_lines for each row execute function fail_insert()",
  ));
  try {
    const outcome = await claimCartForUser(guest.token, user.id);
    assert.deepEqual(outcome, { cartId: null, token: null, merged: false, clearCookie: false });
  } finally {
    await db.execute((await import("drizzle-orm")).sql.raw("drop trigger fail_cart_line_insert on cart_lines"));
    await db.execute((await import("drizzle-orm")).sql.raw("drop function fail_insert()"));
  }
  assert.deepEqual((await linesOf(own.cartId)).map((line) => [line.sku, line.qty]), [[tire.sku, 1]], "the update to the tire line was rolled back");
  assert.equal((await cartRow(guest.cartId)).status, "active", "the guest cart was not abandoned");
});

test("signing in on a browser holding another customer's cart cookie drops the cookie (P-047)", async () => {
  const { tire } = await catalogue();
  const alice = await createUser({ password: null });
  const bob = await createUser({ emailVerifiedAt: Date.now() });
  const alicesCart = await seedCart({ userId: alice.id, lines: [{ product: tire, qty: 4 }], cookie: false });
  const browser = newBrowser({ cookies: { [CART_COOKIE]: alicesCart.token } });
  await runAs(browser, () => outcome(() => loginAction(EMPTY, form({ email: bob.email, password: bob.password }))));
  assert.equal(browser.cookie(CART_COOKIE), null);
});

test("signing in with a guest basket keeps the cookie on it, now owned by the account", async () => {
  const { tire } = await catalogue();
  const bob = await createUser({ emailVerifiedAt: Date.now() });
  const guest = await seedCart({ lines: [{ product: tire, qty: 2 }], cookie: false });
  const browser = newBrowser({ cookies: { [CART_COOKIE]: guest.token } });
  await runAs(browser, () => outcome(() => loginAction(EMPTY, form({ email: bob.email, password: bob.password }))));
  assert.equal(browser.cookie(CART_COOKIE), guest.token);
  assert.equal((await cartRow(guest.cartId)).userId, bob.id);
});
