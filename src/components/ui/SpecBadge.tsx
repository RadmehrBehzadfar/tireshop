import * as React from "react";

import { cn } from "@/lib/cn";

export interface SpecBadgeProps
  extends Omit<React.HTMLAttributes<HTMLSpanElement>, "children"> {
  /** What the value is: SIZE, INDEX, PROGRAMME, BAY, ORDER. Steel. */
  label: React.ReactNode;
  /** The spec itself: 225/65R17, 102H, TORCH W-1. Chrome. */
  value: React.ReactNode;
  /** Chamfer 8, for badges that sit among chips rather than in a spec strip. */
  chamfered?: boolean;
}

/**
 * The monospace-for-specs motif, made a component so it cannot be forgotten:
 * every tire size, load/speed index, part number, price, order reference and
 * storage bay number renders here in JetBrains Mono. `225/65R17 102H` is never
 * set in Barlow.
 */
export const SpecBadge = React.forwardRef<HTMLSpanElement, SpecBadgeProps>(
  function SpecBadge({ label, value, chamfered = false, className, ...rest }, ref) {
    return (
      <span
        {...rest}
        ref={ref}
        className={cn(
          "inline-flex items-baseline gap-s-2 whitespace-nowrap border border-edge px-[10px] py-[6px] font-mono text-[12px] leading-[16px] text-steel",
          chamfered && "chamfer-8",
          className,
        )}
      >
        <span className="uppercase">{label}</span>
        <span className="font-medium text-chrome">{value}</span>
      </span>
    );
  },
);
