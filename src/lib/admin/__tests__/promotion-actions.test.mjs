/**
 * Promotion writes (owner only), the pricing simulator (P-094: the
 * storefront's eco-fee mode and price), the product typeahead (P-060), and
 * the audit line on every export download (P-066).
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
  seedOrder,
  seedProduct,
  seedPromotion,
  setupTestDatabase,
  signInAs,
  snapshotTables,
} from "../../../test/index.mjs";

setupTestDatabase();

const { sql } = await import("drizzle-orm");
const { db, auditLog, coupons, orderDiscounts, promotionRules, promotions } = await import("@/db");
const { deletePromotion, savePromotion, searchCatalogueProducts, setPromotionStatus, simulateCart } = await import(
  "@/lib/admin/actions"
);
const { FULL_STATE_FIELD } = await import("@/lib/admin/promotion-form");
const ordersRoute = await import("@/app/admin/exports/orders/route");
const customersRoute = await import("@/app/admin/exports/customers/route");

const IDLE = { ok: false, message: null, error: null };
const FORM_IDLE = { ok: false, errors: {}, message: null };
const SIM_IDLE = {
  ok: false,
  error: null,
  lines: [],
  orderDiscounts: [],
  subtotalCents: 0,
  discountTotalCents: 0,
  ecoFeeCents: 0,
  installationCents: 0,
  taxCents: 0,
  totalCents: 0,
  rejectedCodes: [],
  shopperLabel: "Signed-out shopper",
};

function form(fields) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (Array.isArray(value)) for (const item of value) data.append(key, String(item));
    else if (value !== undefined) data.append(key, String(value));
  }
  return data;
}

function promotionForm(values, promotionId) {
  return form({ [FULL_STATE_FIELD]: JSON.stringify(values), ...(promotionId == null ? {} : { promotionId }) });
}

const TEN_OFF = {
  name: "Ten off",
  slug: "ten-off",
  type: "percent_off",
  status: "active",
  audience: "all",
  priority: "100",
  stackable: "1",
  targetScope: "order",
  targetValue: "",
  benefitKind: "percent",
  percent: "10",
  applyTo: "order",
};

let owner;
let staff;
let customer;

beforeEach(async () => {
  const privileged = { totpEnabledAt: Date.now(), password: null };
  owner = await createUser({ role: "owner", ...privileged });
  staff = await createUser({ role: "staff", ...privileged });
  customer = await createUser({ password: null });
});

describe("promotion writes are the owner's", () => {
  test("anonymous, customer and staff callers are refused, and nothing is written", async () => {
    const { promotionId } = await seedPromotion();
    const before = await snapshotTables(["promotions", "promotion_rules", "coupons", "audit_log"]);
    const customerBrowser = await signInAs(customer);
    const staffBrowser = await signInAs(staff);
    const calls = [
      () => savePromotion(FORM_IDLE, promotionForm(TEN_OFF)),
      () => savePromotion(FORM_IDLE, promotionForm({ ...TEN_OFF, slug: "edited" }, promotionId)),
      () => setPromotionStatus(IDLE, form({ promotionId, status: "paused" })),
      () => deletePromotion(IDLE, form({ promotionId })),
    ];
    for (const call of calls) {
      assert.ok((await outcome(() => runAs(null, call))).redirect);
      assert.ok((await outcome(() => runAs(customerBrowser, call))).redirect?.startsWith("/account"));
      assert.ok((await outcome(() => runAs(staffBrowser, call))).redirect?.startsWith("/account"));
    }
    assert.ok((await outcome(() => runAs(null, () => simulateCart(SIM_IDLE, form({ sku: "X", qty: 1 }))))).redirect);
    assert.ok((await outcome(() => runAs(customerBrowser, () => searchCatalogueProducts("torch")))).redirect);
    assert.deepEqual(await snapshotTables(["promotions", "promotion_rules", "coupons", "audit_log"]), before);
  });
});

describe("savePromotion", () => {
  test("creates the header, its rules and its coupon in one go, then lands on the promotion", async () => {
    const result = await outcome(() =>
      runAs(owner, () => savePromotion(FORM_IDLE, promotionForm({ ...TEN_OFF, requiresCode: "1", couponCode: "TEN10" }))),
    );
    const [promotion] = await rowsOf(promotions);
    assert.equal(result.redirect, `/admin/promotions/${promotion.id}?created=1`);
    assert.ok((await rowsOf(promotionRules)).length >= 2);
    assert.equal((await rowsOf(coupons))[0].code, "TEN10");
    const [entry] = await db.select().from(auditLog).where(sql`${auditLog.entity} = 'promotion'`);
    assert.equal(entry.action, "create");
  });

  test("an update audits what changed, before and after (P-090)", async () => {
    await outcome(() => runAs(owner, () => savePromotion(FORM_IDLE, promotionForm(TEN_OFF))));
    const [promotion] = await rowsOf(promotions);
    const result = await runAs(owner, () =>
      savePromotion(FORM_IDLE, promotionForm({ ...TEN_OFF, name: "Fifteen off", percent: "15" }, promotion.id)),
    );
    assert.equal(result.ok, true, result.message);
    const entries = await db.select().from(auditLog).where(sql`${auditLog.entity} = 'promotion' and ${auditLog.action} = 'update'`);
    assert.equal(entries.length, 1);
    const before = JSON.parse(entries[0].before);
    const after = JSON.parse(entries[0].after);
    assert.equal(before.name, "Ten off");
    assert.equal(after.name, "Fifteen off");
    assert.notEqual(before.headline, after.headline);
    assert.equal(after.slug, undefined, "unchanged fields are left out");
  });

  test("a forged promotion id is refused, not reported as saved", async () => {
    const result = await runAs(owner, () => savePromotion(FORM_IDLE, promotionForm(TEN_OFF, 9999)));
    assert.equal(result.ok, false);
    assert.equal((await rowsOf(promotions)).length, 0);
  });

  test("a slug or code another promotion holds comes back as a field error", async () => {
    await seedPromotion({ slug: "taken", coupon: "TAKEN1" });
    const result = await runAs(owner, () =>
      savePromotion(FORM_IDLE, promotionForm({ ...TEN_OFF, slug: "taken", requiresCode: "1", couponCode: "TAKEN1" })),
    );
    assert.equal(result.ok, false);
    assert.ok(result.errors.slug);
    assert.ok(result.errors.couponCode);
  });
});

describe("status and delete", () => {
  test("pausing is audited; deleting a promotion that is on an order is refused", async () => {
    const { promotionId } = await seedPromotion();
    const paused = await runAs(owner, () => setPromotionStatus(IDLE, form({ promotionId, status: "paused" })));
    assert.equal(paused.ok, true, paused.error);
    assert.equal((await rowOf(promotions, promotionId)).status, "paused");

    const order = await seedOrder();
    await db.insert(orderDiscounts).values({ orderId: order.id, promotionId, label: "Ten off", amountCents: 500, scope: "order" });
    const refused = await outcome(() => runAs(owner, () => deletePromotion(IDLE, form({ promotionId }))));
    assert.equal(refused.value?.ok, false);
    assert.ok(await rowOf(promotions, promotionId));
  });

  test("a promotion that never ran is deleted, with an audit line", async () => {
    const { promotionId } = await seedPromotion();
    const result = await outcome(() => runAs(owner, () => deletePromotion(IDLE, form({ promotionId }))));
    assert.equal(result.redirect, "/admin/promotions?deleted=1");
    assert.equal(await rowOf(promotions, promotionId), undefined);
    const [entry] = await db.select().from(auditLog).where(sql`${auditLog.action} = 'delete'`);
    assert.equal(entry.entityId, promotionId);
  });
});

describe("the simulator (P-094)", () => {
  test("prices like the storefront: no recycling fee or its HST online", async () => {
    const tire = await seedProduct({ sku: "TRC-SIM", priceCents: 20_000 });
    const result = await runAs(staff, () => simulateCart(SIM_IDLE, form({ sku: [tire.sku, tire.sku.toLowerCase()], qty: [2, 2] })));
    assert.equal(result.ok, true, result.error);
    assert.equal(result.lines.length, 1, "a SKU picked twice is one line");
    assert.equal(result.lines[0].qty, 4);
    assert.equal(result.ecoFeeCents, 0, "the fee is collected in store, as on every online order");
    assert.equal(result.subtotalCents, 80_000);
    assert.equal(result.taxCents, 10_400);
    assert.equal(result.totalCents, 90_400);
  });

  test("an unknown SKU is named, and an empty basket is refused", async () => {
    const missing = await runAs(staff, () => simulateCart(SIM_IDLE, form({ sku: "NOPE-1", qty: 1 })));
    assert.equal(missing.ok, false);
    assert.match(missing.error, /NOPE-1/);
    const empty = await runAs(staff, () => simulateCart(SIM_IDLE, form({})));
    assert.equal(empty.ok, false);
  });

  test("the typeahead finds products past any page cap, by SKU, name or size", async () => {
    await seedProduct({ sku: "TRC-FIND-ME", name: "Torch Findable" });
    const hits = await runAs(staff, () => searchCatalogueProducts("find-me"));
    assert.deepEqual(hits.map((hit) => hit.sku), ["TRC-FIND-ME"]);
    assert.deepEqual(await runAs(staff, () => searchCatalogueProducts("f")), []);
    assert.deepEqual(await runAs(staff, () => searchCatalogueProducts({ not: "a string" })), []);
  });
});

describe("exports are audited (P-066)", () => {
  test("each download writes who, which file and which range; a staff request is a 404 with no line", async () => {
    const ownerBrowser = await signInAs(owner);
    const response = await runAs(ownerBrowser, () =>
      ordersRoute.GET(new Request("https://shop.example.test/admin/exports/orders?from=2026-01-01&to=2026-03-31")),
    );
    assert.equal(response.status, 200);
    await response.text();
    const customers = await runAs(ownerBrowser, () => customersRoute.GET());
    assert.equal(customers.status, 200);
    await customers.text();

    const entries = await db.select().from(auditLog).where(sql`${auditLog.entity} = 'export'`).orderBy(auditLog.id);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].userId, owner.id);
    assert.match(entries[0].summary, /orders-\d{4}-\d{2}-\d{2}\.csv \(2026-01-01 to 2026-03-31\)/);
    assert.match(entries[1].summary, /customers.*\(everything\)/);

    const staffResponse = await runAs(staff, () => customersRoute.GET());
    assert.equal(staffResponse.status, 404);
    assert.equal((await db.select().from(auditLog).where(sql`${auditLog.entity} = 'export'`)).length, 2);
  });
});
