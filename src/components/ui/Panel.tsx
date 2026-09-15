import * as React from "react";

import { cn } from "@/lib/cn";

export type PanelTag =
  | "div"
  | "section"
  | "aside"
  | "article"
  | "header"
  | "footer"
  | "nav";

export interface PanelProps extends React.HTMLAttributes<HTMLDivElement> {
  as?: PanelTag;
  /** The 1px hairline. With no shadows in the system, this and the value step are the depth. */
  bordered?: boolean;
  /** Chamfer 14 — the panel/card/modal cut. Off by default: full-bleed bars stay square. */
  chamfered?: boolean;
}

/**
 * The Panel surface: one value step up from Void. Cards, price blocks, nav bars
 * and form-field wells all sit on it.
 */
export const Panel = React.forwardRef<HTMLDivElement, PanelProps>(function Panel(
  { as = "div", bordered = true, chamfered = false, className, ...rest },
  ref,
) {
  // Cast to a single tag so JSX resolves one element type rather than
  // intersecting the ref types of every tag in the union.
  const Component = as as "div";

  return (
    <Component
      {...rest}
      ref={ref}
      className={cn(
        "bg-panel",
        bordered && "border border-edge",
        chamfered && "chamfer-14",
        className,
      )}
    />
  );
});
