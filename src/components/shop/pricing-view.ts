/**
 * Turning a PriceResult into rows on a screen.
 *
 * Nothing in here computes a price. The engine owns every figure; this module
 * only decides which of its figures to print and in what order, and it proves
 * the printed column adds up to the engine's own total before rendering it.
 */

import { HST_RATE } from "@/lib/money";

import type { AppliedDiscount, PriceResult } from "./integrations";

/**
 * Every discount that landed, whichever shape the engine reported them in.
 *
 * `PriceResult.discounts` may be the flat list of everything or only the
 * order-scoped ones, so reconcile against `discountTotalCents` instead of
 * assuming: if the top-level list does not add up, the line-scoped ones are
 * still sitting on the lines.
 */
export function appliedDiscounts(price: PriceResult): AppliedDiscount[] {
  const top = [...price.discounts];
  const total = top.reduce((sum, discount) => sum + discount.amountCents, 0);
  if (total === price.discountTotalCents) return top;

  const fromLines = price.lines.flatMap((line) => line.discounts);
  const combined = [...top, ...fromLines];
  const combinedTotal = combined.reduce((sum, discount) => sum + discount.amountCents, 0);
  return combinedTotal === price.discountTotalCents ? combined : top;
}

export type SummaryRow = {
  key: string;
  label: string;
  /** Already signed: a discount is negative. */
  amountCents: number;
  kind: "line" | "discount" | "total";
  note?: string;
};

export const HST_LABEL = `HST ${(HST_RATE * 100).toFixed(0)}%`;

/**
 * The rows under a cart or an order, in print order, guaranteed to add up to
 * `price.totalCents`.
 *
 * Installation is only printed as its own row when the engine reports it
 * outside the subtotal — with fitting in the basket as a service line it is
 * already counted, and printing it twice would make the column lie.
 */
export function summaryRows(price: PriceResult): SummaryRow[] {
  const rows: SummaryRow[] = [
    { key: "subtotal", label: "Subtotal", amountCents: price.subtotalCents, kind: "line" },
  ];

  for (const [index, discount] of appliedDiscounts(price).entries()) {
    rows.push({
      key: `discount-${discount.promotionId}-${discount.sku ?? "order"}-${index}`,
      label: discount.label,
      amountCents: -Math.abs(discount.amountCents),
      kind: "discount",
      note: discount.code ?? undefined,
    });
  }

  // `installationCents` is fitting labour that is already inside
  // `subtotalCents`, post-discount — a readout, never an addend. It is
  // reported beside the summary, not as a row in it.

  if (price.ecoFeeCents !== 0) {
    rows.push({
      key: "eco",
      label: "Ontario tire recycling fee",
      amountCents: price.ecoFeeCents,
      kind: "line",
    });
  }

  rows.push({ key: "tax", label: HST_LABEL, amountCents: price.taxCents, kind: "line" });

  // Anything the engine knows about that the rows above do not name. It should
  // always be zero; printing it when it is not is better than printing a
  // column that does not add up.
  const printed = rows.reduce((sum, row) => sum + row.amountCents, 0);
  if (printed !== price.totalCents) {
    rows.push({
      key: "residual",
      label: "Fees and adjustments",
      amountCents: price.totalCents - printed,
      kind: "line",
    });
  }

  return rows;
}
