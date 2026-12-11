import type { ReactNode } from "react";

import { Kinetic } from "@/components/motion/Kinetic";
import { Rule } from "@/components/ui";
import { cn } from "@/lib/cn";

/** The 1400px measure with the locked 48/16px page gutter. */
export function Container({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("mx-auto w-full max-w-[1400px] px-s-4 lg:px-s-7", className)}>
      {children}
    </div>
  );
}

/**
 * The page-header pattern from the brand board: mono eyebrow in Torch, display
 * H1, a Barlow lede capped at 64ch, and one accent rule.
 *
 * `compact` is for pages where the header must not push the content below the
 * fold on a phone — the catalogue, where the tires are the point. It keeps
 * every part of the pattern, the accent rule included, but steps the title
 * down to the heading size below `sm`, clamps a runaway lede and tightens the
 * vertical rhythm. Without it the header renders exactly as it always has.
 */
export function PageHeader({
  eyebrow,
  title,
  lede,
  detail,
  aside,
  compact = false,
  className,
}: {
  eyebrow: string;
  title: ReactNode;
  lede?: ReactNode;
  /** A smaller second line under the lede: a season, a caveat, a note. */
  detail?: ReactNode;
  aside?: ReactNode;
  compact?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "border-b border-edge",
        compact ? "pt-s-5 pb-s-4 sm:pt-s-6 sm:pb-s-5 lg:pt-s-7" : "pt-s-7 pb-s-6 lg:pt-s-8",
        className,
      )}
    >
      <div
        className={cn(
          "grid lg:grid-cols-[minmax(0,1.55fr)_minmax(260px,1fr)] lg:items-end lg:gap-s-7",
          compact ? "gap-s-3 sm:gap-s-5" : "gap-s-5",
        )}
      >
        <div>
          <Kinetic mode="chars" as="p" text={eyebrow} className="font-mono text-mono-label text-torch uppercase" />
          {typeof title === "string" ? (
            <Kinetic
              mode="words"
              as="h1"
              text={title}
              delay={100}
              className={cn(
                "font-display text-chrome",
                compact ? "mt-s-2 text-heading sm:mt-s-3 sm:text-display-l" : "mt-s-3 text-display-l",
              )}
            />
          ) : (
            <h1
              className={cn(
                "rise font-display text-chrome",
                compact ? "mt-s-2 text-heading sm:mt-s-3 sm:text-display-l" : "mt-s-3 text-display-l",
              )}
            >
              {title}
            </h1>
          )}
          {lede ? (
            <p
              className={cn(
                "rise max-w-[64ch] text-body text-steel [--k-delay:320ms]",
                /* Clamped, not hidden: on the catalogue the lede is the plain
                   explanation of the category, which is the one thing a
                   non-expert needs. Five lines covers every category summary;
                   the clamp only catches something far longer. */
                compact ? "mt-s-2 line-clamp-5 sm:mt-s-4 sm:line-clamp-none" : "mt-s-4",
              )}
            >
              {lede}
            </p>
          ) : null}
          {detail ? (
            <p className={cn("max-w-[64ch] text-small text-steel", compact ? "mt-s-2" : "mt-s-3")}>
              {detail}
            </p>
          ) : null}
          <Rule kind="accent" className={compact ? "mt-s-3 sm:mt-s-5" : "mt-s-5"} />
        </div>
        {aside ? <div className="lg:pb-s-2">{aside}</div> : null}
      </div>
    </div>
  );
}

/** A numbered section header, the board's `52px / 1fr` two-column pattern. */
export function SectionHeader({
  index,
  title,
  description,
  action,
}: {
  index: string;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div data-rv-block className="line-draw grid grid-cols-[40px_minmax(0,1fr)] gap-s-4 border-t border-edge pt-s-4 lg:grid-cols-[52px_minmax(0,1fr)]">
      <Kinetic mode="chars" text={index} className="pt-[7px] font-mono text-[12px] tracking-[0.08em] text-torch" />
      <div className="flex flex-wrap items-end justify-between gap-s-4">
        <div>
          {typeof title === "string" ? (
            <Kinetic mode="words" as="h2" text={title} className="font-display text-heading text-chrome" />
          ) : (
            <h2 className="font-display text-heading text-chrome">{title}</h2>
          )}
          {description ? (
            <p className="mt-s-2 max-w-[64ch] text-body text-steel">{description}</p>
          ) : null}
        </div>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
    </div>
  );
}
