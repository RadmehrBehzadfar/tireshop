/**
 * Storefront reads: whose cart a request may open (P-047), what a tire with
 * no brand is called (P-069), and the catalogue memos.
 *
 * Runs against the shared harness (src/test): a migrated in-memory Postgres,
 * emptied before every test.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import "../../../test/setup.mjs";
import {
  createUser,
  newBrowser,
  runAs,
  seedBrand,
  seedCart,
  seedOrder,
  seedProduct,
  seedPromotion,
  setupTestDatabase,
  withEnv,
} from "../../../test/index.mjs";

setupTestDatabase();

const { db, carts, kaissaListings, products } = await import("@/db");
const { eq } = await import("drizzle-orm");
const cart = await import("@/components/shop/cart");
const catalogue = await import("@/components/shop/catalogue");
const fitment = await import("@/components/shop/fitment");

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
/* Signed-in reads go through getSession(), which the auth unit is moving to
   sessions.token_hash. Until it has, those tests are todos, not failures. */
const sessionReadsHash = /tokenHash/.test(readFileSync(path.join(REPO, "src/lib/auth/session.ts"), "utf8"));
const signedInTodo = sessionReadsHash ? false : "src/lib/auth/session.ts does not read sessions.tokenHash yet (unit A)";

beforeEach(() => {
  catalogue.resetCatalogueCaches();
  fitment.resetFitmentCache();
});

/** A browser holding only this cart's cookie. */
function browserWithCart(token) {
  return newBrowser({ cookies: { fh_cart: token } });
}

/* ────────────────────────────────────────────────────────────────────────────
   P-047: the cookie alone does not open a cart
   ──────────────────────────────────────────────────────────────────────────*/

describe("whose cart", () => {
  test("a cart that belongs to nobody opens for a guest and for whoever signs in with it", async () => {
    const tire = await seedProduct();
    const { cartId, token } = await seedCart({ lines: [{ product: tire }], cookie: false });
    const someone = await createUser({ password: null });

    assert.equal((await cart.findActiveCart(token, null))?.id, cartId);
    assert.equal((await cart.findActiveCart(token, someone.id))?.id, cartId, "the cart being adopted at sign-in");
  });

  test("a customer's cart does not open for a guest, or for another customer, with the same cookie", async () => {
    const tire = await seedProduct();
    const sarah = await createUser({ password: null });
    const omar = await createUser({ password: null });
    const { cartId, token } = await seedCart({ lines: [{ product: tire }], cookie: false, userId: sarah.id });

    assert.equal(await cart.findActiveCart(token, null), null, "signed out on a shared browser");
    assert.equal(await cart.findActiveCart(token, omar.id), null, "the next person to sign in");
    assert.equal((await cart.findActiveCart(token, sarah.id))?.id, cartId);
  });

  test("readCart and the header count show a guest nothing of a signed-out customer's basket", async () => {
    const tire = await seedProduct();
    const sarah = await createUser({ password: null });
    const { token } = await seedCart({ lines: [{ product: tire, qty: 4 }], cookie: false, userId: sarah.id });

    const view = await runAs(browserWithCart(token), () => cart.readCart(), { mode: "component" });
    assert.equal(view.id, null);
    assert.equal(view.lines.length, 0);
    assert.equal(await runAs(browserWithCart(token), () => cart.cartItemCount(), { mode: "component" }), 0);
  });

  test("a guest's own anonymous basket still reads, priced", async () => {
    const tire = await seedProduct({ priceCents: 20_000 });
    const { cartId, token } = await seedCart({ lines: [{ product: tire, qty: 4 }], cookie: false });

    const view = await runAs(browserWithCart(token), () => cart.readCart(), { mode: "component" });
    assert.equal(view.id, cartId);
    assert.equal(view.tireCount, 4);
    assert.equal(view.price.subtotalCents, 80_000);
    assert.equal(view.degraded, false);
    assert.equal(await runAs(browserWithCart(token), () => cart.cartItemCount(), { mode: "component" }), 4);
  });

  test("a converted or checking-out cart is not the open basket", async () => {
    const tire = await seedProduct();
    const { cartId, token } = await seedCart({ lines: [{ product: tire }], cookie: false });
    await db.update(carts).set({ status: "checking_out" }).where(eq(carts.id, cartId));
    assert.equal(await cart.findActiveCart(token, null), null);
  });

  test("a guest cart holding a first-order code is told to sign in, and gets no discount", async () => {
    const tire = await seedProduct({ priceCents: 20_000 });
    await seedPromotion({ audience: "first_order", coupon: "WELCOME25" });
    const { token } = await seedCart({
      lines: [{ product: tire, qty: 1 }],
      cookie: false,
      couponCodes: JSON.stringify(["WELCOME25"]),
    });

    const view = await runAs(browserWithCart(token), () => cart.readCart(), { mode: "component" });
    assert.equal(view.price.discountTotalCents, 0);
    assert.match(view.price.rejectedCodes[0].reason, /sign in/i);
  });

  test("signed in: your own basket reads, someone else's does not", { todo: signedInTodo }, async () => {
    const tire = await seedProduct();
    const sarah = await createUser({ password: null });
    const omar = await createUser({ password: null });
    const { cartId, token } = await seedCart({ lines: [{ product: tire }], cookie: false, userId: sarah.id });

    const { signInAs } = await import("../../../test/index.mjs");
    const sarahsBrowser = await signInAs(sarah, { browser: browserWithCart(token) });
    const omarsBrowser = await signInAs(omar, { browser: browserWithCart(token) });

    assert.equal((await runAs(sarahsBrowser, () => cart.readCart(), { mode: "component" })).id, cartId);
    assert.equal((await runAs(omarsBrowser, () => cart.readCart(), { mode: "component" })).id, null);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   P-069: no brand is not the house brand
   ──────────────────────────────────────────────────────────────────────────*/

describe("brand labels", () => {
  test("brandLabel never falls back to the shop's name", () => {
    assert.equal(catalogue.brandLabel(null), "Unbranded");
    assert.equal(catalogue.brandLabel(""), "Unbranded");
    assert.equal(catalogue.brandLabel("   "), "Unbranded");
    assert.equal(catalogue.brandLabel(" Torch "), "Torch");
    assert.equal(catalogue.UNBRANDED_LABEL, "Unbranded");
  });

  test("a tire with no brand row is Unbranded and not the house brand; a house brand says so itself", async () => {
    const bare = await seedProduct({ sku: "BARE-1" });
    await db.update(products).set({ brandId: null }).where(eq(products.id, bare.id));
    const house = await seedBrand({ slug: "house-line", name: "House Line", house: true });
    await seedProduct({ brand: house.id, sku: "HOUSE-1" });

    const tires = await catalogue.loadTires();
    const bareTire = tires.find((tire) => tire.sku === "BARE-1");
    assert.equal(bareTire.brandName, "Unbranded");
    assert.equal(bareTire.brandHouse, false);
    const houseTire = tires.find((tire) => tire.sku === "HOUSE-1");
    assert.equal(houseTire.brandName, "House Line");
    assert.equal(houseTire.brandHouse, true);

    const detail = await catalogue.loadTireBySku("BARE-1");
    assert.equal(detail.brandName, "Unbranded");
  });

  test("a cart line for an unbranded tire is Unbranded", async () => {
    const bare = await seedProduct();
    await db.update(products).set({ brandId: null }).where(eq(products.id, bare.id));
    const { token } = await seedCart({ lines: [{ product: bare }], cookie: false });
    const view = await runAs(browserWithCart(token), () => cart.readCart(), { mode: "component" });
    assert.equal(view.lines[0].brandName, "Unbranded");
  });

  test("a Kaissa listing with a blank brand is Unbranded", async () => {
    await db.insert(kaissaListings).values({
      sku: "KS-225-65-17",
      kaissaProductId: "kp_1",
      name: "Winter tire 225/65R17",
      brand: "  ",
      tireSize: "225/65R17",
      season: "winter",
      priceCents: 18_900,
      orderable: true,
      inStock: true,
      available: 8,
    });
    await withEnv({ KAISSA_STOREFRONT_URL: "https://kaissa.example.test", KAISSA_STOREFRONT_KEY: "k".repeat(40) }, async () => {
      catalogue.resetCatalogueCaches();
      const [tire] = await catalogue.loadTires();
      assert.equal(tire.sku, "KS-225-65-17");
      assert.equal(tire.brandName, "Unbranded");
      assert.equal(tire.brandHouse, false);
    });
    catalogue.resetCatalogueCaches();
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Catalogue memos
   ──────────────────────────────────────────────────────────────────────────*/

describe("catalogue memos", () => {
  test("sales counts are integers from Postgres, and resetCatalogueCaches shows a new sale at once", async () => {
    const tire = await seedProduct({ sku: "POP-1" });
    assert.equal((await catalogue.loadTires()).find((t) => t.sku === "POP-1").sold, 0);

    await seedOrder({ lines: [{ product: tire, qty: 4 }] });
    await seedOrder({ lines: [{ product: tire, qty: 2 }] });
    // Still inside the TTL: the memo answers.
    assert.equal((await catalogue.loadTires()).find((t) => t.sku === "POP-1").sold, 0);

    catalogue.resetCatalogueCaches();
    const sold = (await catalogue.loadTires()).find((t) => t.sku === "POP-1").sold;
    assert.strictEqual(sold, 6);
  });

  test("the fitment tree lists a vehicle with no sizes, and sizes in a stable order", async () => {
    const { fitmentVehicles, fitmentSizes } = await import("@/db");
    const [bare] = await db
      .insert(fitmentVehicles)
      .values({ year: 2020, make: "Honda", model: "Civic" })
      .returning({ id: fitmentVehicles.id });
    const [staggered] = await db
      .insert(fitmentVehicles)
      .values({ year: 2022, make: "Audi", model: "A4" })
      .returning({ id: fitmentVehicles.id });
    await db.insert(fitmentSizes).values([
      { vehicleId: staggered.id, width: 255, aspect: 35, rim: 19, sizeCode: "255/35R19", position: "rear" },
      { vehicleId: staggered.id, width: 225, aspect: 40, rim: 19, sizeCode: "225/40R19", position: "front" },
    ]);

    const tree = await fitment.loadFitmentTree();
    assert.deepEqual(tree.map((entry) => entry.make), ["Audi", "Honda"]);
    assert.deepEqual(tree[0].sizes.map((size) => size.position), ["front", "rear"]);
    assert.deepEqual(tree.find((entry) => entry.id === bare.id).sizes, []);
  });
});
