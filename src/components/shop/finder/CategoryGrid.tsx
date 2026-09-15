import Link from "next/link";
import { useId } from "react";

import { cn } from "@/lib/cn";
import { formatCents } from "@/lib/money";

import type { CategorySummary } from "../category-summaries";
import { TreadGlyph } from "../TreadGlyph";

import { plural } from "./copy";

/**
 * The six tire categories as tiles a non-expert can choose from: what it is
 * called, what it is for in four words, a readable sentence about who it suits,
 * and what we actually have on the shelf.
 *
 * Deliberately NOT a client component and deliberately not async — the
 * client-side TireFinder renders it, and server pages can render it too. The
 * only hook is useId, which React supports on both sides.
 *
 * Whole-tile link, done accessibly:
 * - The link is the category name inside a real heading, so its accessible
 *   name is "Winter", not forty words. Its ::after is stretched over the tile,
 *   so a tap anywhere on the tile follows it.
 * - The tagline and the stock line are attached with aria-describedby, so
 *   tabbing through the tiles still hears what each one is for.
 * - The tile is chamfer-14, and clip-path clips the focus outline of anything
 *   inside it at the clip edge. So the ring is drawn by the unclipped <li>
 *   around it, only while the link inside has keyboard focus, and the tile
 *   itself also changes its hairline and fill — a focus state that is not an
 *   outline at all.
 * - Both of those need :has(), so the link only gives up its own ring where
 *   :has() is supported. An older browser keeps the ring on the link text.
 * - Hover and focus key off a named group (group/tile), so a "group" class
 *   further up the page cannot light every tile at once.
 */

export type CategoryGridProps = {
  categories: CategorySummary[];
  /** The category being shown on this page, if any. Gets aria-current and a visible marker. */
  activeSlug?: string | null;
  /** Level of each tile's heading. */
  headingLevel?: 2 | 3 | 4;
  /** Tighter padding, and the summary sentence hidden on phones. */
  compact?: boolean;
  className?: string;
};

function Snowflake({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={className}>
      <g fill="none" stroke="currentColor" strokeWidth="1.3">
        <path d="M8 1v14M1.9 4.5l12.2 7M1.9 11.5l12.2-7" />
        <path d="M6 1.9 8 3.6l2-1.7M6 14.1l2-1.7 2 1.7" />
        <path d="M1.3 7l2.6-.4-.9-2.5M14.7 9l-2.6.4.9 2.5" />
        <path d="M3 11.9l.9-2.5-2.6-.4M13 4.1l-.9 2.5 2.6.4" />
      </g>
    </svg>
  );
}

/**
 * Leads with every tire we list in the category, because that is what
 * /tires?category= shows (out-of-stock tires included) and what the chooser's
 * "See the 42 winter tires" counts. The shelf count follows only when it is
 * a different number.
 */
function stockLine(inStock: number, total: number): string {
  if (total === 0) return "None in stock today";
  if (inStock >= total) return `${total} in stock`;
  const listed = `${total} ${plural(total, "tire")}`;
  return inStock === 0 ? `${listed}, none in stock today` : `${listed}, ${inStock} in stock`;
}

export function CategoryGrid({
  categories,
  activeSlug = null,
  headingLevel = 3,
  compact = false,
  className,
}: CategoryGridProps) {
  const baseId = useId();

  if (categories.length === 0) return null;

  const Heading = `h${headingLevel}` as "h2" | "h3" | "h4";

  return (
    <div className={cn("@container", className)}>
      <ul role="list" className="grid gap-s-4 @xl:grid-cols-2 @4xl:grid-cols-3">
        {categories.map((category) => {
          const active = category.slug === activeSlug;
          const taglineId = `${baseId}-${category.slug}-tagline`;
          const stockId = `${baseId}-${category.slug}-stock`;
          const snowId = `${baseId}-${category.slug}-snow`;
          const hasSnow = category.severeSnow > 0;

          return (
            <li
              key={category.slug}
              className="group/tile flex has-[a:focus-visible]:outline-2 has-[a:focus-visible]:outline-offset-2 has-[a:focus-visible]:outline-torch"
            >
              <div
                className={cn(
                  "relative flex w-full border bg-panel chamfer-14 motion-safe:transition-colors",
                  active ? "border-torch" : "border-edge group-hover/tile:border-steel",
                  "group-has-[a:focus-visible]/tile:border-chrome group-has-[a:focus-visible]/tile:bg-panel-2",
                )}
              >
                <TreadGlyph
                  pattern={category.pattern}
                  className={cn(
                    "shrink-0 self-stretch border-r border-edge",
                    compact ? "w-s-6" : "w-s-7",
                  )}
                />

                <div
                  className={cn(
                    "flex min-w-0 flex-1 flex-col gap-s-2",
                    compact ? "p-s-4" : "p-s-5",
                  )}
                >
                  {active ? (
                    /* aria-current already tells a screen reader; this is the
                       same fact for everyone else, in words and a shape. */
                    <p
                      aria-hidden="true"
                      className="flex items-center gap-s-2 font-mono text-mono-label text-chrome uppercase"
                    >
                      <span className="size-s-2 shrink-0 bg-torch" />
                      Showing now
                    </p>
                  ) : null}

                  <Heading className="font-display text-subhead text-chrome uppercase">
                    <Link
                      href={category.href}
                      aria-current={active ? "page" : undefined}
                      aria-describedby={cn(taglineId, stockId, hasSnow && snowId)}
                      className="after:absolute after:inset-0 after:content-[''] supports-[selector(:has(*))]:focus-visible:outline-hidden"
                    >
                      {category.label}
                    </Link>
                  </Heading>

                  <p id={taglineId} className="text-body text-chrome">
                    {category.tagline}
                  </p>

                  <p
                    className={cn(
                      "text-steel",
                      compact ? "hidden text-small sm:block" : "text-body",
                    )}
                  >
                    {category.summary}
                  </p>

                  <div className="mt-auto flex flex-col gap-s-1 pt-s-2">
                    <p id={stockId} className="font-mono text-small text-chrome">
                      {stockLine(category.inStock, category.total)}
                      {category.fromCents != null ? (
                        <>
                          <span aria-hidden="true"> · </span>
                          <span className="sr-only">, </span>
                          from {formatCents(category.fromCents)} each
                        </>
                      ) : null}
                    </p>

                    {hasSnow ? (
                      <p id={snowId} className="flex items-center gap-s-2 text-small text-steel">
                        <Snowflake className="size-s-4 shrink-0 text-chrome" />
                        {category.severeSnow >= category.total ? (
                          <span>All winter-rated, with the snowflake symbol</span>
                        ) : (
                          <span>
                            <span className="font-mono">{category.severeSnow}</span> of{" "}
                            <span className="font-mono">{category.total}</span> winter-rated, with
                            the snowflake symbol
                          </span>
                        )}
                      </p>
                    ) : null}
                  </div>
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export default CategoryGrid;
