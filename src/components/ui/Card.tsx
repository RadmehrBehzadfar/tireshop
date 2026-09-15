import * as React from "react";

import { cn } from "@/lib/cn";
import { Panel, type PanelProps } from "./Panel";

export type CardPadding = "s-5" | "s-6" | "none";

export interface CardProps extends Omit<PanelProps, "bordered" | "chamfered"> {
  /** Inside a card is s-5 or s-6. "none" is for edge-to-edge media and nested grids. */
  padding?: CardPadding;
}

const PADDING: Record<CardPadding, string> = {
  "s-5": "p-s-5",
  "s-6": "p-s-6",
  none: "",
};

/**
 * The product-card surface: Panel fill, hairline edge, chamfer 14. The chamfer
 * and the border are fixed — a Card without them is just a Panel.
 */
export const Card = React.forwardRef<HTMLDivElement, CardProps>(function Card(
  { padding = "s-5", className, ...rest },
  ref,
) {
  return (
    <Panel
      {...rest}
      ref={ref}
      bordered
      chamfered
      className={cn(PADDING[padding], className)}
    />
  );
});
