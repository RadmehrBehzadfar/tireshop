import type { ButtonHTMLAttributes, ReactNode } from "react";

import { cn } from "@/lib/cn";

type DisclosureToggleProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  "type" | "children" | "aria-expanded" | "aria-controls"
> & {
  expanded: boolean;
  /** id of the region this button shows and hides. */
  controls: string;
  /** "row" is a full-width bordered bar; "inline" is a line of text with a chevron. */
  variant?: "row" | "inline";
  children: ReactNode;
};

/**
 * The button half of a WAI-ARIA disclosure: a real <button> with aria-expanded
 * and aria-controls, for content that opens inline and pushes the page down.
 * The region itself is rendered by the caller with `hidden`.
 *
 * The label wraps rather than truncating, and the hit area is never under
 * 48px tall.
 */
export function DisclosureToggle({
  expanded,
  controls,
  variant = "inline",
  className,
  children,
  ...rest
}: DisclosureToggleProps) {
  const chevron = (
    <svg
      viewBox="0 0 12 8"
      aria-hidden="true"
      className={cn(
        "h-s-2 w-s-3 shrink-0 text-steel motion-safe:transition-transform",
        expanded && "rotate-180",
      )}
    >
      <path d="M1 1.5 6 6.5 11 1.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );

  if (variant === "row") {
    return (
      <button
        type="button"
        {...rest}
        aria-expanded={expanded}
        aria-controls={controls}
        className={cn("group flex w-full cursor-pointer text-left", className)}
      >
        {/* Unclipped button, chamfered paint inside it: the focus ring stays whole. */}
        <span className="flex w-full chamfer-10 bg-edge p-px motion-safe:transition-colors group-hover:bg-steel">
          <span
            className={cn(
              "flex min-h-s-7 w-full items-center justify-between gap-s-4 chamfer-9 px-s-4 py-s-3 motion-safe:transition-colors",
              expanded ? "bg-panel-2" : "bg-void group-hover:bg-panel",
            )}
          >
            <span className="text-body font-semibold text-chrome">{children}</span>
            {chevron}
          </span>
        </span>
      </button>
    );
  }

  return (
    <button
      type="button"
      {...rest}
      aria-expanded={expanded}
      aria-controls={controls}
      className={cn(
        "inline-flex min-h-s-7 cursor-pointer items-center gap-s-2 text-left text-body font-semibold text-chrome hover:text-steel",
        className,
      )}
    >
      <span>{children}</span>
      {chevron}
    </button>
  );
}
