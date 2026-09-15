import Link from "next/link";
import type { ComponentProps, ReactNode } from "react";

import { cn } from "@/lib/cn";

export type FinderLinkVariant = "primary" | "secondary" | "quiet";

type FinderLinkProps = Omit<ComponentProps<typeof Link>, "className" | "children"> & {
  variant?: FinderLinkVariant;
  className?: string;
  children: ReactNode;
};

/* The locked button voice — Archivo 800, 14px, +0.06em, uppercase — on a link
   that is allowed to wrap. The Button primitive is a fixed 48px, no-wrap
   control, which is right for "Find tires" and wrong for "See the 42 winter
   tires, from $119.95" on a 360px phone, where it would be clipped. */
const LOUD_TYPE = "font-display text-small font-extrabold uppercase tracking-[0.06em]";

function Arrow() {
  return (
    <svg viewBox="0 0 16 12" aria-hidden="true" className="h-s-3 w-s-4 shrink-0">
      <path d="M0 6h14M9 1l5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}

/**
 * A call-to-action link for the finder and the chooser.
 *
 * Same shell-and-inner split as Button and Chip: the chamfer is clip-path, and
 * clip-path cuts away an element's own focus outline, so the unclipped <a> is
 * what takes focus and carries the 2px Torch ring, and the chamfered span
 * inside it does the painting.
 */
export function FinderLink({ variant = "secondary", className, children, ...rest }: FinderLinkProps) {
  if (variant === "quiet") {
    return (
      <Link
        {...rest}
        className={cn(
          "inline-flex min-h-s-7 max-w-full items-center gap-s-2 text-body font-semibold text-chrome underline decoration-steel underline-offset-4 hover:decoration-chrome",
          className,
        )}
      >
        <span>{children}</span>
        <Arrow />
      </Link>
    );
  }

  const inner = cn(
    "flex w-full items-center justify-between gap-s-4 px-s-5 py-s-3 text-left motion-safe:transition-colors",
    LOUD_TYPE,
  );

  return (
    <Link {...rest} className={cn("group flex max-w-full no-underline", className)}>
      {variant === "primary" ? (
        <span className={cn(inner, "min-h-s-7 chamfer-9 bg-torch text-void group-hover:bg-torch-dark")}>
          <span>{children}</span>
          <Arrow />
        </span>
      ) : (
        /* A border cannot follow a clip-path, so the hairline is a 1px-padded
           wrapper one chamfer step larger, exactly as the secondary Button. */
        <span className="flex min-h-s-7 w-full chamfer-10 bg-edge p-px motion-safe:transition-colors group-hover:bg-steel">
          <span className={cn(inner, "chamfer-9 bg-void text-chrome group-hover:bg-panel")}>
            <span>{children}</span>
            <Arrow />
          </span>
        </span>
      )}
    </Link>
  );
}
