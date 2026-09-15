import { cn } from "@/lib/cn";

import type { PromotionBadge } from "./promotion-badges";

/**
 * The shop-window offer label.
 *
 * Chip geometry, but the fill and the hairline stay neutral and only the ten
 * or so characters of label are Torch — a grid of twenty-four cards each with
 * an orange-filled chip would blow the 5% budget and make the accent read as
 * decoration.
 */
export function PromoBadge({
  badge,
  className,
  showCode = false,
}: {
  badge: PromotionBadge;
  className?: string;
  showCode?: boolean;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-s-2 whitespace-nowrap chamfer-8 border border-edge bg-panel-2 px-[10px] py-[6px] font-mono text-[11px] leading-[14px] tracking-[0.18em] text-torch uppercase",
        className,
      )}
      title={badge.name}
    >
      {badge.label}
      {showCode && badge.code ? (
        <span className="text-steel">
          code <span className="text-chrome">{badge.code}</span>
        </span>
      ) : null}
    </span>
  );
}

/** The full offer, spelled out. Product page only — a card has no room to be honest. */
export function PromoNote({ badge }: { badge: PromotionBadge }) {
  return (
    <li className="flex flex-col gap-s-1 border-l-2 border-torch pl-s-4">
      <span className="flex flex-wrap items-baseline gap-s-3">
        <span className="font-display text-[14px] font-extrabold tracking-[0.06em] text-chrome uppercase">
          {badge.name}
        </span>
        {badge.code ? (
          <span className="font-mono text-[12px] tracking-[0.08em] text-steel uppercase">
            code <span className="text-torch">{badge.code}</span>
          </span>
        ) : (
          <span className="font-mono text-[12px] tracking-[0.08em] text-steel uppercase">
            applied automatically
          </span>
        )}
      </span>
      {badge.description ? <span className="text-small text-steel">{badge.description}</span> : null}
      {badge.terms.length > 0 ? (
        <ul className="flex flex-col gap-s-1">
          {badge.terms.map((term) => (
            <li key={term} className="text-small text-steel">
              {term}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}
