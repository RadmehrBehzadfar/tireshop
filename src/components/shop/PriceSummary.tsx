import { Odometer } from "@/components/motion/Odometer";
import type { ReactNode } from "react";

import { Rule } from "@/components/ui";
import { cn } from "@/lib/cn";
import { formatCents } from "@/lib/money";

import { ECO_FEE_CENTS_PER_TIRE } from "@/lib/money";

import type { PriceResult } from "./integrations";
import { summaryRows } from "./pricing-view";

/**
 * The money column. Every figure is read straight off the PriceResult the
 * promotions engine returned — nothing on this screen recomputes a total, and
 * the rows are proved to sum to `totalCents` before they are printed.
 *
 * The Ontario recycling fee is charged in store, so it is not a row and not in
 * the total. The note under the column says the number and where it is paid,
 * because a fee a customer meets for the first time at the counter is the kind
 * of surprise this shop does not do.
 */
export function PriceSummary({
  price,
  tireCount,
  degraded = false,
  footer,
  heading = "Order summary",
}: {
  price: PriceResult;
  tireCount: number;
  degraded?: boolean;
  footer?: ReactNode;
  heading?: string;
}) {
  const rows = summaryRows(price);

  return (
    <div className="flex flex-col gap-s-4 border border-edge bg-panel p-s-5 chamfer-14">
      <h2 className="font-display text-heading text-chrome">{heading}</h2>

      {degraded ? (
        <p className="border-l-2 border-torch pl-s-3 text-small text-steel">
          Today&rsquo;s offers could not be loaded, so this total is the list price. Reload before
          you order.
        </p>
      ) : null}

      <dl className="flex flex-col gap-s-2">
        {rows.map((row) => (
          <div key={row.key} className="flex items-baseline justify-between gap-s-4">
            <dt
              className={cn(
                "text-small",
                row.kind === "discount" ? "text-torch" : "text-steel",
              )}
            >
              {row.label}
              {row.note ? (
                <span className="ml-s-2 font-mono text-[11px] tracking-[0.18em] text-steel uppercase">
                  {row.note}
                </span>
              ) : null}
            </dt>
            <dd
              className={cn(
                "shrink-0 font-mono text-mono-spec tabular-nums",
                row.kind === "discount" ? "text-torch" : "text-chrome",
              )}
            >
              {row.amountCents < 0
                ? `-${formatCents(Math.abs(row.amountCents))}`
                : formatCents(row.amountCents)}
            </dd>
          </div>
        ))}
      </dl>

      <Rule />

      <div className="flex items-baseline justify-between gap-s-4">
        <span className="font-display text-subhead text-chrome uppercase">Total</span>
        <Odometer
          key={price.totalCents}
          value={formatCents(price.totalCents)}
          className="font-mono text-[24px] leading-[28px] font-medium tracking-[0.01em] text-chrome tabular-nums"
        />
      </div>

      {price.installationCents > 0 ? (
        <p className="text-small text-steel">
          Of that subtotal,{" "}
          <span className="font-mono text-chrome">{formatCents(price.installationCents)}</span> is
          fitting labour.
        </p>
      ) : null}

      {tireCount > 0 ? (
        <p className="text-small text-steel">
          Includes 13% HST. Tire recycling fee charged in store:{" "}
          <span className="font-mono text-chrome">
            {tireCount} × {formatCents(ECO_FEE_CENTS_PER_TIRE)}
          </span>{" "}
          ={" "}
          <span className="font-mono text-chrome">
            {formatCents(ECO_FEE_CENTS_PER_TIRE * tireCount)}
          </span>{" "}
          plus HST, paid at the counter. Nothing else is added.
        </p>
      ) : (
        <p className="text-small text-steel">
          Includes 13% HST. Nothing else is added at the counter.
        </p>
      )}

      {footer}
    </div>
  );
}

export default PriceSummary;
