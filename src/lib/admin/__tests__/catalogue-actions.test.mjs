/**
 * Catalogue editing (P-028), against the real migrated schema in PGlite.
 *
 *   - listing and enrichment edits are the owner's: anonymous, customer and
 *     staff callers are refused and nothing changes;
 *   - stock movements are owner or staff, and refuse anonymous and customers;
 *   - in SALES_MODE=kaissa, price and stock are Kaissa's: both are refused
 *     while compare-at, listing, featuring and enrichment stay editable;
 *   - a stock movement is `stock + delta` guarded at zero, written with its
 *     ledger row and its audit line in one transaction: two at once are both
 *     counted, a write-off can never take the shelf negative, and a count
 *     taken against a stale figure is refused rather than undoing a sale;
 *   - every change is audited with what it replaced.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import "../../../test/setup.mjs";
import {
  createUser,
  outcome,
  runAs,
  revalidated,
  seedOrder,
  seedProduct,
  setupTestDatabase,
  signInAs,
  snapshotTables,
  withEnv,
} from "../../../test/index.mjs";
import { form } from "../../auth/__tests__/helpers.mjs";

setupTestDatabase();

const { and, asc, eq } = await import("drizzle-orm");
const { db, products, inventoryMovements, auditLog } = await import("@/db");
const { saveProductListingAction, saveProductEnrichmentAction, adjustStockAction } = await import(
  "@/lib/admin/catalogue-actions"
);
const { IDLE_ACTION_STATE: IDLE } = await import("@/lib/admin/types");
const { getProductDetail } = await import("@/lib/admin/queries");

const enrolled = () => ({ totpEnabledAt: Date.now(), emailVerifiedAt: Date.now() });
const owner = () => createUser({ role: "owner", password: null, ...enrolled() });
const staff = () => createUser({ role: "staff", password: null, ...enrolled() });

const KAISSA = {
  SALES_MODE: "kaissa",
  KAISSA_STOREFRONT_URL: "http://127.0.0.1:9/functions/v1/storefront-api",
  KAISSA_STOREFRONT_KEY: "test-key-not-real",
};
const STANDALONE = { SALES_MODE: "standalone" };

async function productRow(id) {
  const [row] = await db.select().from(products).where(eq(products.id, id));
  return row;
}

async function movementsFor(productId) {
  return db
    .select()
    .from(inventoryMovements)
    .where(eq(inventoryMovements.productId, productId))
    .orderBy(asc(inventoryMovements.id));
}

async function auditFor(productId, action) {
  return db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.entity, "product"), eq(auditLog.entityId, productId), eq(auditLog.action, action)));
}

function listing(product, fields = {}) {
  return form({
    productId: product.id,
    price: "199.95",
    compareAt: "",
    active: "1",
    ...fields,
  });
}

/* ────────────────────────────────────────────────────────────────────────────
   Who may call what
   ──────────────────────────────────────────────────────────────────────────*/

describe("who may edit the catalogue", () => {
  test("listing and enrichment are the owner's; stock is owner or staff; nobody else touches any of it", async () => {
    await owner();
    const clerk = await staff();
    const shopper = await createUser({ password: null, emailVerifiedAt: Date.now() });
    const tire = await seedProduct({ stock: 10 });

    const ownerOnly = [
      (s) => saveProductListingAction(s, listing(tire, { price: "1.00" })),
      (s) => saveProductEnrichmentAction(s, form({ productId: tire.id, blurb: "Changed", features: "" })),
    ];
    const counterWork = [(s) => adjustStockAction(s, form({ productId: tire.id, reason: "receive", qty: "4" }))];

    const tables = ["products", "inventory_movements", "audit_log"];
    const browsers = { anonymous: null, customer: await signInAs(shopper), staff: await signInAs(clerk) };
    const before = await snapshotTables(tables);

    for (const call of [...ownerOnly, ...counterWork]) {
      const anon = await outcome(() => runAs(browsers.anonymous, () => call(IDLE)));
      assert.match(anon.redirect ?? "", /^\/login/);
      const customer = await outcome(() => runAs(browsers.customer, () => call(IDLE)));
      assert.match(customer.redirect ?? "", /^\/account\?denied=/);
    }
    for (const call of ownerOnly) {
      const clerkTry = await outcome(() => runAs(browsers.staff, () => call(IDLE)));
      assert.match(clerkTry.redirect ?? "", /^\/account\?denied=owner/, "staff cannot change a price or a description");
    }
    assert.deepEqual(await snapshotTables(tables), before);

    // ...but staff do record stock.
    const received = await runAs(browsers.staff, () => counterWork[0](IDLE));
    assert.equal(received.ok, true, received.error ?? "");
    assert.equal((await productRow(tire.id)).stock, 14);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Listing
   ──────────────────────────────────────────────────────────────────────────*/

describe("the listing: price, compare-at, listed, featured", () => {
  test("the owner changes them in standalone mode, and the audit line has the diff", async () => {
    const boss = await owner();
    const tire = await seedProduct({ priceCents: 19995, compareAtCents: null, active: true, featured: false });

    const state = await withEnv(STANDALONE, () =>
      runAs(boss, () =>
        saveProductListingAction(IDLE, listing(tire, { price: "$1,189.50", compareAt: "1299", active: "", featured: "1" })),
      ),
    );
    assert.equal(state.ok, true, state.error ?? "");
    const row = await productRow(tire.id);
    assert.equal(row.priceCents, 118950);
    assert.equal(row.compareAtCents, 129900);
    assert.equal(row.active, false);
    assert.equal(row.featured, true);

    const [audit] = await auditFor(tire.id, "product.listing_updated");
    assert.deepEqual(JSON.parse(audit.before), { priceCents: 19995, compareAtCents: null, active: true, featured: false });
    assert.deepEqual(JSON.parse(audit.after), { priceCents: 118950, compareAtCents: 129900, active: false, featured: true });
  });

  test("a compare-at price at or below the price, or a junk price, is refused", async () => {
    const boss = await owner();
    const tire = await seedProduct({ priceCents: 19995 });
    for (const fields of [
      { price: "199.95", compareAt: "199.95" },
      { price: "199.95", compareAt: "150" },
      { price: "19.995" },
      { price: "" },
      { price: "-5" },
      { price: "200000" },
      { compareAt: "abc" },
    ]) {
      const state = await withEnv(STANDALONE, () => runAs(boss, () => saveProductListingAction(IDLE, listing(tire, fields))));
      assert.equal(state.ok, false, JSON.stringify(fields));
    }
    assert.equal((await productRow(tire.id)).priceCents, 19995);
    assert.equal((await auditFor(tire.id, "product.listing_updated")).length, 0);
  });

  test("in Kaissa mode the price is refused, while compare-at, listing and featuring still save", async () => {
    const boss = await owner();
    const tire = await seedProduct({ priceCents: 21000, active: true, featured: false });

    const priced = await withEnv(KAISSA, () => runAs(boss, () => saveProductListingAction(IDLE, listing(tire, { price: "99.00" }))));
    assert.equal(priced.ok, false);
    assert.match(priced.error ?? "", /Kaissa/);

    const state = await withEnv(KAISSA, () =>
      runAs(boss, () =>
        saveProductListingAction(IDLE, form({ productId: tire.id, compareAt: "260.00", active: "1", featured: "1" })),
      ),
    );
    assert.equal(state.ok, true, state.error ?? "");
    const row = await productRow(tire.id);
    assert.equal(row.priceCents, 21000, "Kaissa's price is untouched");
    assert.equal(row.compareAtCents, 26000);
    assert.equal(row.featured, true);
  });

  test("saving with nothing changed writes nothing", async () => {
    const boss = await owner();
    const tire = await seedProduct({ priceCents: 19995, active: true, featured: false });
    const state = await withEnv(STANDALONE, () => runAs(boss, () => saveProductListingAction(IDLE, listing(tire))));
    assert.equal(state.message, "Nothing had changed.");
    assert.equal((await auditFor(tire.id, "product.listing_updated")).length, 0);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Enrichment
   ──────────────────────────────────────────────────────────────────────────*/

describe("the description and specification", () => {
  test("the owner writes them in any mode; a service keeps no tire specification", async () => {
    const boss = await owner();
    const tire = await seedProduct({ severeSnow: false, treadPattern: "touring" });
    const service = await seedProduct({ kind: "service" });

    const state = await withEnv(KAISSA, () =>
      runAs(boss, () =>
        saveProductEnrichmentAction(
          IDLE,
          form({
            productId: tire.id,
            blurb: "  A winter tire for the 401 in February. ",
            features: "Siped blocks\n\n  Quiet on dry highway  \n",
            treadPattern: "winter",
            severeSnow: "1",
            mudSnow: "1",
            utqgTreadwear: "600",
            utqgTraction: "a",
            utqgTemperature: "B",
            warrantyKm: "80000",
          }),
        ),
      ),
    );
    assert.equal(state.ok, true, state.error ?? "");
    const row = await productRow(tire.id);
    assert.equal(row.blurb, "A winter tire for the 401 in February.");
    assert.deepEqual(JSON.parse(row.features), ["Siped blocks", "Quiet on dry highway"]);
    assert.equal(row.treadPattern, "winter");
    assert.equal(row.severeSnow, true);
    assert.equal(row.mudSnow, true);
    assert.equal(row.runFlat, false);
    assert.equal(row.utqgTreadwear, 600);
    assert.equal(row.utqgTraction, "A");
    assert.equal(row.utqgTemperature, "B");
    assert.equal(row.warrantyKm, 80000);
    const [audit] = await auditFor(tire.id, "product.enrichment_updated");
    assert.equal(JSON.parse(audit.before).severeSnow, false);
    assert.equal(JSON.parse(audit.after).severeSnow, true);

    const serviceState = await runAs(boss, () =>
      saveProductEnrichmentAction(IDLE, form({ productId: service.id, blurb: "Mount and balance.", features: "", severeSnow: "1" })),
    );
    assert.equal(serviceState.ok, true, serviceState.error ?? "");
    const serviceRow = await productRow(service.id);
    assert.equal(serviceRow.blurb, "Mount and balance.");
    assert.equal(serviceRow.severeSnow, false, "a service has no snow rating to set");
  });

  test("junk grades, numbers and lengths are refused", async () => {
    const boss = await owner();
    const tire = await seedProduct();
    for (const fields of [
      { utqgTraction: "Z" },
      { utqgTemperature: "AA" },
      { utqgTreadwear: "12.5" },
      { warrantyKm: "-1" },
      { treadPattern: "slick" },
      { blurb: "x".repeat(601) },
      { features: Array.from({ length: 9 }, (_, i) => `line ${i}`).join("\n") },
    ]) {
      const state = await runAs(boss, () => saveProductEnrichmentAction(IDLE, form({ productId: tire.id, blurb: "", features: "", ...fields })));
      assert.equal(state.ok, false, JSON.stringify(fields).slice(0, 60));
    }
    assert.equal((await auditFor(tire.id, "product.enrichment_updated")).length, 0);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Stock
   ──────────────────────────────────────────────────────────────────────────*/

describe("stock movements", () => {
  test("receive, write off and count each write one ledger row with the balance they produced", async () => {
    const clerk = await staff();
    const tire = await seedProduct({ stock: 20 });

    const received = await runAs(clerk, () =>
      adjustStockAction(IDLE, form({ productId: tire.id, reason: "receive", qty: "8", reference: "PO-2291", note: "" })),
    );
    assert.equal(received.ok, true, received.error ?? "");
    const damaged = await runAs(clerk, () =>
      adjustStockAction(IDLE, form({ productId: tire.id, reason: "damage", qty: "2", note: "Sidewall cut" })),
    );
    assert.equal(damaged.ok, true, damaged.error ?? "");
    const counted = await runAs(clerk, () =>
      adjustStockAction(IDLE, form({ productId: tire.id, reason: "count", counted: "25", seen: "26" })),
    );
    assert.equal(counted.ok, true, counted.error ?? "");

    assert.equal((await productRow(tire.id)).stock, 25);
    const ledger = await movementsFor(tire.id);
    assert.deepEqual(
      ledger.map((m) => [m.reason, m.delta, m.balanceAfter, m.userId]),
      [
        ["receive", 8, 28, clerk.id],
        ["damage", -2, 26, clerk.id],
        ["count", -1, 25, clerk.id],
      ],
    );
    assert.equal(ledger[0].reference, "PO-2291");
    assert.equal(ledger[1].note, "Sidewall cut");
    assert.equal((await auditFor(tire.id, "product.stock_adjusted")).length, 3);
  });

  test("a write-off past the shelf, a stale count, a service, zero and junk are refused", async () => {
    const boss = await owner();
    const tire = await seedProduct({ stock: 3 });
    const service = await seedProduct({ kind: "service" });

    const tooMany = await runAs(boss, () => adjustStockAction(IDLE, form({ productId: tire.id, reason: "damage", qty: "4" })));
    assert.match(tooMany.error ?? "", /Only 3/);
    const stale = await runAs(boss, () => adjustStockAction(IDLE, form({ productId: tire.id, reason: "count", counted: "9", seen: "5" })));
    assert.match(stale.error ?? "", /count again/);
    const same = await runAs(boss, () => adjustStockAction(IDLE, form({ productId: tire.id, reason: "count", counted: "3", seen: "3" })));
    assert.match(same.message ?? "", /matches/);
    const notStocked = await runAs(boss, () => adjustStockAction(IDLE, form({ productId: service.id, reason: "receive", qty: "1" })));
    assert.match(notStocked.error ?? "", /not stocked/);
    for (const fields of [
      { reason: "receive", qty: "0" },
      { reason: "receive", qty: "1.5" },
      { reason: "receive", qty: "10001" },
      { reason: "sale", qty: "1" },
      { reason: "sync", qty: "1" },
      { reason: "count", counted: "-1", seen: "3" },
    ]) {
      const state = await runAs(boss, () => adjustStockAction(IDLE, form({ productId: tire.id, ...fields })));
      assert.equal(state.ok, false, JSON.stringify(fields));
    }
    assert.equal((await productRow(tire.id)).stock, 3);
    assert.equal((await movementsFor(tire.id)).length, 0);
  });

  test("in Kaissa mode stock is Kaissa's and every movement is refused", async () => {
    const clerk = await staff();
    const tire = await seedProduct({ stock: 10 });
    const state = await withEnv(KAISSA, () =>
      runAs(clerk, () => adjustStockAction(IDLE, form({ productId: tire.id, reason: "receive", qty: "4" }))),
    );
    assert.equal(state.ok, false);
    assert.match(state.error ?? "", /Kaissa/);
    assert.equal((await productRow(tire.id)).stock, 10);
  });

  test("two receipts at once are both counted, and the ledger still sums to the shelf", async () => {
    const clerk = await staff();
    const boss = await owner();
    const tire = await seedProduct({ stock: 20 });

    const results = await Promise.all([
      runAs(clerk, () => adjustStockAction(IDLE, form({ productId: tire.id, reason: "receive", qty: "5" }))),
      runAs(boss, () => adjustStockAction(IDLE, form({ productId: tire.id, reason: "receive", qty: "3" }))),
    ]);
    assert.ok(results.every((r) => r.ok), JSON.stringify(results));
    assert.equal((await productRow(tire.id)).stock, 28);

    const ledger = await movementsFor(tire.id);
    assert.equal(ledger.length, 2);
    assert.equal(ledger.reduce((sum, m) => sum + m.delta, 0), 8);
    assert.equal(Math.max(...ledger.map((m) => m.balanceAfter)), 28, "the later movement's balance is the shelf");
    assert.deepEqual(new Set(ledger.map((m) => m.balanceAfter - m.delta)).size, 2, "each balance builds on the other");
  });

  test("two write-offs that together exceed the shelf: one lands, the shelf never goes negative", async () => {
    const clerk = await staff();
    const boss = await owner();
    const tire = await seedProduct({ stock: 5 });

    const results = await Promise.all([
      runAs(clerk, () => adjustStockAction(IDLE, form({ productId: tire.id, reason: "damage", qty: "4" }))),
      runAs(boss, () => adjustStockAction(IDLE, form({ productId: tire.id, reason: "damage", qty: "4" }))),
    ]);
    assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results));
    assert.equal((await productRow(tire.id)).stock, 1);
    assert.equal((await movementsFor(tire.id)).length, 1);
  });

  test("two counts against the same figure: the second is refused instead of overwriting the first", async () => {
    const clerk = await staff();
    const boss = await owner();
    const tire = await seedProduct({ stock: 12 });

    const results = await Promise.all([
      runAs(clerk, () => adjustStockAction(IDLE, form({ productId: tire.id, reason: "count", counted: "10", seen: "12" }))),
      runAs(boss, () => adjustStockAction(IDLE, form({ productId: tire.id, reason: "count", counted: "11", seen: "12" }))),
    ]);
    assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results));
    const stock = (await productRow(tire.id)).stock;
    assert.ok(stock === 10 || stock === 11);
    const ledger = await movementsFor(tire.id);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].balanceAfter, stock);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Review fixes: reserved tires, a $0 price, a refused count's stale figure
   ──────────────────────────────────────────────────────────────────────────*/

describe("a count in pay-in-store mode allows for tires set aside for open orders", () => {
  /** An order placed through checkout leaves a `sale` movement and has already taken `qty` off stock. */
  async function reservation(product, qty, status = "pending") {
    const order = await seedOrder({ lines: [{ product, qty }], status });
    await db.insert(inventoryMovements).values({
      productId: product.id, sku: product.sku, delta: -qty, reason: "sale", balanceAfter: 0,
      orderId: order.id, reference: order.reference, occurredAt: Date.now(),
    });
    return order;
  }

  test("counting the reserved tires on the shelf does not make them sellable again", async () => {
    const clerk = await staff();
    // 8 physically on the rack; a pay-in-store reservation for 4 took stock from 8 to 4.
    const tire = await seedProduct({ stock: 4 });
    await reservation(tire, 4);
    // A finished order's tires have left the building and are not set aside.
    await reservation(tire, 2, "fulfilled");

    const counted = await withEnv(STANDALONE, () =>
      runAs(clerk, () => adjustStockAction(IDLE, form({ productId: tire.id, reason: "count", counted: "8", seen: "8" }))),
    );
    assert.equal(counted.ok, true, counted.error ?? "");
    assert.match(counted.message ?? "", /matches/);
    assert.equal((await productRow(tire.id)).stock, 4, "still 4 to sell: the other 4 belong to the reservation");
    assert.equal((await movementsFor(tire.id)).filter((m) => m.reason === "count").length, 0);

    const short = await withEnv(STANDALONE, () =>
      runAs(clerk, () => adjustStockAction(IDLE, form({ productId: tire.id, reason: "count", counted: "7", seen: "8" }))),
    );
    assert.equal(short.ok, true, short.error ?? "");
    assert.equal((await productRow(tire.id)).stock, 3);
    const [count] = (await movementsFor(tire.id)).filter((m) => m.reason === "count");
    assert.equal(count.delta, -1);
    assert.equal(count.balanceAfter, 3);
    const audit = (await auditFor(tire.id, "product.stock_adjusted")).at(-1);
    assert.deepEqual(
      { ...JSON.parse(audit.after), movementId: undefined },
      { stock: 3, reason: "count", counted: 7, reserved: 4, movementId: undefined },
    );
  });

  test("a count below what is set aside is refused, and so is one taken against the sellable figure alone", async () => {
    const clerk = await staff();
    const tire = await seedProduct({ stock: 4 });
    await reservation(tire, 4);

    const below = await withEnv(STANDALONE, () =>
      runAs(clerk, () => adjustStockAction(IDLE, form({ productId: tire.id, reason: "count", counted: "3", seen: "8" }))),
    );
    assert.equal(below.ok, false);
    assert.match(below.error ?? "", /set aside/);

    const stale = await withEnv(STANDALONE, () =>
      runAs(clerk, () => adjustStockAction(IDLE, form({ productId: tire.id, reason: "count", counted: "8", seen: "4" }))),
    );
    assert.equal(stale.ok, false);
    assert.equal((await productRow(tire.id)).stock, 4);
  });

  test("the product page reports what is set aside", async () => {
    const clerk = await staff();
    const tire = await seedProduct({ stock: 4 });
    await reservation(tire, 3);
    await reservation(tire, 1, "cancelled");
    const detail = await runAs(clerk, () => getProductDetail(tire.sku), { mode: "component" });
    assert.equal(detail.reserved, 3);
  });

  test("a refused count refreshes the page, so the next attempt starts from the current figure", async () => {
    const clerk = await staff();
    const tire = await seedProduct({ stock: 6 });
    revalidated.length = 0;
    const stale = await runAs(clerk, () =>
      adjustStockAction(IDLE, form({ productId: tire.id, reason: "count", counted: "5", seen: "9" })),
    );
    assert.equal(stale.ok, false);
    assert.match(stale.error ?? "", /refreshed/);
    assert.ok(
      revalidated.some((entry) => String(entry.path ?? entry).includes(`/admin/products/${tire.sku}`)),
      JSON.stringify(revalidated),
    );
  });
});

describe("a price has to be a price", () => {
  test("$0.00 is refused", async () => {
    const boss = await owner();
    const tire = await seedProduct({ priceCents: 19995 });
    for (const price of ["0", "0.00", "$0"]) {
      const state = await withEnv(STANDALONE, () => runAs(boss, () => saveProductListingAction(IDLE, listing(tire, { price }))));
      assert.equal(state.ok, false, price);
    }
    assert.equal((await productRow(tire.id)).priceCents, 19995);
    const cent = await withEnv(STANDALONE, () => runAs(boss, () => saveProductListingAction(IDLE, listing(tire, { price: "0.01" }))));
    assert.equal(cent.ok, true, cent.error ?? "");
  });
});

