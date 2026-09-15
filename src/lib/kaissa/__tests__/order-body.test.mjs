/**
 * POST /orders body tests.
 *
 *   node --test src/lib/kaissa/__tests__/order-body.test.mjs
 *
 * Priced carts come from the real promotions engine with ecoFee "in_store",
 * so these tests prove the engine and the order body agree to the cent. The
 * `kaissa()` helper below re-does Kaissa's own arithmetic from section 7 on
 * the body we would send, which is how "no total_mismatch" is checked without
 * a network.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import "../../promotions/__tests__/ts-loader.mjs";

const { buildOrderBody, externalOrderIdFor } = await import("../order-body.ts");
const { priceCartWith } = await import("../../promotions/engine.ts");
const { buildPromotionDefinition } = await import("../../promotions/rules.ts");

/* ────────────────────────────────────────────────────────────────────────────
   Fixtures
   ──────────────────────────────────────────────────────────────────────────*/

const NOW = new Date("2026-09-10T14:05:00Z");
let nextRuleId = 1;
let nextProductId = 1;

function promo(header, rules) {
  const id = header.id;
  return buildPromotionDefinition(
    {
      slug: `promo-${id}`,
      name: `Promotion ${id}`,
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
    rules.map((rule) => ({ id: (nextRuleId += 1), promotionId: id, tier: 0, sortOrder: 0, ...rule })),
  );
}

const target = (extra = {}) => ({ ruleType: "target", scope: "order", selectorKind: "any", ...extra });
const condition = (extra) => ({ ruleType: "condition", ...extra });
const benefit = (extra) => ({ ruleType: "benefit", benefitKind: "percent", ...extra });
const kindTire = target({ scope: "kind", selectorKind: "kind", selectorValue: "tire" });

const tire = (sku, unitPriceCents, qty, extra = {}) => ({
  productId: (nextProductId += 1),
  sku,
  qty,
  unitPriceCents,
  category: "winter",
  brand: "torch",
  kind: "tire",
  ...extra,
});

const service = (sku, unitPriceCents, qty, category = "install") => ({
  productId: (nextProductId += 1),
  sku,
  qty,
  unitPriceCents,
  category,
  brand: "",
  kind: "service",
});

function priceInStore(lines, promotions = []) {
  return priceCartWith(
    { lines, now: NOW, ecoFee: "in_store" },
    { promotions, coupons: [], customer: null },
  );
}

function build(priced, overrides = {}) {
  return buildOrderBody({
    externalOrderId: "web-FH-7K2Q9M",
    placedAt: NOW,
    customer: { name: "Sarah Brown", email: "sarah@example.ca" },
    priced,
    shippingCents: 0,
    taxRateBps: 1300,
    taxShipping: false,
    ...overrides,
  });
}

/** HST in integer arithmetic, half a cent up. */
const hstExact = (cents) => Math.floor((cents * 13 + 50) / 100);

/**
 * A consistent in-store PriceResult built by hand, for shapes a promotion
 * cannot easily produce (a line total of 3 cents over four units, 102 lines).
 */
function handPriced(specs) {
  const lines = specs.map(({ sku, qty, unitPriceCents, lineTotalCents, kind = "tire" }) => {
    const lineSubtotalCents = qty * unitPriceCents;
    const total = lineTotalCents ?? lineSubtotalCents;
    const discount = lineSubtotalCents - total;
    return {
      productId: (nextProductId += 1),
      sku,
      qty,
      unitPriceCents,
      category: "winter",
      brand: "torch",
      kind,
      lineSubtotalCents,
      discounts:
        discount > 0
          ? [{ promotionId: 1, code: null, label: "Hand discount", amountCents: discount, scope: "line", sku }]
          : [],
      lineTotalCents: total,
    };
  });
  const subtotalCents = lines.reduce((sum, line) => sum + line.lineSubtotalCents, 0);
  const discountTotalCents = lines.reduce((sum, line) => sum + line.lineSubtotalCents - line.lineTotalCents, 0);
  const taxCents = hstExact(subtotalCents - discountTotalCents);
  return {
    lines,
    subtotalCents,
    discounts: lines.flatMap((line) => line.discounts),
    discountTotalCents,
    ecoFeeCents: 0,
    installationCents: 0,
    taxCents,
    totalCents: subtotalCents - discountTotalCents + taxCents,
    rejectedCodes: [],
  };
}

/* ────────────────────────────────────────────────────────────────────────────
   Kaissa's side of the arithmetic, and the checks every body must pass
   ──────────────────────────────────────────────────────────────────────────*/

const round2 = (dollars) => Math.round(dollars * 100) / 100;
const TWO_DECIMALS = /^\d+(\.\d{1,2})?$/;

/** What Kaissa computes from our body (section 7), in dollars and in cents. */
function kaissa(body) {
  const lineTotals = body.lines.map((line) => round2(line.unit_price * line.quantity));
  const subtotal = lineTotals.reduce((sum, value) => sum + value, 0);
  const grandTotal = subtotal + body.shipping_total + body.tax_total;
  return {
    subtotalCents: body.lines.reduce((sum, line) => sum + Math.round(line.unit_price * line.quantity * 100), 0),
    grandTotal,
    totalMismatch: Math.abs(grandTotal - body.channel_total) > 0.005,
  };
}

function assertBody({ body, totals }, priced) {
  const amounts = [
    ...body.lines.map((line) => line.unit_price),
    body.shipping_total,
    body.tax_total,
    body.channel_total,
  ];
  for (const amount of amounts) {
    assert.equal(typeof amount, "number");
    assert.match(String(amount), TWO_DECIMALS, `${amount} must have at most two decimals`);
    assert.equal(round2(amount), amount);
  }

  const seen = kaissa(body);
  assert.equal(seen.subtotalCents, totals.subtotalCents, "Σ round(unit_price × qty, 2) must be the subtotal");
  assert.equal(totals.subtotalCents, priced.subtotalCents - priced.discountTotalCents);
  assert.equal(
    totals.channelTotalCents,
    totals.subtotalCents + totals.shippingCents + totals.taxCents,
    "channel_total must be subtotal + shipping + tax",
  );
  assert.equal(Math.round(body.channel_total * 100), totals.channelTotalCents);
  assert.equal(Math.round(body.tax_total * 100), totals.taxCents);
  assert.equal(Math.round(body.shipping_total * 100), totals.shippingCents);
  assert.equal(totals.taxCents, priced.taxCents, "the tax sent is the tax the customer saw");
  assert.equal(seen.totalMismatch, false, "Kaissa would record a total_mismatch");

  assert.ok(body.lines.length >= 1 && body.lines.length <= 100);
  const bySku = new Map();
  for (const line of body.lines) {
    assert.ok(Number.isInteger(line.quantity) && line.quantity > 0, "quantity must be a positive integer");
    assert.ok(line.unit_price >= 0);
    if (line.description !== undefined) assert.ok(line.description.length <= 300);
    bySku.set(line.sku, [...(bySku.get(line.sku) ?? []), line]);
  }
  for (const [sku, group] of bySku) {
    assert.ok(group.length <= 2, `${sku} is sent on ${group.length} lines`);
    if (group.length === 2) {
      const [low, high] = group.map((line) => Math.round(line.unit_price * 100));
      assert.equal(high - low, 1, `${sku}: split prices must be one cent apart`);
    }
    const expectedQty = priced.lines.filter((l) => l.sku === sku).reduce((sum, l) => sum + l.qty, 0);
    const expectedCents = priced.lines.filter((l) => l.sku === sku).reduce((sum, l) => sum + l.lineTotalCents, 0);
    assert.equal(group.reduce((sum, line) => sum + line.quantity, 0), expectedQty);
    assert.equal(
      group.reduce((sum, line) => sum + Math.round(line.unit_price * line.quantity * 100), 0),
      expectedCents,
      `${sku}: lines must add back to the priced line total`,
    );
  }
  assert.deepEqual(JSON.parse(JSON.stringify(body)), body, "the body must survive JSON unchanged");
}

/* ────────────────────────────────────────────────────────────────────────────
   Tests
   ──────────────────────────────────────────────────────────────────────────*/

describe("externalOrderIdFor", () => {
  it("prefixes the website reference", () => {
    assert.equal(externalOrderIdFor("FH-7K2Q9M"), "web-FH-7K2Q9M");
  });

  it("allows 24 characters and refuses 25, because Kaissa's order number keeps only 24", () => {
    assert.equal(externalOrderIdFor("A".repeat(20)).length, 24);
    assert.throws(() => externalOrderIdFor("A".repeat(21)), RangeError);
  });

  it("refuses an empty or spaced reference", () => {
    assert.throws(() => externalOrderIdFor(""), TypeError);
    assert.throws(() => externalOrderIdFor("FH 7K2Q9M"), TypeError);
  });
});

describe("buildOrderBody", () => {
  it("reproduces the section 7 worked example exactly", () => {
    const priced = priceInStore([tire("BRID-BLIZ-1956515-91H", 22646, 4)]);
    const built = build(priced);

    assert.deepEqual(built.totals, {
      subtotalCents: 90584,
      shippingCents: 0,
      taxCents: 11776,
      channelTotalCents: 102360,
    });
    assert.deepEqual(built.body, {
      external_order_id: "web-FH-7K2Q9M",
      placed_at: "2026-09-10T14:05:00.000Z",
      lines: [{ sku: "BRID-BLIZ-1956515-91H", quantity: 4, unit_price: 226.46 }],
      shipping_total: 0,
      tax_total: 117.76,
      channel_total: 1023.6,
      customer: { name: "Sarah Brown", email: "sarah@example.ca" },
    });
    assert.match(JSON.stringify(built.body), /"tax_total":117\.76,"channel_total":1023\.6[,}]/);
    assert.equal(priced.totalCents, 102360, "the amount authorised is the channel total");
    assertBody(built, priced);
  });

  it("splits a discounted line of 4 at 61181 cents into 152.95 × 3 and 152.96 × 1", () => {
    const priced = priceInStore(
      [tire("W-1", 19995, 4)],
      [
        promo({ id: 1, name: "Set price" }, [
          target(),
          benefit({ benefitKind: "amount", amountCents: 79980 - 61181, applyTo: "order" }),
        ]),
      ],
    );
    assert.equal(priced.lines[0].lineTotalCents, 61181);

    const built = build(priced);
    assert.deepEqual(
      built.body.lines.map(({ sku, quantity, unit_price }) => ({ sku, quantity, unit_price })),
      [
        { sku: "W-1", quantity: 3, unit_price: 152.95 },
        { sku: "W-1", quantity: 1, unit_price: 152.96 },
      ],
    );
    assert.equal(kaissa(built.body).subtotalCents, 61181);
    assert.equal(built.totals.taxCents, 7954); // $795.353
    assertBody(built, priced);
  });

  it("prices a BOGO-discounted line to the cent and names the promotion for staff", () => {
    const secondHalf = promo({ id: 2, name: "Second tire 50% off", type: "bogo" }, [
      kindTire,
      condition({ minQty: 2, buyQty: 1 }),
      benefit({ benefitKind: "percent", percentBps: 5000, getQty: 1, applyTo: "cheapest" }),
    ]);
    const priced = priceInStore([tire("BRID-BLIZ-1956515-91H", 22646, 4)], [secondHalf]);
    assert.equal(priced.lines[0].lineTotalCents, 67938);

    const built = build(priced);
    assert.deepEqual(
      built.body.lines.map((line) => [line.quantity, line.unit_price]),
      [
        [2, 169.84],
        [2, 169.85],
      ],
    );
    for (const line of built.body.lines) {
      assert.match(line.description, /Web discount \$226\.46 across 4 units: Second tire 50% off/);
      assert.match(line.description, /split over 2 lines/);
    }
    assert.equal(built.totals.taxCents, 8832);
    assert.equal(built.totals.channelTotalCents, 76770);
    assertBody(built, priced);
  });

  it("spreads an order-level discount over several lines without losing a cent", () => {
    const tenOff = promo({ id: 3, name: "10% off everything" }, [
      target(),
      benefit({ benefitKind: "percent", percentBps: 1000, applyTo: "order" }),
    ]);
    const priced = priceInStore(
      [tire("W-1", 22646, 4), tire("W-2", 10001, 3), service("SVC-MOUNT-BALANCE", 3495, 4)],
      [tenOff],
    );
    // $1,345.67 subtotal, 10% = $134.567 -> $134.57, allocated across all three lines.
    assert.equal(priced.discountTotalCents, 13457);
    assert.deepEqual(
      priced.lines.map((line) => line.lineTotalCents),
      [81524, 27003, 12583],
    );

    const built = build(priced);
    assert.deepEqual(
      built.body.lines.map(({ sku, quantity, unit_price }) => [sku, quantity, unit_price]),
      [
        ["W-1", 4, 203.81],
        ["W-2", 3, 90.01],
        ["SVC-MOUNT-BALANCE", 1, 31.45],
        ["SVC-MOUNT-BALANCE", 3, 31.46],
      ],
    );
    assert.equal(kaissa(built.body).subtotalCents, 121110);
    assert.equal(built.totals.taxCents, 15744);
    assert.equal(built.body.channel_total, 1368.54);
    for (const line of built.body.lines) {
      assert.match(line.description, /10% off everything/);
    }
    assertBody(built, priced);
  });

  it("sends a fully free unit at unit_price 0", () => {
    const freeInstall = promo({ id: 4, name: "Spend $600, installation is on us" }, [
      target(),
      condition({ minSubtotalCents: 60000 }),
      benefit({ benefitKind: "free_service", freeSku: "SVC-MOUNT-BALANCE", getQty: 4, applyTo: "each" }),
    ]);
    const priced = priceInStore([tire("W-1", 19995, 4), service("SVC-MOUNT-BALANCE", 3495, 4)], [freeInstall]);
    const built = build(priced);

    const install = built.body.lines.filter((line) => line.sku === "SVC-MOUNT-BALANCE");
    assert.deepEqual(
      install.map(({ quantity, unit_price }) => ({ quantity, unit_price })),
      [{ quantity: 4, unit_price: 0 }],
    );
    assert.match(install[0].description, /\$139\.80 across 4 units: Spend \$600, installation is on us/);
    const tires = built.body.lines.find((line) => line.sku === "W-1");
    assert.equal(tires.unit_price, 199.95);
    assert.equal(tires.description, undefined, "an undiscounted line needs no description");
    assertBody(built, priced);
  });

  it("splits a line worth less than one cent a unit into 0 and 0.01", () => {
    const priced = handPriced([{ sku: "W-1", qty: 4, unitPriceCents: 1000, lineTotalCents: 3 }]);
    const built = build(priced);
    assert.deepEqual(
      built.body.lines.map((line) => [line.quantity, line.unit_price]),
      [
        [1, 0],
        [3, 0.01],
      ],
    );
    assertBody(built, priced);
  });

  it("rounds a half cent of tax up, once, on the order total", () => {
    const half = priceInStore([tire("W-1", 45275, 2)]);
    const halfBuilt = build(half);
    assert.equal(halfBuilt.totals.taxCents, 11772); // $905.50 × 13% = $117.715
    assert.equal(halfBuilt.body.tax_total, 117.72);
    assert.equal(halfBuilt.body.channel_total, 1023.22);
    assertBody(halfBuilt, half);

    const below = priceInStore([tire("W-1", 90549, 1)]);
    const belowBuilt = build(below);
    assert.equal(belowBuilt.totals.taxCents, 11771); // $117.7137
    assert.equal(belowBuilt.body.channel_total, 1023.2);
    assertBody(belowBuilt, below);
  });

  it("makes channel_total subtotal + shipping + tax, and taxes shipping only when told to", () => {
    const priced = priceInStore([tire("BRID-BLIZ-1956515-91H", 22646, 4)]);

    const shipped = build(priced, { shippingCents: 1500 });
    assert.equal(shipped.body.shipping_total, 15);
    assert.equal(shipped.totals.taxCents, 11776);
    assert.equal(shipped.totals.channelTotalCents, 90584 + 1500 + 11776);
    assertBody(shipped, priced);

    // The customer was shown tax without shipping in it; sending more would
    // authorise one figure and record another.
    assert.throws(() => build(priced, { shippingCents: 1500, taxShipping: true }), /customer was shown/);
    assertBody(build(priced, { taxShipping: true }), priced);
  });

  it("puts the caller's description first and keeps every description within 300 characters", () => {
    const secondHalf = promo({ id: 5, name: "Second tire 50% off", type: "bogo" }, [
      kindTire,
      condition({ minQty: 2, buyQty: 1 }),
      benefit({ benefitKind: "percent", percentBps: 5000, getQty: 1, applyTo: "cheapest" }),
    ]);
    const priced = priceInStore([tire("W-1", 22646, 4), service("SVC-MOUNT-BALANCE", 3495, 4)], [secondHalf]);

    const built = build(priced, {
      lineDescriptions: {
        "SVC-MOUNT-BALANCE": "  Install appointment requested:\n Sat 12 Sep 2026, 10:00 AM ",
        "W-1": `Note ${"x".repeat(400)}`,
      },
    });
    const install = built.body.lines.find((line) => line.sku === "SVC-MOUNT-BALANCE");
    assert.equal(install.description, "Install appointment requested: Sat 12 Sep 2026, 10:00 AM");
    const long = built.body.lines.filter((line) => line.sku === "W-1");
    for (const line of long) {
      assert.equal(line.description.length, 300);
      assert.ok(line.description.startsWith("Note xxx"));
      assert.ok(line.description.endsWith("…"));
    }
    assertBody(built, priced);
  });

  it("never splits a surrogate pair when it truncates", () => {
    const priced = priceInStore([tire("W-1", 22646, 4)]);
    const built = build(priced, { lineDescriptions: { "W-1": "a" + "🛞".repeat(200) } });
    const text = built.body.lines[0].description;
    assert.ok(text.length <= 300);
    assert.equal(text, text.normalize(), "a lone surrogate would not normalise cleanly");
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(text), false, "found a lone high surrogate");
  });

  it("refuses a description for a sku that is not on the order", () => {
    const priced = priceInStore([tire("W-1", 22646, 4)]);
    assert.throws(
      () => build(priced, { lineDescriptions: { "SVC-MOUNT-BALANCE": "Sat 10:00" } }),
      /not on this order/,
    );
  });

  it("sends only a trimmed, truncated name and email", () => {
    const priced = priceInStore([tire("W-1", 22646, 4)]);
    const built = build(priced, {
      customer: { name: `  ${"N".repeat(250)} `, email: "  sarah@example.ca\n", phone: "905-555-0100" },
    });
    assert.deepEqual(Object.keys(built.body.customer).sort(), ["email", "name"]);
    assert.equal(built.body.customer.name.length, 200);
    assert.equal(built.body.customer.email, "sarah@example.ca");
  });

  it("sends one sku on at most two lines even when the cart holds it twice", () => {
    const priced = handPriced([
      { sku: "W-1", qty: 2, unitPriceCents: 20000, lineTotalCents: 39999 },
      { sku: "W-2", qty: 1, unitPriceCents: 15000 },
      { sku: "W-1", qty: 3, unitPriceCents: 20000, lineTotalCents: 59998 },
    ]);
    const built = build(priced);
    assert.equal(built.body.lines.filter((line) => line.sku === "W-1").length, 2);
    assert.deepEqual(built.body.lines.map((line) => line.sku), ["W-1", "W-1", "W-2"]);
    assertBody(built, priced);
  });

  it("drops a zero-quantity line, which carries no money and which Kaissa would refuse", () => {
    const priced = handPriced([
      { sku: "W-1", qty: 4, unitPriceCents: 22646 },
      { sku: "W-2", qty: 0, unitPriceCents: 15000 },
    ]);
    const built = build(priced);
    assert.deepEqual(built.body.lines.map((line) => line.sku), ["W-1"]);
    assertBody(built, priced);
  });

  it("allows 100 lines and refuses 101, counting the cent splits", () => {
    const hundred = handPriced(Array.from({ length: 100 }, (_, i) => ({ sku: `S-${i}`, qty: 1, unitPriceCents: 1000 })));
    assert.equal(build(hundred).body.lines.length, 100);

    const oneOhOne = handPriced(Array.from({ length: 101 }, (_, i) => ({ sku: `S-${i}`, qty: 1, unitPriceCents: 1000 })));
    assert.throws(() => build(oneOhOne), /at most 100 lines/);

    const splits = handPriced(
      Array.from({ length: 51 }, (_, i) => ({ sku: `S-${i}`, qty: 2, unitPriceCents: 1000, lineTotalCents: 1999 })),
    );
    assert.throws(() => build(splits), /this order needs 102/);
  });

  describe("validates before anything is sent", () => {
    const priced = () => priceInStore([tire("BRID-BLIZ-1956515-91H", 22646, 4)]);

    it("refuses a cart priced with the recycling fee in it", () => {
      const charged = priceCartWith(
        { lines: [tire("W-1", 22646, 4)], now: NOW },
        { promotions: [], coupons: [], customer: null },
      );
      assert.throws(() => build(charged), /charged in store/);
    });

    it("refuses negative, fractional and non-numeric shipping", () => {
      for (const shippingCents of [-1, 1.5, Number.NaN, "0", null]) {
        assert.throws(() => build(priced(), { shippingCents }), `shippingCents ${String(shippingCents)}`);
      }
    });

    it("refuses a tax rate that disagrees with the priced cart or is not whole basis points", () => {
      assert.throws(() => build(priced(), { taxRateBps: 1400 }), /customer was shown/);
      assert.throws(() => build(priced(), { taxRateBps: 1300.5 }), RangeError);
      assert.throws(() => build(priced(), { taxRateBps: -1 }), RangeError);
    });

    it("refuses a tampered or inconsistent priced cart", () => {
      const tamper = (mutate) => {
        const copy = structuredClone(priced());
        mutate(copy);
        return () => build(copy);
      };
      assert.throws(tamper((p) => (p.lines[0].lineTotalCents = 90583.5)));
      assert.throws(tamper((p) => (p.lines[0].lineTotalCents = -1)));
      assert.throws(tamper((p) => (p.lines[0].lineTotalCents = 90585)));
      assert.throws(tamper((p) => (p.lines[0].unitPriceCents = 22647)));
      assert.throws(tamper((p) => (p.lines[0].qty = 2.5)));
      assert.throws(tamper((p) => (p.lines[0].sku = " ")));
      assert.throws(tamper((p) => (p.taxCents = 11775)));
      assert.throws(tamper((p) => (p.totalCents = 102359)));
      assert.throws(tamper((p) => (p.discountTotalCents = 1)));
      assert.throws(tamper((p) => (p.lines = [])), /not the sum of its line subtotals/);
    });

    it("refuses an order with no line that has a quantity", () => {
      assert.throws(() => build(handPriced([])), /at least one line/);
      assert.throws(() => build(handPriced([{ sku: "W-1", qty: 0, unitPriceCents: 1000 }])), /at least one line/);
    });

    it("refuses a bad external order id or placed_at", () => {
      assert.throws(() => build(priced(), { externalOrderId: "web-" + "A".repeat(21) }), RangeError);
      assert.throws(() => build(priced(), { externalOrderId: "" }), TypeError);
      assert.throws(() => build(priced(), { placedAt: new Date("not a date") }), TypeError);
      assert.throws(() => build(priced(), { placedAt: "2026-09-10T14:05:00Z" }), TypeError);
    });
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Property sweep
   ──────────────────────────────────────────────────────────────────────────*/

describe("order body property sweep", () => {
  it("reconciles 2,000 random priced carts with Kaissa's arithmetic", () => {
    let state = 20260912;
    const random = () => ((state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const pickOne = (list) => list[Math.floor(random() * list.length)];
    const between = (lo, hi) => lo + Math.floor(random() * (hi - lo + 1));

    const PRICES = [0, 1, 7, 999, 3333, 3495, 10495, 19995, 21995, 22646, 24995, 45275, 49999];
    const SELECTORS = [
      { scope: "order", selectorKind: "any", selectorValue: null },
      { scope: "kind", selectorKind: "kind", selectorValue: "tire" },
      { scope: "kind", selectorKind: "kind", selectorValue: "service" },
      { scope: "brand", selectorKind: "brand", selectorValue: "torch" },
    ];
    const BENEFITS = [
      { benefitKind: "percent", percentBps: 1500, applyTo: "each", maxDiscountCents: 20000 },
      { benefitKind: "percent", percentBps: 1000, applyTo: "order" },
      { benefitKind: "percent", percentBps: 3333, applyTo: "order" },
      { benefitKind: "percent", percentBps: 5000, applyTo: "cheapest", getQty: 2 },
      { benefitKind: "amount", amountCents: 8000, applyTo: "order" },
      { benefitKind: "amount", amountCents: 1001, applyTo: "each" },
      { benefitKind: "free", getQty: 1, applyTo: "cheapest" },
      { benefitKind: "fixed_price", fixedPriceCents: 89900, applyTo: "order" },
      { benefitKind: "free_service", freeSku: "SVC-MOUNT-BALANCE", getQty: 4, applyTo: "each" },
    ];

    let splitLines = 0;
    let freeLines = 0;
    for (let iteration = 0; iteration < 2000; iteration += 1) {
      const promotions = Array.from({ length: between(0, 3) }, (_, n) =>
        promo(
          { id: 100 + n, name: `Sweep promotion ${100 + n}`, priority: between(1, 90), stackable: random() < 0.8 },
          [
            target(pickOne(SELECTORS)),
            condition({ minQty: pickOne([null, 2, 4]), buyQty: pickOne([null, null, null, 1, 3]) }),
            benefit(pickOne(BENEFITS)),
          ],
        ),
      );
      const lines = Array.from({ length: between(1, 6) }, () =>
        random() < 0.65
          ? tire(pickOne(["W-1", "W-2", "W-3", "TRC-S2-2354018"]), pickOne(PRICES), between(1, 8), {
              brand: pickOne(["torch", "boreal"]),
            })
          : service(pickOne(["SVC-MOUNT-BALANCE", "SVC-STORAGE-SEASON"]), pickOne(PRICES), between(1, 8)),
      );
      const shippingCents = random() < 0.8 ? 0 : between(1, 5000);
      const taxShipping = shippingCents === 0 ? random() < 0.5 : false;

      try {
        const priced = priceInStore(lines, promotions);
        const built = build(priced, { shippingCents, taxShipping });
        assertBody(built, priced);
        splitLines += built.body.lines.length - new Set(built.body.lines.map((line) => line.sku)).size;
        freeLines += built.body.lines.filter((line) => line.unit_price === 0).length;
      } catch (error) {
        error.message = `iteration ${iteration}: ${error.message}\ncart: ${JSON.stringify(lines)}`;
        throw error;
      }
    }
    // Guard against a sweep that silently stopped exercising the hard cases.
    assert.ok(splitLines > 100, `only ${splitLines} split lines were exercised`);
    assert.ok(freeLines > 20, `only ${freeLines} free lines were exercised`);
  });
});
