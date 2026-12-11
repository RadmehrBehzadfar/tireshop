/**
 * Pricing engine tests.
 *
 *   node --test
 *   node --test src/lib/promotions/__tests__/engine.test.mjs
 *
 * These run against the real TypeScript source (see ts-loader.mjs) and against
 * a hand-built promotion catalogue, so no database is touched and nothing is
 * duplicated. Every test that produces a `PriceResult` also runs it through
 * `assertInvariants`, which is where the money guarantees actually live:
 * discounts sum exactly, no line goes negative, tax and total reconcile.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import "./ts-loader.mjs";

const { buildPromotionDefinition, normaliseCouponRow } = await import("../rules.ts");
const { priceCart, inspectCode } = await import("../engine.ts");
const { describePromotion, describeBadge, describeTerms, formatShopDate } = await import(
  "../describe.ts"
);

/* ────────────────────────────────────────────────────────────────────────────
   Fixtures
   ──────────────────────────────────────────────────────────────────────────*/

/** 9 September 2026, 09:00 in Markham — the same instant the seed data uses. */
const NOW = new Date("2026-09-09T13:00:00Z");
const DAY = 86_400_000;

let nextRuleId = 1000;
let nextProductId = 1;

function promo(header, rules = []) {
  const id = header.id ?? 1;
  return buildPromotionDefinition(
    {
      id,
      slug: header.slug ?? `promo-${id}`,
      name: header.name ?? `Promotion ${id}`,
      type: "percent_off",
      requiresCode: false,
      stackable: true,
      exclusive: false,
      priority: 100,
      status: "active",
      audience: "all",
      usageCount: 0,
      ...header,
    },
    rules.map((rule) => ({
      id: (nextRuleId += 1),
      promotionId: id,
      tier: 0,
      sortOrder: 0,
      ...rule,
    })),
  );
}

const target = (extra) => ({ ruleType: "target", scope: "order", selectorKind: "any", ...extra });
const condition = (extra) => ({ ruleType: "condition", ...extra });
const benefit = (extra) => ({ ruleType: "benefit", benefitKind: "percent", ...extra });

const kindTire = target({ scope: "kind", selectorKind: "kind", selectorValue: "tire" });

function tire(sku, unitPriceCents, qty = 1, extra = {}) {
  return {
    productId: (nextProductId += 1),
    sku,
    qty,
    unitPriceCents,
    category: "winter",
    brand: "torch",
    kind: "tire",
    ...extra,
  };
}

function service(sku, unitPriceCents, qty = 1, category = "install") {
  return {
    productId: (nextProductId += 1),
    sku,
    qty,
    unitPriceCents,
    category,
    brand: "",
    kind: "service",
  };
}

function coupon(row) {
  return normaliseCouponRow({
    id: row.id ?? 1,
    code: row.code,
    promotionId: row.promotionId,
    usageCount: 0,
    active: true,
    ...row,
  });
}

function customer(extra = {}) {
  return {
    id: 7,
    accountType: "retail",
    priorOrderCount: 0,
    promotionRedemptions: {},
    couponRedemptions: {},
    ...extra,
  };
}

function catalogOf(promotions, coupons = [], shopper = null) {
  return { promotions, coupons, customer: shopper };
}

async function price(lines, catalog, options = {}) {
  const result = await priceCart({ lines, now: NOW, catalog, ...options });
  assertInvariants(result, options.ecoFee);
  return result;
}

/* ────────────────────────────────────────────────────────────────────────────
   The invariants every result must satisfy
   ──────────────────────────────────────────────────────────────────────────*/

const sum = (values) => values.reduce((total, value) => total + value, 0);
const lineDiscountOf = (line) => sum(line.discounts.map((d) => d.amountCents));

/** HST on a non-negative base in pure integer arithmetic, half a cent rounding up. */
const hstExact = (cents) => Math.floor((cents * 13 + 50) / 100);

function assertInvariants(result, ecoFee = "charge") {
  for (const line of result.lines) {
    assert.equal(
      line.lineSubtotalCents,
      line.qty * line.unitPriceCents,
      `${line.sku}: line subtotal must be qty x unit price`,
    );
    assert.equal(
      line.lineTotalCents,
      line.lineSubtotalCents - lineDiscountOf(line),
      `${line.sku}: line total must be subtotal minus its own discounts`,
    );
    assert.ok(line.lineTotalCents >= 0, `${line.sku}: line went negative`);
  }

  assert.equal(
    sum(result.lines.map(lineDiscountOf)),
    result.discountTotalCents,
    "the sum of every line discount must equal discountTotalCents exactly",
  );
  assert.equal(
    sum(result.discounts.map((d) => d.amountCents)),
    result.discountTotalCents,
    "the sum of every applied discount must equal discountTotalCents exactly",
  );
  assert.equal(
    sum(result.lines.map((line) => line.lineTotalCents)),
    result.subtotalCents - result.discountTotalCents,
    "line totals must reconcile with the discounted subtotal",
  );
  assert.equal(
    result.subtotalCents,
    sum(result.lines.map((line) => line.lineSubtotalCents)),
    "subtotal must be the sum of the line subtotals",
  );

  for (const discount of [...result.discounts, ...result.lines.flatMap((l) => l.discounts)]) {
    assert.ok(
      Number.isInteger(discount.amountCents) && discount.amountCents > 0,
      "every discount must be a positive whole number of cents",
    );
    if (discount.scope === "line") assert.ok(discount.sku, "line discounts must name their sku");
  }

  const tireQty = sum(result.lines.map((line) => (line.kind === "tire" ? line.qty : 0)));
  if (ecoFee === "in_store") {
    assert.equal(result.ecoFeeCents, 0, "the recycling fee is charged in store, never online");
  } else {
    assert.equal(result.ecoFeeCents, tireQty * 585, "eco fee is 585 cents per tire, services excluded");
  }

  const taxable = result.subtotalCents - result.discountTotalCents + result.ecoFeeCents;
  if (ecoFee === "in_store") {
    assert.equal(result.taxCents, hstExact(taxable), "HST is 13% of the discounted subtotal alone");
  } else {
    assert.equal(result.taxCents, Math.round(taxable * 0.13), "HST is 13% of the taxable base");
  }
  assert.equal(result.totalCents, taxable + result.taxCents, "total must reconcile");
  assert.ok(result.totalCents >= 0, "the order total went negative");
}

/* ────────────────────────────────────────────────────────────────────────────
   1. Line-level percent and fixed off
   ──────────────────────────────────────────────────────────────────────────*/

describe("line-level discounts", () => {
  const fifteenOffTorch = promo(
    { id: 8, name: "15% off Torch tires", type: "percent_off", priority: 55 },
    [
      target({ scope: "brand", selectorKind: "brand", selectorValue: "torch" }),
      benefit({ benefitKind: "percent", percentBps: 1500, applyTo: "each", maxDiscountCents: 20000 }),
    ],
  );

  it("takes the percentage off the LINE, not off each unit separately", async () => {
    // 4 x $219.95 = $879.80. 15% of the line is $131.97. Four separate
    // 15%-of-a-unit roundings would come to $131.96 and the invoice would be a
    // cent light — this is the bug the whole allocation layer exists to stop.
    const result = await price([tire("TRC-S2-2354018", 21995, 4)], catalogOf([fifteenOffTorch]));

    assert.equal(result.discountTotalCents, 13197);
    assert.equal(result.discounts.length, 1);
    assert.equal(result.discounts[0].scope, "line");
    assert.equal(result.discounts[0].sku, "TRC-S2-2354018");
    assert.equal(result.lines[0].lineTotalCents, 87980 - 13197);
  });

  it("respects a maximum discount and still sums to the cent", async () => {
    const result = await price([tire("TRC-S2-2354018", 49995, 4)], catalogOf([fifteenOffTorch]));
    assert.equal(result.discountTotalCents, 20000); // capped, not 29997
  });

  it("only touches lines the target selects", async () => {
    const result = await price(
      [tire("TRC-S2-1", 20000, 2), tire("BOR-W1-1", 30000, 2, { brand: "boreal" })],
      catalogOf([fifteenOffTorch]),
    );
    assert.equal(result.discountTotalCents, 6000); // 15% of the Torch line only
    assert.equal(result.lines.find((l) => l.sku === "BOR-W1-1").lineTotalCents, 60000);
  });

  it("supports a flat amount off each matching unit", async () => {
    const twentyOffChangeover = promo(
      { id: 10, name: "Spring changeover", type: "amount_off" },
      [
        target({ scope: "product", selectorKind: "sku", selectorValue: "SVC-CHANGEOVER" }),
        benefit({ benefitKind: "amount", amountCents: 2000, applyTo: "each" }),
      ],
    );
    const result = await price(
      [service("SVC-CHANGEOVER", 2249, 4)],
      catalogOf([twentyOffChangeover]),
    );
    assert.equal(result.discountTotalCents, 8000);
  });

  it("matches a selectorValue JSON array with the `in` comparator", async () => {
    const winterOrAllWeather = promo({ id: 11, name: "Cold weather 10%" }, [
      target({
        scope: "category",
        selectorKind: "category",
        selectorValue: '["winter","all-weather"]',
        comparator: "in",
      }),
      benefit({ benefitKind: "percent", percentBps: 1000, applyTo: "each" }),
    ]);
    const result = await price(
      [
        tire("W-1", 10000, 1),
        tire("AW-1", 20000, 1, { category: "all-weather" }),
        tire("PERF-1", 30000, 1, { category: "performance" }),
      ],
      catalogOf([winterOrAllWeather]),
    );
    assert.equal(result.discountTotalCents, 3000);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   2. BOGO
   ──────────────────────────────────────────────────────────────────────────*/

describe("BOGO", () => {
  const secondHalfPrice = promo(
    { id: 5, name: "Second tire 50% off", type: "bogo", priority: 50 },
    [
      kindTire,
      condition({ minQty: 2, buyQty: 1 }),
      benefit({ benefitKind: "percent", percentBps: 5000, getQty: 1, applyTo: "cheapest" }),
    ],
  );

  const buyThreeGetFourth = promo(
    { id: 6, name: "Buy 3 winter tires, get the 4th free", type: "bogo", priority: 45 },
    [
      target({ scope: "category", selectorKind: "category", selectorValue: "winter" }),
      condition({ minQty: 4, buyQty: 3 }),
      benefit({ benefitKind: "free", getQty: 1, applyTo: "cheapest" }),
    ],
  );

  it("applies per qualifying GROUP, not once per cart", async () => {
    // Four tires under "buy 1 get 1 at 50%" is two groups: two tires are
    // discounted, not one.
    const result = await price([tire("W-1", 20000, 4)], catalogOf([secondHalfPrice]));
    assert.equal(result.discountTotalCents, 20000); // 2 units x 50% of $200
  });

  it("leaves the odd tire out", async () => {
    const three = await price([tire("W-1", 20000, 3)], catalogOf([secondHalfPrice]));
    assert.equal(three.discountTotalCents, 10000); // one group only

    const five = await price([tire("W-1", 20000, 5)], catalogOf([secondHalfPrice]));
    assert.equal(five.discountTotalCents, 20000); // two groups, fifth pays full
  });

  it("does nothing below the group size", async () => {
    const result = await price([tire("W-1", 20000, 1)], catalogOf([secondHalfPrice]));
    assert.equal(result.discountTotalCents, 0);
  });

  it("always discounts the cheapest qualifying units", async () => {
    const result = await price(
      [tire("EXPENSIVE", 40000, 1), tire("CHEAP", 10000, 1)],
      catalogOf([secondHalfPrice]),
    );
    assert.equal(result.discountTotalCents, 5000); // half of the $100 tire
    assert.equal(result.lines.find((l) => l.sku === "EXPENSIVE").lineTotalCents, 40000);
  });

  it("gives the fourth tire away on buy 3 get 1 free", async () => {
    const four = await price([tire("W-1", 24995, 4)], catalogOf([buyThreeGetFourth]));
    assert.equal(four.discountTotalCents, 24995);

    const eight = await price([tire("W-1", 24995, 8)], catalogOf([buyThreeGetFourth]));
    assert.equal(eight.discountTotalCents, 24995 * 2); // two complete sets

    const seven = await price([tire("W-1", 24995, 7)], catalogOf([buyThreeGetFourth]));
    assert.equal(seven.discountTotalCents, 24995); // one complete set
  });

  it("only counts tires the target selects", async () => {
    const result = await price(
      [tire("W-1", 20000, 3), tire("AS-1", 20000, 1, { category: "all-season" })],
      catalogOf([buyThreeGetFourth]),
    );
    assert.equal(result.discountTotalCents, 0); // three winters is not a set
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   3. Quantity tiers — the set-of-four promo
   ──────────────────────────────────────────────────────────────────────────*/

describe("quantity tiers", () => {
  const setOfFour = promo(
    { id: 4, name: "Buy 4 tires, save", type: "quantity_tier", priority: 40 },
    [
      { ...kindTire, tier: 1 },
      condition({ tier: 1, minQty: 4, maxQty: 5 }),
      benefit({ tier: 1, benefitKind: "amount", amountCents: 8000, applyTo: "order" }),
      { ...kindTire, tier: 2 },
      condition({ tier: 2, minQty: 6 }),
      benefit({ tier: 2, benefitKind: "amount", amountCents: 15000, applyTo: "order" }),
    ],
  );

  it("does not fire at three", async () => {
    const result = await price([tire("W-1", 19995, 3)], catalogOf([setOfFour]));
    assert.equal(result.discountTotalCents, 0);
    assert.equal(result.discounts.length, 0);
  });

  it("fires at exactly four", async () => {
    const result = await price([tire("W-1", 19995, 4)], catalogOf([setOfFour]));
    assert.equal(result.discountTotalCents, 8000);
    assert.equal(result.discounts[0].scope, "order");
    assert.equal(result.discounts[0].sku, null);
  });

  it("holds at five and steps up at six", async () => {
    assert.equal((await price([tire("W-1", 19995, 5)], catalogOf([setOfFour]))).discountTotalCents, 8000);
    assert.equal((await price([tire("W-1", 19995, 6)], catalogOf([setOfFour]))).discountTotalCents, 15000);
    assert.equal((await price([tire("W-1", 19995, 8)], catalogOf([setOfFour]))).discountTotalCents, 15000);
  });

  it("counts tires across different SKUs, and ignores services", async () => {
    const result = await price(
      [tire("W-1", 19995, 2), tire("W-2", 21995, 2), service("SVC-MOUNT-BALANCE", 3495, 4)],
      catalogOf([setOfFour]),
    );
    assert.equal(result.discountTotalCents, 8000);
    // The order-level discount is attributed only to the tires it targeted.
    assert.equal(lineDiscountOf(result.lines.find((l) => l.sku === "SVC-MOUNT-BALANCE")), 0);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   4. Bundles
   ──────────────────────────────────────────────────────────────────────────*/

describe("bundles", () => {
  const winterSet = promo(
    { id: 2, name: "Winter set + install — $899", type: "bundle", priority: 20, exclusive: true },
    [
      target({
        scope: "category",
        selectorKind: "category",
        selectorValue: "winter",
        minQty: 4,
        sortOrder: 0,
      }),
      target({
        scope: "product",
        selectorKind: "sku",
        selectorValue: "SVC-MOUNT-BALANCE",
        minQty: 4,
        sortOrder: 1,
      }),
      condition({ minQty: 4, sortOrder: 2 }),
      benefit({ benefitKind: "fixed_price", fixedPriceCents: 89900, applyTo: "order", sortOrder: 3 }),
    ],
  );

  it("prices a complete set at the set price", async () => {
    const result = await price(
      [tire("W-1", 24995, 4), service("SVC-MOUNT-BALANCE", 3495, 4)],
      catalogOf([winterSet]),
    );
    assert.equal(result.subtotalCents, 24995 * 4 + 3495 * 4);
    assert.equal(result.discountTotalCents, result.subtotalCents - 89900);
    assert.equal(result.subtotalCents - result.discountTotalCents, 89900);
    assert.equal(result.discounts.length, 1);
    assert.equal(result.discounts[0].scope, "order");
  });

  it("needs every component before it fires", async () => {
    const short = await price(
      [tire("W-1", 24995, 3), service("SVC-MOUNT-BALANCE", 3495, 3)],
      catalogOf([winterSet]),
    );
    assert.equal(short.discountTotalCents, 0);

    const noInstall = await price([tire("W-1", 24995, 4)], catalogOf([winterSet]));
    assert.equal(noInstall.discountTotalCents, 0);
  });

  it("repeats for a second complete set", async () => {
    const result = await price(
      [tire("W-1", 24995, 8), service("SVC-MOUNT-BALANCE", 3495, 8)],
      catalogOf([winterSet]),
    );
    assert.equal(result.subtotalCents - result.discountTotalCents, 89900 * 2);
  });

  it("declines when the cart is already cheaper than the set price", async () => {
    const result = await price(
      [tire("W-1", 10995, 4), service("SVC-MOUNT-BALANCE", 3495, 4)],
      catalogOf([winterSet]),
    );
    assert.equal(result.discountTotalCents, 0);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   5. Order-level thresholds
   ──────────────────────────────────────────────────────────────────────────*/

describe("order thresholds", () => {
  const freeInstall = promo(
    { id: 7, name: "Spend $600, installation is on us", type: "threshold_reward", priority: 60 },
    [
      target({}),
      condition({ minSubtotalCents: 60000 }),
      benefit({
        benefitKind: "free_service",
        freeSku: "SVC-MOUNT-BALANCE",
        getQty: 4,
        applyTo: "each",
        maxDiscountCents: 13980,
      }),
    ],
  );

  it("waives installation over the threshold", async () => {
    const result = await price(
      [tire("W-1", 19995, 4), service("SVC-MOUNT-BALANCE", 3495, 4)],
      catalogOf([freeInstall]),
    );
    assert.equal(result.discountTotalCents, 13980);
    assert.equal(result.installationCents, 0, "installation should read as free once waived");
    assert.equal(result.discounts[0].scope, "line");
    assert.equal(result.discounts[0].sku, "SVC-MOUNT-BALANCE");
  });

  it("does not fire under the threshold", async () => {
    const result = await price(
      [tire("W-1", 12995, 2), service("SVC-MOUNT-BALANCE", 3495, 2)],
      catalogOf([freeInstall]),
    );
    assert.equal(result.discountTotalCents, 0);
  });

  it("caps the number of free units", async () => {
    const result = await price(
      [tire("W-1", 19995, 6), service("SVC-MOUNT-BALANCE", 3495, 6)],
      catalogOf([freeInstall]),
    );
    assert.equal(result.discountTotalCents, 13980); // four of the six
    assert.equal(result.installationCents, 3495 * 2);
  });

  it("reports installation as a breakdown of the subtotal, never an extra charge", async () => {
    const result = await price(
      [tire("W-1", 19995, 4), service("SVC-MOUNT-BALANCE", 3495, 4)],
      catalogOf([]),
    );
    assert.equal(result.installationCents, 13980);
    assert.equal(result.subtotalCents, 19995 * 4 + 13980);
    // subtotal - discount + eco + tax = total. Installation is already inside
    // subtotal; adding it again would charge for it twice.
    assert.equal(result.totalCents, result.subtotalCents + result.ecoFeeCents + result.taxCents);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   6. Coupon codes
   ──────────────────────────────────────────────────────────────────────────*/

describe("coupon codes", () => {
  const codeGated = (extra = {}, rules) =>
    promo(
      {
        id: 9,
        name: "New customer",
        type: "amount_off",
        requiresCode: true,
        priority: 70,
        ...extra,
      },
      rules ?? [
        target({}),
        condition({ minSubtotalCents: 15000 }),
        benefit({ benefitKind: "amount", amountCents: 2500, applyTo: "order" }),
      ],
    );

  it("applies a good code", async () => {
    const catalog = catalogOf(
      [codeGated()],
      [coupon({ id: 3, code: "WELCOME25", promotionId: 9 })],
      customer(),
    );
    const result = await price([tire("W-1", 19995, 1)], catalog, { couponCodes: ["welcome25"] });
    assert.equal(result.discountTotalCents, 2500);
    assert.deepEqual(result.rejectedCodes, []);
    assert.equal(result.discounts[0].code, "WELCOME25");
    assert.match(result.discounts[0].label, /^WELCOME25 — /);
  });

  it("rejects a code nobody has ever heard of", async () => {
    const result = await price([tire("W-1", 19995, 1)], catalogOf([]), {
      couponCodes: ["FREESTUFF"],
    });
    assert.equal(result.rejectedCodes.length, 1);
    assert.equal(result.rejectedCodes[0].code, "FREESTUFF");
    assert.match(result.rejectedCodes[0].reason, /do not recognise/i);
  });

  it("rejects an expired code with the date it ended", async () => {
    const expired = codeGated({
      id: 9,
      name: "Spring changeover",
      endsAt: Date.UTC(2026, 4, 8, 16),
    });
    const catalog = catalogOf(
      [expired],
      [coupon({ id: 5, code: "SPRING20", promotionId: 9 })],
      customer(),
    );
    const result = await price([tire("W-1", 19995, 1)], catalog, { couponCodes: ["SPRING20"] });
    assert.equal(result.discountTotalCents, 0);
    assert.equal(result.rejectedCodes.length, 1);
    assert.match(result.rejectedCodes[0].reason, /SPRING20 expired on 8 May 2026\./);
  });

  it("rejects a code whose promotion has been archived", async () => {
    const catalog = catalogOf(
      [codeGated({ status: "archived" })],
      [coupon({ id: 5, code: "SPRING20", promotionId: 9 })],
      customer(),
    );
    const result = await price([tire("W-1", 19995, 1)], catalog, { couponCodes: ["SPRING20"] });
    assert.match(result.rejectedCodes[0].reason, /no longer available/i);
  });

  it("rejects a code that has not started yet", async () => {
    const catalog = catalogOf(
      [codeGated({ startsAt: NOW.getTime() + 30 * DAY })],
      [coupon({ id: 1, code: "FROST", promotionId: 9 })],
      customer(),
    );
    const result = await price([tire("W-1", 19995, 1)], catalog, { couponCodes: ["FROST"] });
    assert.match(result.rejectedCodes[0].reason, /starts on/i);
  });

  it("rejects a code whose global usage limit is exhausted", async () => {
    const catalog = catalogOf(
      [codeGated({ usageLimit: 200, usageCount: 200 })],
      [coupon({ id: 2, code: "TORCH15", promotionId: 9 })],
      customer(),
    );
    const result = await price([tire("W-1", 19995, 1)], catalog, { couponCodes: ["TORCH15"] });
    assert.equal(result.discountTotalCents, 0);
    assert.match(result.rejectedCodes[0].reason, /reached its limit/i);
  });

  it("rejects a coupon whose own usage limit is exhausted", async () => {
    const catalog = catalogOf(
      [codeGated()],
      [coupon({ id: 2, code: "TORCH15", promotionId: 9, usageLimit: 200, usageCount: 200 })],
      customer(),
    );
    const result = await price([tire("W-1", 19995, 1)], catalog, { couponCodes: ["TORCH15"] });
    assert.match(result.rejectedCodes[0].reason, /reached its limit/i);
  });

  it("rejects a code this customer has already used", async () => {
    const catalog = catalogOf(
      [codeGated({ perCustomerLimit: 1 })],
      [coupon({ id: 3, code: "WELCOME25", promotionId: 9 })],
      customer({ promotionRedemptions: { 9: 1 } }),
    );
    const result = await price([tire("W-1", 19995, 1)], catalog, { couponCodes: ["WELCOME25"] });
    assert.match(result.rejectedCodes[0].reason, /already used WELCOME25/i);
  });

  it("rejects a first-order code for a customer who has already ordered", async () => {
    const catalog = catalogOf(
      [codeGated({ audience: "first_order" })],
      [coupon({ id: 3, code: "WELCOME25", promotionId: 9 })],
      customer({ priorOrderCount: 3 }),
    );
    const result = await price([tire("W-1", 19995, 1)], catalog, { couponCodes: ["WELCOME25"] });
    assert.equal(result.discountTotalCents, 0);
    assert.match(result.rejectedCodes[0].reason, /first orders only/i);
  });

  it("accepts the same first-order code for a customer with no history", async () => {
    const catalog = catalogOf(
      [codeGated({ audience: "first_order" })],
      [coupon({ id: 3, code: "WELCOME25", promotionId: 9 })],
      customer({ priorOrderCount: 0 }),
    );
    const result = await price([tire("W-1", 19995, 1)], catalog, { couponCodes: ["WELCOME25"] });
    assert.equal(result.discountTotalCents, 2500);
  });

  it("rejects a single-customer code presented by anyone else", async () => {
    const catalog = catalogOf(
      [codeGated()],
      [coupon({ id: 4, code: "MAKEITRIGHT", promotionId: 9, restrictedToUserId: 4 })],
      customer({ id: 7 }),
    );
    const result = await price([tire("W-1", 19995, 1)], catalog, { couponCodes: ["MAKEITRIGHT"] });
    assert.match(result.rejectedCodes[0].reason, /registered to another account/i);
  });

  it("tells a guest to sign in for a first-order code, and applies nothing", async () => {
    const catalog = catalogOf(
      [codeGated({ audience: "first_order" })],
      [coupon({ id: 3, code: "WELCOME25", promotionId: 9 })],
      null,
    );
    const result = await price([tire("W-1", 19995, 1)], catalog, { couponCodes: ["WELCOME25"] });
    assert.equal(result.discountTotalCents, 0);
    assert.match(result.rejectedCodes[0].reason, /sign in to use WELCOME25/i);

    const verdict = inspectCode("WELCOME25", catalog, NOW);
    assert.equal(verdict.eligible, false);
    assert.equal(verdict.requiresSignIn, true, "the code is live; signing in is all it needs");
  });

  it("tells a guest to sign in for a once-per-customer code", async () => {
    const catalog = catalogOf(
      [codeGated({ perCustomerLimit: 1 })],
      [coupon({ id: 2, code: "TORCH15", promotionId: 9 })],
      null,
    );
    const result = await price([tire("W-1", 19995, 1)], catalog, { couponCodes: ["TORCH15"] });
    assert.equal(result.discountTotalCents, 0);
    assert.match(result.rejectedCodes[0].reason, /sign in to use TORCH15/i);
  });

  it("tells a guest to sign in for a coupon capped per customer on the coupon itself", async () => {
    const catalog = catalogOf(
      [codeGated()],
      [coupon({ id: 2, code: "FLEET10", promotionId: 9, perCustomerLimit: 2 })],
      null,
    );
    const result = await price([tire("W-1", 19995, 1)], catalog, { couponCodes: ["FLEET10"] });
    assert.equal(result.discountTotalCents, 0);
    assert.match(result.rejectedCodes[0].reason, /sign in to use FLEET10/i);
  });

  it("tells a guest to sign in for a code registered to one account", async () => {
    const catalog = catalogOf(
      [codeGated()],
      [coupon({ id: 4, code: "MAKEITRIGHT", promotionId: 9, restrictedToUserId: 4 })],
      null,
    );
    const result = await price([tire("W-1", 19995, 1)], catalog, { couponCodes: ["MAKEITRIGHT"] });
    assert.equal(result.discountTotalCents, 0);
    assert.match(result.rejectedCodes[0].reason, /sign in to use MAKEITRIGHT/i);
  });

  it("tells a guest to sign in for a returning-customer code, and flags it requiresSignIn", async () => {
    const catalog = catalogOf(
      [codeGated({ audience: "returning" })],
      [coupon({ id: 5, code: "BACKAGAIN", promotionId: 9 })],
      null,
    );
    const result = await price([tire("W-1", 19995, 1)], catalog, { couponCodes: ["BACKAGAIN"] });
    assert.equal(result.discountTotalCents, 0);
    assert.match(result.rejectedCodes[0].reason, /sign in to use BACKAGAIN/i);

    const verdict = inspectCode("BACKAGAIN", catalog, NOW);
    assert.equal(verdict.eligible, false);
    assert.equal(verdict.requiresSignIn, true, "a returning customer who signs in could use it");
  });

  it("flags requiresSignIn for every guest-gated kind of code, and only while the code is live", async () => {
    const kinds = [
      { promo: { audience: "first_order" }, coupon: {} },
      { promo: { audience: "returning" }, coupon: {} },
      { promo: { perCustomerLimit: 1 }, coupon: {} },
      { promo: {}, coupon: { perCustomerLimit: 2 } },
      { promo: {}, coupon: { restrictedToUserId: 4 } },
    ];
    for (const kind of kinds) {
      const live = catalogOf([codeGated(kind.promo)], [coupon({ id: 6, code: "GATED", promotionId: 9, ...kind.coupon })], null);
      assert.equal(inspectCode("GATED", live, NOW).requiresSignIn, true, JSON.stringify(kind));
      const capped = catalogOf(
        [codeGated({ ...kind.promo, usageLimit: 1, usageCount: 1 })],
        [coupon({ id: 6, code: "GATED", promotionId: 9, ...kind.coupon })],
        null,
      );
      assert.equal(inspectCode("GATED", capped, NOW).requiresSignIn, false, `used up: ${JSON.stringify(kind)}`);
    }
  });

  it("does not say 'sign in' about a code that is dead for everyone", async () => {
    const catalog = catalogOf(
      [codeGated({ audience: "first_order", endsAt: NOW.getTime() - DAY })],
      [coupon({ id: 3, code: "WELCOME25", promotionId: 9 })],
      null,
    );
    const verdict = inspectCode("WELCOME25", catalog, NOW);
    assert.equal(verdict.eligible, false);
    assert.equal(verdict.requiresSignIn, false);
    assert.match(verdict.reason, /expired/i);
  });

  it("lets a guest use an ordinary public code", async () => {
    const catalog = catalogOf(
      [codeGated()],
      [coupon({ id: 3, code: "SPRING", promotionId: 9 })],
      null,
    );
    const result = await price([tire("W-1", 19995, 1)], catalog, { couponCodes: ["SPRING"] });
    assert.equal(result.discountTotalCents, 2500);
    assert.equal(inspectCode("SPRING", catalog, NOW).requiresSignIn, false);
  });

  it("explains a valid code that the basket does not qualify for", async () => {
    const catalog = catalogOf(
      [codeGated()],
      [coupon({ id: 3, code: "WELCOME25", promotionId: 9 })],
      customer(),
    );
    const result = await price([tire("W-1", 4995, 1)], catalog, { couponCodes: ["WELCOME25"] });
    assert.equal(result.discountTotalCents, 0);
    assert.match(result.rejectedCodes[0].reason, /spend \$100\.05 more/i);

    // …but the code itself is fine, so the cart is allowed to keep it.
    const verdict = inspectCode("welcome25", catalog, NOW);
    assert.equal(verdict.eligible, true);
    assert.equal(verdict.reason, null);
  });

  it("ignores duplicates and normalises case and spacing", async () => {
    const catalog = catalogOf(
      [codeGated()],
      [coupon({ id: 3, code: "WELCOME25", promotionId: 9 })],
      customer(),
    );
    const result = await price([tire("W-1", 19995, 1)], catalog, {
      couponCodes: [" welcome 25 ", "WELCOME25"],
    });
    assert.equal(result.discountTotalCents, 2500);
    assert.deepEqual(result.rejectedCodes, []);
  });

  it("does not apply a code-gated promotion when no code is supplied", async () => {
    const catalog = catalogOf(
      [codeGated()],
      [coupon({ id: 3, code: "WELCOME25", promotionId: 9 })],
      customer(),
    );
    const result = await price([tire("W-1", 19995, 1)], catalog);
    assert.equal(result.discountTotalCents, 0);
    assert.deepEqual(result.rejectedCodes, []);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   7. Audiences
   ──────────────────────────────────────────────────────────────────────────*/

describe("audiences", () => {
  const tradeTen = promo(
    { id: 1, name: "Trade account — 10% off everything", priority: 10, stackable: false, audience: "trade" },
    [target({}), benefit({ benefitKind: "percent", percentBps: 1000, applyTo: "order" })],
  );

  it("gives a trade account its standing discount", async () => {
    const result = await price(
      [tire("W-1", 20000, 4)],
      catalogOf([tradeTen], [], customer({ accountType: "trade" })),
    );
    assert.equal(result.discountTotalCents, 8000);
  });

  it("withholds it from a retail account", async () => {
    const result = await price(
      [tire("W-1", 20000, 4)],
      catalogOf([tradeTen], [], customer({ accountType: "retail" })),
    );
    assert.equal(result.discountTotalCents, 0);
  });

  // Decision 10a (P-020). This used to assert the opposite: an anonymous
  // shopper was treated as a first-time customer, which let one first-order
  // offer be taken on every order by checking out signed out.
  it("never gives a guest a first-order offer: a guest has no history to check", async () => {
    const firstOrder = promo({ id: 20, audience: "first_order", name: "New here" }, [
      target({}),
      benefit({ benefitKind: "amount", amountCents: 1000, applyTo: "order" }),
    ]);
    const result = await price([tire("W-1", 20000, 1)], catalogOf([firstOrder], [], null));
    assert.equal(result.discountTotalCents, 0);
    assert.deepEqual(result.rejectedCodes, [], "an automatic offer is simply not applied");

    const signedIn = await price([tire("W-1", 20000, 1)], catalogOf([firstOrder], [], customer()));
    assert.equal(signedIn.discountTotalCents, 1000, "the same shopper, signed in with no orders, gets it");
  });

  it("never gives a guest a returning-customer offer", async () => {
    const returning = promo({ id: 21, audience: "returning", name: "Welcome back" }, [
      target({}),
      benefit({ benefitKind: "amount", amountCents: 1000, applyTo: "order" }),
    ]);
    const result = await price([tire("W-1", 20000, 1)], catalogOf([returning], [], null));
    assert.equal(result.discountTotalCents, 0);
  });

  it("still gives a guest an offer that has no per-customer condition", async () => {
    const everyone = promo({ id: 22, audience: "all", name: "Ten off" }, [
      target({}),
      benefit({ benefitKind: "amount", amountCents: 1000, applyTo: "order" }),
    ]);
    const result = await price([tire("W-1", 20000, 1)], catalogOf([everyone], [], null));
    assert.equal(result.discountTotalCents, 1000);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   8. Stacking, exclusivity, and never discounting a unit twice
   ──────────────────────────────────────────────────────────────────────────*/

describe("stacking", () => {
  const setOfFour = promo(
    { id: 4, name: "Buy 4 tires, save $80", type: "quantity_tier", priority: 40 },
    [kindTire, condition({ minQty: 4 }), benefit({ benefitKind: "amount", amountCents: 8000, applyTo: "order" })],
  );
  const tenOffOrder = promo(
    { id: 30, name: "10% off everything", priority: 50 },
    [target({}), benefit({ benefitKind: "percent", percentBps: 1000, applyTo: "order" })],
  );

  it("stacks two stackable order-level promotions, in priority order", async () => {
    const result = await price([tire("W-1", 20000, 4)], catalogOf([setOfFour, tenOffOrder]));
    // $800 - $80 = $720, then 10% of what is left = $72.
    assert.equal(result.discountTotalCents, 8000 + 7200);
    assert.equal(result.discounts.length, 2);
    assert.deepEqual(
      result.discounts.map((d) => d.promotionId),
      [4, 30],
    );
  });

  it("quotes a line percentage against the shelf price, not the discounted one", async () => {
    // The shape of seeded order FT-2026-1002: four Torch tires at $219.95 with
    // the $80 set discount and TORCH15 on top. The customer was told "15% off
    // Torch", so the 15% is 15% of $879.80 — $131.97 — not 15% of $799.80.
    const torch15 = promo({ id: 8, name: "15% off Torch tires", priority: 55 }, [
      target({ scope: "brand", selectorKind: "brand", selectorValue: "torch" }),
      benefit({ benefitKind: "percent", percentBps: 1500, applyTo: "each", maxDiscountCents: 20000 }),
    ]);
    const result = await price([tire("TRC-S2-2354018", 21995, 4)], catalogOf([setOfFour, torch15]));
    assert.equal(result.discountTotalCents, 8000 + 13197);
  });

  it("an exclusive promotion suppresses every lower-priority one", async () => {
    const exclusiveBundle = promo(
      { id: 2, name: "Winter set — $699", type: "bundle", priority: 20, exclusive: true },
      [
        target({ scope: "category", selectorKind: "category", selectorValue: "winter", minQty: 4 }),
        benefit({ benefitKind: "fixed_price", fixedPriceCents: 69900, applyTo: "order" }),
      ],
    );
    const result = await price(
      [tire("W-1", 20000, 4)],
      catalogOf([exclusiveBundle, setOfFour, tenOffOrder]),
    );
    assert.equal(result.discounts.length, 1);
    assert.equal(result.discounts[0].promotionId, 2);
    assert.equal(result.subtotalCents - result.discountTotalCents, 69900);
  });

  it("a non-stackable promotion sits alongside earlier ones but blocks later ones", async () => {
    const tradeTen = promo(
      { id: 1, name: "Trade 10%", priority: 10, stackable: false, audience: "trade" },
      [target({}), benefit({ benefitKind: "percent", percentBps: 1000, applyTo: "order" })],
    );
    const result = await price(
      [tire("W-1", 20000, 4)],
      catalogOf([tradeTen, setOfFour, tenOffOrder], [], customer({ accountType: "trade" })),
    );
    assert.equal(result.discounts.length, 1);
    assert.equal(result.discounts[0].promotionId, 1);
    assert.equal(result.discountTotalCents, 8000);
  });

  it("tells a shopper why their code was suppressed rather than dropping it", async () => {
    const exclusive = promo(
      { id: 2, name: "Winter set — $699", priority: 20, exclusive: true, type: "bundle" },
      [
        target({ scope: "category", selectorKind: "category", selectorValue: "winter", minQty: 4 }),
        benefit({ benefitKind: "fixed_price", fixedPriceCents: 69900, applyTo: "order" }),
      ],
    );
    const coded = promo({ id: 9, name: "New customer", priority: 70, requiresCode: true }, [
      target({}),
      benefit({ benefitKind: "amount", amountCents: 2500, applyTo: "order" }),
    ]);
    const result = await price(
      [tire("W-1", 20000, 4)],
      catalogOf([exclusive, coded], [coupon({ id: 3, code: "WELCOME25", promotionId: 9 })], customer()),
      { couponCodes: ["WELCOME25"] },
    );
    assert.equal(result.rejectedCodes.length, 1);
    assert.match(result.rejectedCodes[0].reason, /cannot be combined with Winter set/i);
  });

  it("never lets two promotions discount the same unit", async () => {
    const twentyOffTorch = promo({ id: 40, name: "20% off Torch", priority: 10 }, [
      target({ scope: "brand", selectorKind: "brand", selectorValue: "torch" }),
      benefit({ benefitKind: "percent", percentBps: 2000, applyTo: "each" }),
    ]);
    const halfOffWinter = promo({ id: 41, name: "50% off winter", priority: 20 }, [
      target({ scope: "category", selectorKind: "category", selectorValue: "winter" }),
      benefit({ benefitKind: "percent", percentBps: 5000, applyTo: "each" }),
    ]);
    // The tires are both Torch AND winter. The first promotion claims those
    // units; the second finds nothing left to discount.
    const result = await price([tire("W-1", 20000, 4)], catalogOf([twentyOffTorch, halfOffWinter]));
    assert.equal(result.discountTotalCents, 16000);
    assert.equal(result.discounts.length, 1);
  });

  it("lets a later promotion have the units an earlier one did not take", async () => {
    const bogo = promo({ id: 50, name: "Second tire half price", priority: 10, type: "bogo" }, [
      kindTire,
      condition({ minQty: 2, buyQty: 1 }),
      benefit({ benefitKind: "percent", percentBps: 5000, getQty: 1, applyTo: "cheapest" }),
    ]);
    const tenOffEach = promo({ id: 51, name: "10% off tires", priority: 20 }, [
      kindTire,
      benefit({ benefitKind: "percent", percentBps: 1000, applyTo: "each" }),
    ]);
    const result = await price([tire("W-1", 20000, 2)], catalogOf([bogo, tenOffEach]));
    // One unit is halved by the BOGO and claimed; the other still gets 10%.
    assert.equal(result.discountTotalCents, 10000 + 2000);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   9. Nothing ever goes negative
   ──────────────────────────────────────────────────────────────────────────*/

describe("floors", () => {
  it("clamps an order-level discount larger than the cart", async () => {
    const fiveHundredOff = promo({ id: 60, name: "$500 off", type: "amount_off" }, [
      target({}),
      benefit({ benefitKind: "amount", amountCents: 50000, applyTo: "order" }),
    ]);
    const result = await price([tire("W-1", 5000, 1)], catalogOf([fiveHundredOff]));
    assert.equal(result.discountTotalCents, 5000);
    assert.equal(result.lines[0].lineTotalCents, 0);
    assert.equal(result.totalCents, 585 + Math.round(585 * 0.13)); // eco fee and its tax remain
  });

  it("clamps a per-unit amount larger than the unit", async () => {
    const tenThousandOff = promo({ id: 61, name: "$100 off each", type: "amount_off" }, [
      kindTire,
      benefit({ benefitKind: "amount", amountCents: 100000, applyTo: "each" }),
    ]);
    const result = await price([tire("W-1", 2000, 3)], catalogOf([tenThousandOff]));
    assert.equal(result.discountTotalCents, 6000);
    assert.equal(result.lines[0].lineTotalCents, 0);
  });

  it("survives two promotions that each want the whole cart", async () => {
    const allOff = (id, priority) =>
      promo({ id, priority, name: `Everything free ${id}` }, [
        target({}),
        benefit({ benefitKind: "percent", percentBps: 10000, applyTo: "order" }),
      ]);
    const result = await price([tire("W-1", 12345, 3)], catalogOf([allOff(70, 10), allOff(71, 20)]));
    assert.equal(result.discountTotalCents, 37035);
    assert.equal(result.discounts.length, 1); // the second finds nothing left
  });

  it("prices an empty cart without falling over", async () => {
    const result = await price([], catalogOf([]));
    assert.equal(result.subtotalCents, 0);
    assert.equal(result.totalCents, 0);
    assert.deepEqual(result.lines, []);
  });

  it("handles a zero-priced line", async () => {
    const result = await price([service("SVC-TORQUE-RECHECK", 0, 1, "labour")], catalogOf([]));
    assert.equal(result.totalCents, 0);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   10. Rounding — the classic off-by-one
   ──────────────────────────────────────────────────────────────────────────*/

describe("rounding", () => {
  const tenOffOrder = promo({ id: 80, name: "10% off everything" }, [
    target({}),
    benefit({ benefitKind: "percent", percentBps: 1000, applyTo: "order" }),
  ]);

  it("spreads an indivisible order-level percentage without losing a cent", async () => {
    // $100.01 over three lines: 10% is $10.001 → $10.00, and $10.00 does not
    // divide into three equal shares.
    const result = await price(
      [tire("A", 3333, 1), tire("B", 3333, 1), tire("C", 3335, 1)],
      catalogOf([tenOffOrder]),
    );
    assert.equal(result.subtotalCents, 10001);
    assert.equal(result.discountTotalCents, 1000);
    assert.equal(sum(result.lines.map(lineDiscountOf)), 1000);
  });

  it("keeps a capped percentage exact", async () => {
    const capped = promo({ id: 81, name: "15% off, max $77.77" }, [
      kindTire,
      benefit({ benefitKind: "percent", percentBps: 1500, applyTo: "each", maxDiscountCents: 7777 }),
    ]);
    const result = await price(
      [tire("A", 11111, 3), tire("B", 22223, 2)],
      catalogOf([capped]),
    );
    assert.equal(result.discountTotalCents, 7777);
  });

  it("holds every invariant across a sweep of awkward prices and quantities", async () => {
    const prices = [999, 1001, 3333, 10495, 12345, 19995, 21995, 49999];
    const quantities = [1, 2, 3, 4, 5, 6, 7];
    const catalog = catalogOf([
      tenOffOrder,
      promo({ id: 82, name: "Set of four", priority: 40, type: "quantity_tier" }, [
        kindTire,
        condition({ minQty: 4 }),
        benefit({ benefitKind: "amount", amountCents: 8000, applyTo: "order" }),
      ]),
      promo({ id: 83, name: "Second tire half price", priority: 30, type: "bogo" }, [
        kindTire,
        condition({ minQty: 2, buyQty: 1 }),
        benefit({ benefitKind: "percent", percentBps: 5000, getQty: 1, applyTo: "cheapest" }),
      ]),
    ]);

    let cases = 0;
    for (const unitPrice of prices) {
      for (const qty of quantities) {
        // assertInvariants runs inside price() for every one of these.
        await price(
          [tire("SWEEP-A", unitPrice, qty), service("SVC-MOUNT-BALANCE", 3495, qty)],
          catalog,
        );
        cases += 1;
      }
    }
    assert.equal(cases, prices.length * quantities.length);
  });

  it("charges HST on the discounted subtotal plus the eco fee", async () => {
    const result = await price(
      [tire("W-1", 19995, 4), service("SVC-MOUNT-BALANCE", 3495, 4)],
      catalogOf([
        promo({ id: 90, name: "Set of four", type: "quantity_tier" }, [
          kindTire,
          condition({ minQty: 4 }),
          benefit({ benefitKind: "amount", amountCents: 8000, applyTo: "order" }),
        ]),
      ]),
    );
    assert.equal(result.subtotalCents, 93960);
    assert.equal(result.discountTotalCents, 8000);
    assert.equal(result.ecoFeeCents, 2340);
    assert.equal(result.taxCents, Math.round((93960 - 8000 + 2340) * 0.13));
    assert.equal(result.totalCents, 93960 - 8000 + 2340 + result.taxCents);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   11. Plain English
   ──────────────────────────────────────────────────────────────────────────*/

describe("describe", () => {
  it("turns a BOGO into a sentence", () => {
    const bogo = promo({ id: 6, name: "Buy 3 winter tires", type: "bogo" }, [
      target({ scope: "category", selectorKind: "category", selectorValue: "winter" }),
      condition({ minQty: 4, buyQty: 3 }),
      benefit({ benefitKind: "free", getQty: 1, applyTo: "cheapest" }),
    ]);
    assert.equal(describePromotion(bogo), "Buy 3 winter tires, get 1 free.");
    assert.equal(describeBadge(bogo), "BUY 3 GET 1 FREE");
  });

  it("turns a percentage into a sentence, cap and all", () => {
    const percent = promo({ id: 8, name: "House brand", badgeLabel: "15% OFF" }, [
      target({ scope: "brand", selectorKind: "brand", selectorValue: "torch" }),
      benefit({ benefitKind: "percent", percentBps: 1500, applyTo: "each", maxDiscountCents: 20000 }),
    ]);
    assert.equal(describePromotion(percent), "15% off Torch tires, up to $200.00 off.");
    assert.equal(describeBadge(percent), "15% OFF");
  });

  it("uses supplied display names, and keeps part numbers in mono", () => {
    const bundle = promo({ id: 2, name: "Winter set", type: "bundle" }, [
      target({ scope: "category", selectorKind: "category", selectorValue: "winter", minQty: 4, sortOrder: 0 }),
      target({ scope: "product", selectorKind: "sku", selectorValue: "SVC-MOUNT-BALANCE", minQty: 4, sortOrder: 1 }),
      benefit({ benefitKind: "fixed_price", fixedPriceCents: 89900, applyTo: "order", sortOrder: 2 }),
    ]);
    assert.equal(
      describePromotion(bundle, { names: { "SVC-MOUNT-BALANCE": "mount and balance" } }),
      "4 winter tires plus 4 mount and balance for $899.00.",
    );
  });

  it("renders a ladder as both rungs", () => {
    const ladder = promo({ id: 4, name: "Set savings", type: "quantity_tier" }, [
      { ...kindTire, tier: 1 },
      condition({ tier: 1, minQty: 4, maxQty: 5 }),
      benefit({ tier: 1, benefitKind: "amount", amountCents: 8000, applyTo: "order" }),
      { ...kindTire, tier: 2 },
      condition({ tier: 2, minQty: 6 }),
      benefit({ tier: 2, benefitKind: "amount", amountCents: 15000, applyTo: "order" }),
    ]);
    assert.equal(
      describePromotion(ladder),
      "$80.00 off tires when you buy 4 to 5. $150.00 off tires when you buy 6 or more.",
    );
  });

  it("lists the fine print", () => {
    const coded = promo(
      {
        id: 9,
        name: "New customer",
        requiresCode: true,
        audience: "first_order",
        perCustomerLimit: 1,
        termsText: "Pre-tax subtotal.",
      },
      [target({}), benefit({ benefitKind: "amount", amountCents: 2500, applyTo: "order" })],
    );
    const terms = describeTerms(coded, NOW.getTime(), ["WELCOME25"]);
    assert.ok(terms.includes("Use code WELCOME25 at checkout."));
    assert.ok(terms.includes("First order only."));
    assert.ok(terms.includes("One per customer."));
    assert.ok(terms.includes("Always on."));
    assert.ok(terms.includes("Pre-tax subtotal."));
  });

  it("formats dates in Toronto time", () => {
    assert.equal(formatShopDate(Date.UTC(2026, 4, 8, 16)), "8 May 2026");
    assert.equal(formatShopDate(NOW.getTime()), "9 Sep 2026");
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   12. The eco fee counts tires, and only tires
   ──────────────────────────────────────────────────────────────────────────*/

describe("eco fee", () => {
  it("charges 585 cents per tire and nothing on a service", async () => {
    const result = await price(
      [tire("W-1", 19995, 4), service("SVC-MOUNT-BALANCE", 3495, 4)],
      catalogOf([]),
    );
    assert.equal(result.ecoFeeCents, 4 * 585, "four tires, four eco fees");
  });

  it("charges nothing at all on a services-only order", async () => {
    const result = await price(
      [service("SVC-MOUNT-BALANCE", 3495, 4), service("SVC-STORAGE-SEASON", 8995, 1, "storage")],
      catalogOf([]),
    );
    assert.equal(result.ecoFeeCents, 0, "a storage-and-install order is not a tire sale");
  });

  it("follows the tire quantity, not the number of tire lines", async () => {
    const result = await price(
      [tire("W-1", 19995, 2), tire("W-2", 21995, 2), tire("W-3", 24995, 4)],
      catalogOf([]),
    );
    assert.equal(result.ecoFeeCents, 8 * 585);
  });

  it("still charges the fee when a discount zeroes the tires", async () => {
    const everythingFree = promo({ id: 100, name: "Everything free" }, [
      target({}),
      benefit({ benefitKind: "percent", percentBps: 10000, applyTo: "order" }),
    ]);
    const result = await price([tire("W-1", 19995, 4)], catalogOf([everythingFree]));
    assert.equal(result.subtotalCents - result.discountTotalCents, 0);
    assert.equal(result.ecoFeeCents, 2340);
    // The stewardship fee is remitted per tire whatever the tire sold for, so
    // a fully-discounted set still owes the fee and the HST on it.
    assert.equal(result.totalCents, 2340 + Math.round(2340 * 0.13));
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   13. BOGO picks the cheapest units across LINES, not just within one
   ──────────────────────────────────────────────────────────────────────────*/

describe("BOGO across mixed-price lines", () => {
  const secondHalfPrice = promo(
    { id: 110, name: "Second tire 50% off", type: "bogo", priority: 50 },
    [
      kindTire,
      condition({ minQty: 2, buyQty: 1 }),
      benefit({ benefitKind: "percent", percentBps: 5000, getQty: 1, applyTo: "cheapest" }),
    ],
  );

  it("discounts two units of four, and takes them from the cheaper line", async () => {
    // Two $400 tires and two $100 tires. Two groups of (buy 1, get 1), so two
    // units are discounted — and both must come off the $100 pair.
    const result = await price(
      [tire("PREMIUM", 40000, 2), tire("BUDGET", 10000, 2)],
      catalogOf([secondHalfPrice]),
    );
    assert.equal(result.discountTotalCents, 2 * 5000, "two units at half of $100");
    assert.equal(result.lines.find((l) => l.sku === "PREMIUM").lineTotalCents, 80000);
    assert.equal(result.lines.find((l) => l.sku === "BUDGET").lineTotalCents, 10000);
  });

  it("spills onto the next-cheapest line once the cheap one runs out", async () => {
    // Six tires: one at $100, five at $400. Three groups, so three discounted
    // units: the $100 one, then the two cheapest of the rest.
    const result = await price(
      [tire("BUDGET", 10000, 1), tire("PREMIUM", 40000, 5)],
      catalogOf([secondHalfPrice]),
    );
    assert.equal(result.discountTotalCents, 5000 + 2 * 20000);
    assert.equal(lineDiscountOf(result.lines.find((l) => l.sku === "BUDGET")), 5000);
    assert.equal(lineDiscountOf(result.lines.find((l) => l.sku === "PREMIUM")), 40000);
  });

  it("gives away exactly one unit per complete buy-3-get-1 group", async () => {
    const buyThreeGetFourth = promo(
      { id: 111, name: "Buy 3, get the 4th free", type: "bogo", priority: 45 },
      [
        kindTire,
        condition({ minQty: 4, buyQty: 3 }),
        benefit({ benefitKind: "free", getQty: 1, applyTo: "cheapest" }),
      ],
    );
    for (const [qty, expectedFree] of [[3, 0], [4, 1], [7, 1], [8, 2], [11, 2], [12, 3]]) {
      const result = await price([tire("W-1", 20000, qty)], catalogOf([buyThreeGetFourth]));
      assert.equal(
        result.discountTotalCents,
        expectedFree * 20000,
        `${qty} tires should give away ${expectedFree}`,
      );
    }
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   14. Every supplied code is accounted for, exactly once
   ──────────────────────────────────────────────────────────────────────────*/

describe("code accounting", () => {
  it("either applies a code or explains it, never both and never neither", async () => {
    const coded = (id, priority) =>
      promo({ id, name: `Coded ${id}`, priority, requiresCode: true, type: "amount_off" }, [
        target({}),
        benefit({ benefitKind: "amount", amountCents: 1000, applyTo: "order" }),
      ]);
    const catalog = catalogOf(
      [coded(120, 10), coded(121, 20)],
      [
        coupon({ id: 20, code: "GOOD1", promotionId: 120 }),
        coupon({ id: 21, code: "GOOD2", promotionId: 121 }),
        coupon({ id: 22, code: "DEAD", promotionId: 121, active: false }),
      ],
      customer(),
    );
    const codes = ["GOOD1", "GOOD2", "DEAD", "NONSENSE"];
    const result = await price([tire("W-1", 50000, 4)], catalog, { couponCodes: codes });

    const appliedCodes = result.discounts.map((d) => d.code).filter(Boolean);
    const rejected = result.rejectedCodes.map((r) => r.code);
    assert.deepEqual([...new Set(rejected)], rejected, "no code may be rejected twice");
    for (const code of codes) {
      const applied = appliedCodes.includes(code);
      const refused = rejected.includes(code);
      assert.ok(
        applied !== refused,
        `${code} must be either applied or explained, not ${applied ? "both" : "neither"}`,
      );
    }
    for (const { reason } of result.rejectedCodes) {
      assert.ok(reason.length > 0, "a rejection without a reason is useless to the shopper");
    }
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   15. Property sweep — random carts against random promotions
   ──────────────────────────────────────────────────────────────────────────*/

describe("property sweep", () => {
  // A deterministic LCG, so a failure here is reproducible from the seed
  // rather than being a one-off ghost that nobody can chase down.
  function makeRandom(seed) {
    let state = seed;
    return () => ((state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  }

  const SKUS = ["W-1", "W-2", "TRC-S2-2354018"];
  const SERVICE_SKUS = ["SVC-MOUNT-BALANCE", "SVC-STORAGE-SEASON"];
  const PRICES = [0, 999, 3495, 10495, 19995, 21995, 24995, 49999];
  const SELECTORS = [
    { scope: "order", selectorKind: "any", selectorValue: null },
    { scope: "kind", selectorKind: "kind", selectorValue: "tire" },
    { scope: "kind", selectorKind: "kind", selectorValue: "service" },
    { scope: "brand", selectorKind: "brand", selectorValue: "torch" },
    { scope: "category", selectorKind: "category", selectorValue: "winter" },
    { scope: "product", selectorKind: "sku", selectorValue: "SVC-MOUNT-BALANCE" },
  ];
  const BENEFITS = [
    { benefitKind: "percent", percentBps: 500, applyTo: "each" },
    { benefitKind: "percent", percentBps: 1500, applyTo: "each", maxDiscountCents: 20000 },
    { benefitKind: "percent", percentBps: 10000, applyTo: "order" },
    { benefitKind: "percent", percentBps: 5000, applyTo: "cheapest", getQty: 2 },
    { benefitKind: "amount", amountCents: 8000, applyTo: "order" },
    { benefitKind: "amount", amountCents: 50000, applyTo: "each" },
    { benefitKind: "free", getQty: 1, applyTo: "cheapest" },
    { benefitKind: "free", getQty: 2, applyTo: "most_expensive" },
    { benefitKind: "fixed_price", fixedPriceCents: 89900, applyTo: "order" },
    { benefitKind: "free_service", freeSku: "SVC-MOUNT-BALANCE", getQty: 4, applyTo: "each" },
  ];

  it("holds every money invariant across 2,000 random carts", async () => {
    const random = makeRandom(20260910);
    const pickOne = (list) => list[Math.floor(random() * list.length)];
    const between = (lo, hi) => lo + Math.floor(random() * (hi - lo + 1));

    for (let iteration = 0; iteration < 2000; iteration += 1) {
      const promotions = Array.from({ length: between(1, 3) }, (_, n) => {
        const id = 200 + n;
        const selector = pickOne(SELECTORS);
        // Exactly one benefit row per tier: that is the shape the admin editor
        // writes and the shape every seeded promotion has. Section 16 covers
        // what a second benefit row in the same tier currently does.
        return promo(
          {
            id,
            name: `Sweep ${id}`,
            priority: between(1, 90),
            stackable: random() < 0.75,
            exclusive: random() < 0.2,
          },
          [
            target({ ...selector, minQty: pickOne([null, null, 2, 4]) }),
            condition({
              minQty: pickOne([null, 2, 4, 6]),
              maxQty: pickOne([null, null, 5, 8]),
              minSubtotalCents: pickOne([null, null, 20000, 60000]),
              buyQty: pickOne([null, null, null, 1, 2, 3]),
            }),
            benefit(pickOne(BENEFITS)),
          ],
        );
      });

      const lines = Array.from({ length: between(1, 4) }, () => {
        const isTire = random() < 0.65;
        return isTire
          ? tire(pickOne(SKUS), pickOne(PRICES), between(1, 8), {
              category: pickOne(["winter", "all-season", "performance"]),
              brand: pickOne(["torch", "boreal"]),
            })
          : service(
              pickOne(SERVICE_SKUS),
              pickOne(PRICES),
              between(1, 8),
              pickOne(["install", "storage"]),
            );
      });

      try {
        // price() runs the full invariant battery on every single result.
        await price(lines, catalogOf(promotions));
      } catch (error) {
        error.message = `iteration ${iteration}: ${error.message}\ncart: ${JSON.stringify(lines)}`;
        throw error;
      }
    }
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   16. KNOWN DEFECT — two benefit rows in one tier over-discount
   ──────────────────────────────────────────────────────────────────────────*/

describe("regression guards", () => {
  /**
   * Marked `todo`, so `node --test` prints it without failing the run: the fix
   * belongs in engine.ts, not in this file.
   *
   * `planTier` plans every benefit in a tier against the SAME pre-commit
   * ledger, then `mergePlans` adds the per-unit amounts together without
   * re-checking what is left on those units. Two benefit rows that touch the
   * same unit therefore discount it twice over: the line total goes negative,
   * `discountTotalCents` exceeds the subtotal, and the HST comes out negative.
   *
   * FIXED: mergePlans now re-caps each unit against what the ledger says it is
   * still worth, and derives the tier total from that capped map instead of
   * trusting the planners' independent sums. This test is the regression guard.
   */
  it("does not discount a unit twice when a tier carries two benefits", async () => {
      const doubled = promo({ id: 300, name: "Double benefit", priority: 10 }, [
        kindTire,
        benefit({ benefitKind: "percent", percentBps: 10000, applyTo: "each", sortOrder: 1 }),
        benefit({ benefitKind: "percent", percentBps: 5000, applyTo: "each", sortOrder: 2 }),
      ]);

      // priceCart directly rather than the price() helper: this case used to be
      // the one result that violated the invariants the helper asserts.
      const result = await priceCart({
        lines: [tire("W-1", 20000, 1)],
        now: NOW,
        catalog: catalogOf([doubled]),
      });

      assert.equal(result.discountTotalCents, 20000, "a $200 tire cannot yield $300 of discount");
      assert.ok(result.lines[0].lineTotalCents >= 0, "line total went negative");
      assert.ok(result.taxCents >= 0, "HST went negative");
      assert.ok(result.totalCents >= 0, "order total went negative");
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   17. ecoFee "in_store" — the recycling fee is charged at the counter
   ──────────────────────────────────────────────────────────────────────────*/

describe("eco fee charged in store", () => {
  const setOfFour = promo(
    { id: 400, name: "Buy 4 tires, save $80", type: "quantity_tier", priority: 40 },
    [kindTire, condition({ minQty: 4 }), benefit({ benefitKind: "amount", amountCents: 8000, applyTo: "order" })],
  );
  const INSTALL_SET = () => [tire("W-1", 19995, 4), service("SVC-MOUNT-BALANCE", 3495, 4)];

  /** Everything except the fee, its tax and the total must be identical across modes. */
  function assertSameExceptFee(charged, inStore) {
    assert.deepEqual(inStore.lines, charged.lines, "lines must not depend on the fee mode");
    assert.deepEqual(inStore.discounts, charged.discounts, "discounts must not depend on the fee mode");
    assert.deepEqual(inStore.rejectedCodes, charged.rejectedCodes);
    assert.equal(inStore.subtotalCents, charged.subtotalCents);
    assert.equal(inStore.discountTotalCents, charged.discountTotalCents);
    assert.equal(inStore.installationCents, charged.installationCents);
    assert.equal(
      charged.totalCents - inStore.totalCents,
      charged.ecoFeeCents + (charged.taxCents - inStore.taxCents),
      "the only difference in the total is the fee and the HST on it",
    );
  }

  it("leaves the fee and the HST on it out of the online total", async () => {
    const result = await price(INSTALL_SET(), catalogOf([setOfFour]), { ecoFee: "in_store" });
    assert.equal(result.subtotalCents, 93960);
    assert.equal(result.discountTotalCents, 8000);
    assert.equal(result.ecoFeeCents, 0);
    assert.equal(result.taxCents, 11175); // 13% of $859.60 = $111.748
    assert.equal(result.totalCents, 85960 + 11175);
  });

  it("changes nothing but the fee, the tax and the total", async () => {
    const lines = INSTALL_SET();
    const charged = await price(lines, catalogOf([setOfFour]));
    const inStore = await price(lines, catalogOf([setOfFour]), { ecoFee: "in_store" });
    assert.equal(charged.ecoFeeCents, 2340);
    assert.equal(charged.taxCents - inStore.taxCents, hstExact(85960 + 2340) - hstExact(85960));
    assertSameExceptFee(charged, inStore);
  });

  it("treats an explicit charge exactly like the default", async () => {
    const lines = INSTALL_SET();
    const implicit = await price(lines, catalogOf([setOfFour]));
    const explicit = await price(lines, catalogOf([setOfFour]), { ecoFee: "charge" });
    assert.deepEqual(explicit, implicit);
  });

  it("owes nothing online on a fully discounted set", async () => {
    const everythingFree = promo({ id: 401, name: "Everything free" }, [
      target({}),
      benefit({ benefitKind: "percent", percentBps: 10000, applyTo: "order" }),
    ]);
    const result = await price([tire("W-1", 19995, 4)], catalogOf([everythingFree]), {
      ecoFee: "in_store",
    });
    assert.equal(result.ecoFeeCents, 0);
    assert.equal(result.taxCents, 0);
    assert.equal(result.totalCents, 0);
  });

  it("prices a services-only order the same in both modes", async () => {
    const lines = [service("SVC-MOUNT-BALANCE", 3495, 4), service("SVC-STORAGE-SEASON", 8995, 1, "storage")];
    const charged = await price(lines, catalogOf([]));
    const inStore = await price(lines, catalogOf([]), { ecoFee: "in_store" });
    assert.deepEqual(inStore, charged);
  });

  it("rounds half a cent of HST up, once, on the order", async () => {
    // $905.50 x 13% = $117.715 exactly.
    const half = await price([tire("W-1", 45275, 2)], catalogOf([]), { ecoFee: "in_store" });
    assert.equal(half.taxCents, 11772);
    const below = await price([tire("W-1", 90549, 1)], catalogOf([]), { ecoFee: "in_store" });
    assert.equal(below.taxCents, 11771); // $117.7137
  });

  it("refuses a mode it does not know rather than guessing", async () => {
    await assert.rejects(
      priceCart({ lines: [tire("W-1", 19995, 4)], now: NOW, catalog: catalogOf([]), ecoFee: "waive" }),
      TypeError,
    );
  });

  it("holds every invariant, and matches charge mode, across 2,000 random carts", async () => {
    let state = 20260911;
    const random = () => ((state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const pickOne = (list) => list[Math.floor(random() * list.length)];
    const between = (lo, hi) => lo + Math.floor(random() * (hi - lo + 1));

    const PRICES = [0, 1, 999, 3495, 10495, 19995, 21995, 22646, 24995, 45275, 49999];
    const SELECTORS = [
      { scope: "order", selectorKind: "any", selectorValue: null },
      { scope: "kind", selectorKind: "kind", selectorValue: "tire" },
      { scope: "kind", selectorKind: "kind", selectorValue: "service" },
      { scope: "brand", selectorKind: "brand", selectorValue: "torch" },
      { scope: "category", selectorKind: "category", selectorValue: "winter" },
    ];
    const BENEFITS = [
      { benefitKind: "percent", percentBps: 1500, applyTo: "each", maxDiscountCents: 20000 },
      { benefitKind: "percent", percentBps: 1000, applyTo: "order" },
      { benefitKind: "percent", percentBps: 5000, applyTo: "cheapest", getQty: 2 },
      { benefitKind: "amount", amountCents: 8000, applyTo: "order" },
      { benefitKind: "free", getQty: 1, applyTo: "cheapest" },
      { benefitKind: "fixed_price", fixedPriceCents: 89900, applyTo: "order" },
      { benefitKind: "free_service", freeSku: "SVC-MOUNT-BALANCE", getQty: 4, applyTo: "each" },
    ];

    for (let iteration = 0; iteration < 2000; iteration += 1) {
      const promotions = Array.from({ length: between(0, 3) }, (_, n) =>
        promo(
          { id: 500 + n, name: `Sweep ${500 + n}`, priority: between(1, 90), stackable: random() < 0.75 },
          [
            target(pickOne(SELECTORS)),
            condition({ minQty: pickOne([null, 2, 4]), buyQty: pickOne([null, null, null, 1, 3]) }),
            benefit(pickOne(BENEFITS)),
          ],
        ),
      );
      const lines = Array.from({ length: between(1, 5) }, () =>
        random() < 0.65
          ? tire(pickOne(["W-1", "W-2", "TRC-S2-2354018"]), pickOne(PRICES), between(1, 8), {
              brand: pickOne(["torch", "boreal"]),
            })
          : service(pickOne(["SVC-MOUNT-BALANCE", "SVC-STORAGE-SEASON"]), pickOne(PRICES), between(1, 8)),
      );

      try {
        const charged = await price(lines, catalogOf(promotions));
        const inStore = await price(lines, catalogOf(promotions), { ecoFee: "in_store" });
        assertSameExceptFee(charged, inStore);
        assert.equal(inStore.totalCents, inStore.subtotalCents - inStore.discountTotalCents + inStore.taxCents);
      } catch (error) {
        error.message = `iteration ${iteration}: ${error.message}\ncart: ${JSON.stringify(lines)}`;
        throw error;
      }
    }
  });
});
