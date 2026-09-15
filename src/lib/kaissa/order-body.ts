/**
 * Builds the POST /orders body from a priced cart. Pure and client-safe.
 *
 * Kaissa does no pricing for web orders. It stores what it is sent and works
 * out only this (docs/KAISSA_STOREFRONT_INTEGRATION.md section 7):
 *
 *   line_total  = round(unit_price × quantity, 2)
 *   subtotal    = Σ line_total
 *   grand_total = subtotal + shipping_total + tax_total
 *
 * and records a `total_mismatch` when our channel_total is more than half a
 * cent away from that. So every discount has to be expressed through
 * unit_price, to the cent, and every total has to be valid before it leaves:
 * Kaissa silently turns a negative or non-numeric total into 0, so this module
 * throws instead of sending one.
 *
 * The recycling fee is charged in store (the priced cart must come from
 * `priceCart({ ecoFee: "in_store" })`): Kaissa has no fee field and refuses a
 * fee line, so it could only be smuggled in under the wrong name.
 */

import { formatCents } from "@/lib/money";
import type { PriceResult } from "@/lib/promotions/engine";

import { kaissaAmount } from "./money";
import { KAISSA_LIMITS, type CreateOrderLine, type CreateOrderRequest } from "./types";

const EXTERNAL_ID_PREFIX = "web-";

/** $10,000,000.00, the same ceiling @/lib/money puts on any single amount. */
const MAX_ORDER_CENTS = 1_000_000_000;

/** Visible characters only: the id is URL-encoded, logged and shown to staff. */
const EXTERNAL_ID_SHAPE = /^[\x21-\x7e]+$/;

/**
 * `"FH-7K2Q9M"` -> `"web-FH-7K2Q9M"`. Kaissa's order_number keeps only the
 * first 24 characters of the id, so a longer one would not be unique there.
 */
export function externalOrderIdFor(websiteReference: string): string {
  if (typeof websiteReference !== "string" || websiteReference.length === 0) {
    throw new TypeError("A website order reference is required to build a Kaissa order id.");
  }
  const id = `${EXTERNAL_ID_PREFIX}${websiteReference}`;
  assertExternalOrderId(id);
  return id;
}

export type OrderBodyInput = {
  /** From externalOrderIdFor, created once per checkout and saved before the first call. */
  externalOrderId: string;
  placedAt: Date;
  customer: { name: string; email: string };
  /** From priceCart with ecoFee "in_store". */
  priced: PriceResult;
  /** The shop does not ship today, so callers pass 0. */
  shippingCents: number;
  taxRateBps: number;
  taxShipping: boolean;
  /** By sku: an appointment time, a promo note. Staff read these in Kaissa. */
  lineDescriptions?: Record<string, string>;
};

export type OrderBodyTotals = {
  /** Discounted: exactly what Kaissa's Σ line_total comes to. */
  subtotalCents: number;
  shippingCents: number;
  taxCents: number;
  /** The amount to authorise. Equal to subtotal + shipping + tax. */
  channelTotalCents: number;
};

export function buildOrderBody(input: OrderBodyInput): { body: CreateOrderRequest; totals: OrderBodyTotals } {
  assertExternalOrderId(input.externalOrderId);

  if (!(input.placedAt instanceof Date) || !Number.isFinite(input.placedAt.getTime())) {
    // Kaissa would silently record an unparseable placed_at as "now".
    throw new TypeError("placedAt must be a valid Date.");
  }

  const shippingCents = assertCents(input.shippingCents, "shippingCents");
  const taxRateBps = input.taxRateBps;
  if (!Number.isInteger(taxRateBps) || taxRateBps < 0 || taxRateBps >= 10_000) {
    throw new RangeError(`taxRateBps must be an integer from 0 to 9999, received ${String(taxRateBps)}`);
  }
  if (typeof input.taxShipping !== "boolean") {
    throw new TypeError("taxShipping must be a boolean.");
  }

  const priced = input.priced;
  if (priced == null || !Array.isArray(priced.lines)) {
    throw new TypeError("priced must be a PriceResult from priceCart.");
  }
  const pricedSubtotal = assertCents(priced.subtotalCents, "priced.subtotalCents");
  const discountTotal = assertCents(priced.discountTotalCents, "priced.discountTotalCents");
  const pricedTax = assertCents(priced.taxCents, "priced.taxCents");
  const pricedTotal = assertCents(priced.totalCents, "priced.totalCents");
  if (assertCents(priced.ecoFeeCents, "priced.ecoFeeCents") !== 0) {
    throw new RangeError(
      'The recycling fee is charged in store and cannot be sent to Kaissa: price the cart with ecoFee "in_store".',
    );
  }
  if (discountTotal > pricedSubtotal) {
    throw new RangeError("priced.discountTotalCents is larger than the subtotal.");
  }

  const groups = groupBySku(priced);
  const subtotalCents = pricedSubtotal - discountTotal;
  const lineSum = [...groups.values()].reduce((total, group) => total + group.totalCents, 0);
  if (lineSum !== subtotalCents) {
    throw new RangeError(
      `Line totals come to ${lineSum} cents but the discounted subtotal is ${subtotalCents}; the priced cart is inconsistent.`,
    );
  }

  const descriptions = validateDescriptions(input.lineDescriptions, groups);

  const lines: CreateOrderLine[] = [];
  for (const group of groups.values()) {
    for (const split of splitUnitPrices(group.totalCents, group.qty)) {
      const line: CreateOrderLine = {
        sku: group.sku,
        quantity: split.quantity,
        unit_price: kaissaAmount(split.unitCents),
      };
      const description = describeLine(group, descriptions.get(group.sku) ?? null);
      if (description) line.description = description;
      lines.push(line);
    }
  }
  if (lines.length === 0) {
    throw new RangeError("An order needs at least one line with a quantity.");
  }
  if (lines.length > KAISSA_LIMITS.orderLinesMax) {
    throw new RangeError(
      `Kaissa accepts at most ${KAISSA_LIMITS.orderLinesMax} lines per order; this order needs ${lines.length}.`,
    );
  }

  const taxableCents = subtotalCents + (input.taxShipping ? shippingCents : 0);
  const taxCents = roundHalfUpDiv(taxableCents * taxRateBps, 10_000);
  if (taxCents !== pricedTax) {
    // The customer saw priced.taxCents. Sending a different figure would
    // authorise one amount and record another.
    throw new RangeError(
      `Tax at ${taxRateBps} bps on ${taxableCents} cents is ${taxCents}, but the customer was shown ${pricedTax}.`,
    );
  }
  if (pricedTotal !== subtotalCents + pricedTax) {
    throw new RangeError("priced.totalCents does not reconcile with its subtotal, discounts and tax.");
  }

  const channelTotalCents = subtotalCents + shippingCents + taxCents;
  assertCents(channelTotalCents, "channel total");

  const body: CreateOrderRequest = {
    external_order_id: input.externalOrderId,
    placed_at: input.placedAt.toISOString(),
    lines,
    shipping_total: kaissaAmount(shippingCents),
    tax_total: kaissaAmount(taxCents),
    channel_total: kaissaAmount(channelTotalCents),
  };
  const customer = customerFields(input.customer);
  if (customer) body.customer = customer;

  return { body, totals: { subtotalCents, shippingCents, taxCents, channelTotalCents } };
}

/* ────────────────────────────────────────────────────────────────────────────
   Lines
   ──────────────────────────────────────────────────────────────────────────*/

type SkuGroup = {
  sku: string;
  qty: number;
  subtotalCents: number;
  totalCents: number;
  labels: string[];
};

/**
 * One group per sku. Kaissa adds quantities per sku for its stock check
 * anyway, and descriptions are keyed by sku, so a sku that somehow sits on two
 * cart lines is sent as one logical line.
 */
function groupBySku(priced: PriceResult): Map<string, SkuGroup> {
  const groups = new Map<string, SkuGroup>();
  let subtotalSum = 0;

  priced.lines.forEach((line, index) => {
    const where = `priced line ${index}`;
    if (typeof line.sku !== "string" || line.sku.trim() === "") {
      throw new TypeError(`${where}: sku is empty; Kaissa orders against the website sku.`);
    }
    if (!Number.isSafeInteger(line.qty) || line.qty < 0) {
      throw new TypeError(`${where} (${line.sku}): qty must be a non-negative integer, received ${String(line.qty)}`);
    }
    const unitPrice = assertCents(line.unitPriceCents, `${where} unitPriceCents`);
    const lineSubtotal = assertCents(line.lineSubtotalCents, `${where} lineSubtotalCents`);
    const lineTotal = assertCents(line.lineTotalCents, `${where} lineTotalCents`);
    if (lineSubtotal !== line.qty * unitPrice) {
      throw new RangeError(`${where} (${line.sku}): lineSubtotalCents is not qty × unitPriceCents.`);
    }
    if (lineTotal > lineSubtotal) {
      throw new RangeError(`${where} (${line.sku}): lineTotalCents is larger than its subtotal.`);
    }
    subtotalSum += lineSubtotal;
    // A zero-quantity line carries no money, and Kaissa refuses a quantity of 0.
    if (line.qty === 0) return;

    const group = groups.get(line.sku) ?? { sku: line.sku, qty: 0, subtotalCents: 0, totalCents: 0, labels: [] };
    group.qty += line.qty;
    group.subtotalCents += lineSubtotal;
    group.totalCents += lineTotal;
    for (const discount of Array.isArray(line.discounts) ? line.discounts : []) {
      const label = typeof discount?.label === "string" ? oneLine(discount.label) : "";
      if (label && !group.labels.includes(label)) group.labels.push(label);
    }
    groups.set(line.sku, group);
  });

  if (subtotalSum !== priced.subtotalCents) {
    throw new RangeError("priced.subtotalCents is not the sum of its line subtotals.");
  }
  return groups;
}

/**
 * At most two unit prices, a cent apart, whose quantities add back to `qty`
 * and whose extensions add back to `totalCents` exactly: 61181 over 4 is
 * 3 × 15295 + 1 × 15296.
 */
function splitUnitPrices(totalCents: number, qty: number): { quantity: number; unitCents: number }[] {
  const remainder = totalCents % qty;
  const floorCents = (totalCents - remainder) / qty;
  if (remainder === 0) return [{ quantity: qty, unitCents: floorCents }];
  return [
    { quantity: qty - remainder, unitCents: floorCents },
    { quantity: remainder, unitCents: floorCents + 1 },
  ];
}

function validateDescriptions(
  raw: Record<string, string> | undefined,
  groups: Map<string, SkuGroup>,
): Map<string, string> {
  const out = new Map<string, string>();
  if (raw == null) return out;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError("lineDescriptions must be an object keyed by sku.");
  }
  for (const [sku, text] of Object.entries(raw)) {
    if (typeof text !== "string") {
      throw new TypeError(`lineDescriptions[${sku}] must be a string.`);
    }
    if (!groups.has(sku)) {
      // Dropping it would silently lose, say, the customer's appointment time.
      throw new RangeError(`lineDescriptions names ${sku}, which is not on this order.`);
    }
    const clean = oneLine(text);
    if (clean) out.set(sku, clean);
  }
  return out;
}

/** Caller text first, so an appointment time survives truncation. */
function describeLine(group: SkuGroup, callerText: string | null): string | null {
  const parts: string[] = [];
  if (callerText) parts.push(callerText);

  const discountCents = group.subtotalCents - group.totalCents;
  if (discountCents > 0) {
    const units = group.qty === 1 ? "1 unit" : `${group.qty} units`;
    const amount = `Web discount ${formatCents(discountCents)} across ${units}`;
    parts.push(group.labels.length > 0 ? `${amount}: ${group.labels.join("; ")}` : amount);
  }
  if (group.totalCents % group.qty !== 0) {
    parts.push("Unit price split over 2 lines so the total is exact to the cent");
  }

  if (parts.length === 0) return null;
  return truncate(parts.join(" · "), KAISSA_LIMITS.lineDescriptionMax);
}

/* ────────────────────────────────────────────────────────────────────────────
   Customer
   ──────────────────────────────────────────────────────────────────────────*/

/** Kaissa stores only name and email; first_name, last_name and phone are dropped. */
function customerFields(customer: OrderBodyInput["customer"]): CreateOrderRequest["customer"] | null {
  if (customer == null) return null;
  const name = typeof customer.name === "string" ? truncate(oneLine(customer.name), KAISSA_LIMITS.customerNameMax) : "";
  const email =
    typeof customer.email === "string" ? truncate(customer.email.trim(), KAISSA_LIMITS.customerEmailMax, "") : "";
  if (!name && !email) return null;
  return { ...(name ? { name } : {}), ...(email ? { email } : {}) };
}

/* ────────────────────────────────────────────────────────────────────────────
   Validation and small helpers
   ──────────────────────────────────────────────────────────────────────────*/

function assertExternalOrderId(id: unknown): asserts id is string {
  if (typeof id !== "string" || !EXTERNAL_ID_SHAPE.test(id)) {
    throw new TypeError("externalOrderId must be a non-empty string of visible characters with no spaces.");
  }
  if (id.length > KAISSA_LIMITS.externalOrderIdMax) {
    throw new RangeError(
      `externalOrderId ${id} is ${id.length} characters; Kaissa's order number keeps only the first ${KAISSA_LIMITS.externalOrderIdMax}.`,
    );
  }
}

function assertCents(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new TypeError(`${label} must be an integer number of cents, received ${String(value)}`);
  }
  if (value < 0) {
    throw new RangeError(`${label} cannot be negative, received ${value}`);
  }
  if (value > MAX_ORDER_CENTS) {
    throw new RangeError(`${label} out of range: ${value}`);
  }
  return value;
}

/** Non-negative integers only; exact, with half rounding up (away from zero). */
function roundHalfUpDiv(numerator: number, denominator: number): number {
  if (!Number.isSafeInteger(numerator)) {
    throw new RangeError(`Tax base out of range: ${numerator}`);
  }
  const remainder = numerator % denominator;
  const quotient = (numerator - remainder) / denominator;
  return remainder * 2 >= denominator ? quotient + 1 : quotient;
}

/** Staff-typed or customer-typed text, collapsed onto one line. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Cut to at most `max` UTF-16 units without splitting a surrogate pair, so the
 * result is within the limit however Kaissa counts characters.
 */
function truncate(text: string, max: number, ellipsis = "…"): string {
  if (text.length <= max) return text;
  const budget = max - ellipsis.length;
  let out = "";
  for (const char of text) {
    if (out.length + char.length > budget) break;
    out += char;
  }
  return `${out.trimEnd()}${ellipsis}`;
}
