import Link from "next/link";

import { SpecBadge } from "@/components/ui";
import { formatCents } from "@/lib/money";

import { updateCartLine } from "@/app/(shop)/actions";

import type { CartLineView } from "./cart";
import { categoryLabel, loadSpeed } from "./format";
import type { PricedLine } from "./integrations";
import { TreadGlyph } from "./TreadGlyph";

const STEP =
  "inline-flex h-[32px] w-[32px] items-center justify-center border border-edge bg-void font-mono text-[14px] leading-none text-chrome transition-colors hover:border-steel hover:bg-panel-2 disabled:text-disabled-text disabled:hover:border-edge";

/**
 * One row of the cart.
 *
 * The steppers are three separate one-field forms rather than a JavaScript
 * counter, so quantity changes work on a phone with a flaky connection and the
 * server stays the only thing that decides what is in the basket.
 */
export function CartLineRow({
  line,
  priced,
}: {
  line: CartLineView;
  priced?: PricedLine;
}) {
  const index = loadSpeed(line.loadIndex, line.speedRating);
  const subtotal = priced?.lineSubtotalCents ?? line.unitPriceCents * line.qty;
  const total = priced?.lineTotalCents ?? subtotal;
  const discounts = priced?.discounts ?? [];
  const isTire = line.kind === "tire";

  /* Section 6.3: a line the shop's system has turned down, or wants fewer of,
     says so on the row that has to change. The cart page blocks checkout. */
  const kaissa = line.kaissa;
  const unavailable = kaissa != null && !kaissa.orderable;
  const cap = kaissa?.maxQty ?? null;
  const overCap = !unavailable && cap !== null && line.qty > cap;
  const atCap = kaissa != null ? cap !== null && line.qty >= cap : isTire && line.qty >= line.stock;
  const problem = unavailable
    ? `We cannot sell this one right now. Take it off to carry on.`
    : overCap
      ? cap === 0
        ? "None of these left. Take it off to carry on."
        : `Only ${cap} left. Bring the quantity down to carry on.`
      : null;

  return (
    <li className="flex flex-col gap-s-4 border-b border-edge py-s-5 sm:flex-row sm:items-start sm:gap-s-5">
      {isTire && line.treadPattern ? (
        <TreadGlyph
          pattern={line.treadPattern as "winter" | "touring" | "allterrain"}
          className="h-[72px] w-[56px] shrink-0 border border-edge"
        />
      ) : (
        <span
          aria-hidden="true"
          className="flex h-[72px] w-[56px] shrink-0 items-center justify-center border border-edge bg-panel-2 font-mono text-[10px] tracking-[0.18em] text-steel uppercase"
        >
          Svc
        </span>
      )}

      <div className="min-w-0 flex-1">
        <p className="font-mono text-mono-label text-steel uppercase">
          {isTire ? (line.brandName ?? "Fahrenheit") : categoryLabel(line.category)}
        </p>
        <h3 className="mt-s-1 text-subhead text-chrome">
          {isTire ? (
            <Link
              href={`/tires/${encodeURIComponent(line.sku)}`}
              className="transition-colors hover:text-torch"
            >
              {line.name}
            </Link>
          ) : (
            line.name
          )}
        </h3>

        <div className="mt-s-3 flex flex-wrap items-center gap-s-2">
          {line.sizeCode ? <SpecBadge label="Size" value={line.sizeCode} chamfered /> : null}
          {index ? <SpecBadge label="Index" value={index} chamfered /> : null}
          <SpecBadge label="SKU" value={line.sku} chamfered />
        </div>

        <p className="mt-s-3 font-mono text-[12px] tracking-[0.08em] text-steel uppercase">
          {formatCents(line.unitPriceCents)} {line.unit}
        </p>

        {discounts.length > 0 ? (
          <ul className="mt-s-2 flex flex-col gap-s-1">
            {discounts.map((discount, position) => (
              <li
                key={`${discount.promotionId}-${position}`}
                className="font-mono text-[12px] tracking-[0.08em] text-torch uppercase"
              >
                {discount.label} −{formatCents(Math.abs(discount.amountCents))}
              </li>
            ))}
          </ul>
        ) : null}

        {problem ? (
          <p className="mt-s-3 border-l-2 border-torch pl-s-3 text-small text-torch">{problem}</p>
        ) : kaissa?.badge ? (
          <p className="mt-s-3 font-mono text-[12px] tracking-[0.08em] text-steel uppercase">
            {kaissa.badge}
          </p>
        ) : null}
      </div>

      <div className="flex items-center justify-between gap-s-4 sm:w-[220px] sm:flex-col sm:items-end">
        <div className="flex items-center gap-s-2">
          <form action={updateCartLine}>
            <input type="hidden" name="sku" value={line.sku} />
            <input type="hidden" name="qty" value={Math.max(0, line.qty - 1)} />
            <button type="submit" className={STEP} aria-label={`Remove one ${line.name}`}>
              −
            </button>
          </form>
          <span
            className="min-w-[28px] text-center font-mono text-mono-spec text-chrome tabular-nums"
            aria-label={`Quantity ${line.qty}`}
          >
            {line.qty}
          </span>
          <form action={updateCartLine}>
            <input type="hidden" name="sku" value={line.sku} />
            <input type="hidden" name="qty" value={line.qty + 1} />
            <button
              type="submit"
              className={STEP}
              aria-label={`Add one more ${line.name}`}
              disabled={unavailable || atCap}
            >
              +
            </button>
          </form>
        </div>

        <div className="text-right">
          <p className="font-mono text-[20px] leading-[24px] font-medium text-chrome tabular-nums">
            {formatCents(total)}
          </p>
          {total !== subtotal ? (
            <p className="font-mono text-[12px] text-steel line-through tabular-nums">
              {formatCents(subtotal)}
            </p>
          ) : null}
          <form action={updateCartLine}>
            <input type="hidden" name="sku" value={line.sku} />
            <input type="hidden" name="qty" value="0" />
            <button
              type="submit"
              className="mt-s-2 font-mono text-[12px] tracking-[0.08em] text-steel uppercase underline underline-offset-4 transition-colors hover:text-torch"
            >
              Remove
            </button>
          </form>
        </div>
      </div>
    </li>
  );
}

export default CartLineRow;
