import * as React from "react";

import { cn } from "@/lib/cn";

export type RuleKind = "structural" | "soft" | "accent";
export type RuleOrientation = "horizontal" | "vertical";

export interface RuleProps
  extends Omit<React.HTMLAttributes<HTMLDivElement>, "children"> {
  kind?: RuleKind;
  orientation?: RuleOrientation;
  /** Length in px along the rule's own axis. Omit to fill the container. */
  length?: number;
  /** Hidden from assistive tech instead of announced as a separator. Accent rules default to true. */
  decorative?: boolean;
}

/** The accent rule is one-per-view Torch punctuation, never a divider that runs. */
const ACCENT_MAX_LENGTH = 64;

const FILL: Record<RuleKind, string> = {
  structural: "bg-edge",
  soft: "bg-steel opacity-45",
  accent: "bg-torch",
};

/**
 * The three hairlines: 1px Edge (structural), 1px Steel at 45% (soft), and the
 * 2px Torch accent capped at 64px.
 */
export const Rule = React.forwardRef<HTMLDivElement, RuleProps>(function Rule(
  {
    kind = "structural",
    orientation = "horizontal",
    length,
    decorative,
    className,
    style,
    ...rest
  },
  ref,
) {
  const isAccent = kind === "accent";
  const isHorizontal = orientation === "horizontal";
  const thickness = isAccent ? "2px" : "1px";

  // The cap is enforced here rather than left to the caller: an accent rule that
  // runs long stops reading as punctuation and starts eating the 5% Torch budget.
  const resolvedLength = isAccent
    ? Math.min(length ?? ACCENT_MAX_LENGTH, ACCENT_MAX_LENGTH)
    : length;

  const size =
    resolvedLength != null ? `${Math.max(resolvedLength, 0)}px` : undefined;

  const hidden = decorative ?? isAccent;

  const axis: React.CSSProperties = isHorizontal
    ? { height: thickness, width: size }
    : { width: thickness, height: size };

  return (
    <div
      {...rest}
      ref={ref}
      role={hidden ? undefined : "separator"}
      aria-orientation={hidden ? undefined : orientation}
      aria-hidden={hidden || undefined}
      className={cn(
        "shrink-0",
        FILL[kind],
        size == null && (isHorizontal ? "w-full" : "h-full self-stretch"),
        isAccent && isHorizontal && "rule-draw",
        className,
      )}
      style={{ ...axis, ...style }}
    />
  );
});
