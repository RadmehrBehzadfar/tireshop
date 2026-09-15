/**
 * Tests for the client-safe Kaissa helpers: the availability badge and
 * quantity cap (sections 6.1, 6.3), status wording (6.5) and wire money (7).
 *
 *   node --test src/lib/kaissa/__tests__/badge.test.mjs
 *
 * These modules carry no server-only guard, so only the TypeScript loader is
 * needed.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import "../../promotions/__tests__/ts-loader.mjs";

const { availabilityBadge, maxOrderQty, LOW_STOCK_THRESHOLD } = await import("../badge.ts");
const { kaissaStatusLabel } = await import("../status.ts");
const { centsFromKaissa, kaissaAmount } = await import("../money.ts");

const BACKORDER_TEXT = "Usually 2–3 business days";

function tire(overrides = {}) {
  return { orderable: true, stocked: true, inStock: true, available: 12, backorderable: false, ...overrides };
}

describe("availabilityBadge (section 6.1)", () => {
  it("no badge when the product is not orderable, whatever the shelf says", () => {
    assert.equal(availabilityBadge(tire({ orderable: false }), BACKORDER_TEXT), null);
    assert.equal(availabilityBadge(tire({ orderable: false, available: 2 }), BACKORDER_TEXT), null);
  });

  it("no badge for a SKU Kaissa does not list", () => {
    const unknown = { orderable: false, stocked: null, inStock: false, available: 0 };
    assert.equal(availabilityBadge(unknown, BACKORDER_TEXT), null);
  });

  it("no badge for a service, which has no stock to describe", () => {
    const service = { orderable: true, stocked: false, inStock: true, available: null };
    assert.equal(availabilityBadge(service, BACKORDER_TEXT), null);
  });

  it("In stock above the low-stock threshold, or when the count is not given", () => {
    assert.equal(LOW_STOCK_THRESHOLD, 4);
    assert.equal(availabilityBadge(tire({ available: 12 }), BACKORDER_TEXT), "In stock");
    assert.equal(availabilityBadge(tire({ available: 5 }), BACKORDER_TEXT), "In stock");
    assert.equal(availabilityBadge(tire({ available: null }), BACKORDER_TEXT), "In stock");
  });

  it("Only N left at 4 or fewer", () => {
    assert.equal(availabilityBadge(tire({ available: 4 }), BACKORDER_TEXT), "Only 4 left");
    assert.equal(availabilityBadge(tire({ available: 1 }), BACKORDER_TEXT), "Only 1 left");
  });

  it("the shop's backorder text for an orderable tire with none on the shelf", () => {
    const backorder = tire({ inStock: false, available: 0, backorderable: true });
    assert.equal(availabilityBadge(backorder, BACKORDER_TEXT), BACKORDER_TEXT);
    assert.equal(availabilityBadge(backorder, "  Ships in 5 days "), "Ships in 5 days");
  });

  it("falls back to Ships soon when no backorder text is configured", () => {
    const backorder = tire({ inStock: false, available: 0, backorderable: true });
    assert.equal(availabilityBadge(backorder, ""), "Ships soon");
  });
});

describe("maxOrderQty (section 6.3)", () => {
  it("caps a stocked tire the shop cannot order in at what Kaissa may promise", () => {
    assert.equal(maxOrderQty(tire({ available: 7 })), 7);
    assert.equal(maxOrderQty(tire({ available: 0, inStock: false })), 0);
    assert.equal(maxOrderQty(tire({ available: null })), 0);
  });

  it("no cap for a backorderable tire", () => {
    assert.equal(maxOrderQty(tire({ backorderable: true, available: 2 })), null);
  });

  it("no cap for a service", () => {
    assert.equal(maxOrderQty({ orderable: true, stocked: false, inStock: true, available: null, backorderable: false }), null);
  });

  it("no cap for a SKU Kaissa does not list (it is refused by orderable, not by quantity)", () => {
    assert.equal(maxOrderQty({ orderable: false, stocked: null, inStock: false, available: 0, backorderable: false }), null);
  });
});

describe("kaissaStatusLabel (section 6.5)", () => {
  it("maps every Kaissa status to the website's words", () => {
    assert.deepEqual(kaissaStatusLabel("received"), { label: "Order received", tone: "neutral" });
    assert.deepEqual(kaissaStatusLabel("accepted"), { label: "Confirmed", tone: "confirm" });
    assert.deepEqual(kaissaStatusLabel("fulfilled"), { label: "Completed", tone: "confirm" });
    assert.deepEqual(kaissaStatusLabel("cancelled"), { label: "Cancelled", tone: "attention" });
    assert.deepEqual(kaissaStatusLabel("returned"), { label: "Returned", tone: "attention" });
  });

  it("is forgiving about case and whitespace", () => {
    assert.deepEqual(kaissaStatusLabel(" ACCEPTED "), { label: "Confirmed", tone: "confirm" });
  });

  it("shows a status added later in plain words, and anything else as unavailable", () => {
    assert.deepEqual(kaissaStatusLabel("on_hold"), { label: "On hold", tone: "neutral" });
    assert.deepEqual(kaissaStatusLabel("<b>accepted</b>"), { label: "Status unavailable", tone: "neutral" });
    assert.deepEqual(kaissaStatusLabel(""), { label: "Status unavailable", tone: "neutral" });
    assert.deepEqual(kaissaStatusLabel("constructor"), { label: "Constructor", tone: "neutral" });
  });

  it("returns a copy, so a caller cannot change the table", () => {
    kaissaStatusLabel("accepted").label = "Changed";
    assert.equal(kaissaStatusLabel("accepted").label, "Confirmed");
  });
});

describe("wire money (section 7)", () => {
  it("converts Kaissa dollars to integer cents on arrival", () => {
    assert.equal(centsFromKaissa(226.46), 22646);
    assert.equal(centsFromKaissa("226.46"), 22646);
    assert.equal(centsFromKaissa(1023.6), 102360);
    assert.equal(centsFromKaissa(0.1 + 0.2), 30);
    assert.equal(centsFromKaissa(30), 3000);
    assert.equal(centsFromKaissa(0), 0);
    assert.ok(Object.is(centsFromKaissa(-0.001), 0));
  });

  it("rejects anything that is not a finite amount", () => {
    for (const value of [null, undefined, "", "   ", "abc", Number.NaN, Infinity, -Infinity, true, {}, [], 1e300]) {
      assert.equal(centsFromKaissa(value), null, String(value));
    }
  });

  it("builds a JSON number with at most two decimals from cents", () => {
    assert.equal(kaissaAmount(102360), 1023.6);
    assert.equal(kaissaAmount(11776), 117.76);
    assert.equal(kaissaAmount(22646), 226.46);
    assert.equal(kaissaAmount(0), 0);
    assert.equal(JSON.stringify({ channel_total: kaissaAmount(102360) }), '{"channel_total":1023.6}');
  });

  it("refuses to build an amount from anything but non-negative integer cents", () => {
    assert.throws(() => kaissaAmount(1.5), TypeError);
    assert.throws(() => kaissaAmount(Number.NaN), TypeError);
    assert.throws(() => kaissaAmount("100"), TypeError);
    assert.throws(() => kaissaAmount(-1), RangeError);
    assert.throws(() => kaissaAmount(1e16), TypeError, "past MAX_SAFE_INTEGER is not an exact integer");
    assert.throws(() => kaissaAmount(2e15), RangeError);
  });

  it("round-trips every cent value exactly", () => {
    for (let cents = 0; cents <= 250_000; cents += 7) {
      const amount = kaissaAmount(cents);
      assert.ok(/^\d+(\.\d{1,2})?$/.test(String(amount)), String(amount));
      assert.equal(centsFromKaissa(amount), cents);
    }
  });

  it("reproduces the section 7 worked example", () => {
    const subtotal = centsFromKaissa(226.46) * 4;
    const tax = Math.round((subtotal * 1300) / 10_000);
    const total = subtotal + 0 + tax;
    assert.equal(subtotal, 90584);
    assert.equal(tax, 11776);
    assert.equal(total, 102360);
    assert.equal(kaissaAmount(tax), 117.76);
    assert.equal(kaissaAmount(total), 1023.6);
  });
});
