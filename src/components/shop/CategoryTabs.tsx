import Link from "next/link";
import { ViewTransition } from "react";

import { cn } from "@/lib/cn";

import { buildQuery, type CatalogueResult } from "./catalogue";
import { CATEGORIES } from "./categories";
import { ScrollRow } from "./FilterSheet";

/**
 * The six categories as plain links, always on screen, above the results.
 *
 * Choosing one REPLACES the category filter with just that one — the simple
 * mental model, one type at a time — and keeps every other filter. "All tires"
 * clears it. The rail's "Combine types" group is still there for anyone who
 * wants two at once.
 *
 * Each tab carries its tagline, because a label alone does not tell anyone
 * who is not a tire person all-weather from all-season.
 */

const BASE = "/tires";

type Tab = {
  key: string;
  label: string;
  tagline: string;
  count: number;
  href: string;
  active: boolean;
};

export function CategoryTabs({
  result,
  className,
}: {
  result: CatalogueResult;
  className?: string;
}) {
  const { params, facets } = result;

  // Facet counts skip the category dimension, so each is "what you get if you
  // pick this", with every other filter still applied.
  const counts = new Map(facets.categories.map((option) => [option.value, option.count]));
  const allCount = facets.categories.reduce((sum, option) => sum + option.count, 0);
  const single = params.categories.length === 1 ? params.categories[0] : null;

  const tabs: Tab[] = [
    {
      key: "all",
      label: "All tires",
      tagline: "Every type we stock",
      count: allCount,
      href: `${BASE}${buildQuery(params, { categories: [], page: 1 })}`,
      active: params.categories.length === 0,
    },
    ...CATEGORIES.map((category) => ({
      key: category.slug,
      label: category.label,
      tagline: category.tagline,
      count: counts.get(category.slug) ?? 0,
      href: `${BASE}${buildQuery(params, { categories: [category.slug], page: 1 })}`,
      active: single === category.slug,
    })),
  ];

  const activeKey = tabs.find((tab) => tab.active)?.key ?? "none";

  return (
    <nav aria-label="Tire categories" className={cn("relative -mx-s-4 lg:-mx-s-7 xl:mx-0", className)}>
      {/* One row that never wraps. It bleeds to the screen edge so the next tab
          visibly runs off it; the padding leaves room for the focus ring,
          which overflow would otherwise clip. From xl all seven fit.
          revealFocus scrolls a keyboard-focused tab fully into view, so a tab
          half off the edge never takes focus with its ring cut off. The end
          padding (48px) is wider than the fade (32px) plus the ring, so even the
          last tab can scroll clear of the fade. */}
      <ScrollRow
        watch={activeKey}
        revealFocus
        className="snap-x snap-proximity overflow-x-auto py-s-1 pr-s-7 pl-s-4 scroll-pr-s-7 scroll-pl-s-4 [scrollbar-width:thin] lg:pr-s-8 lg:pl-s-7 lg:scroll-pr-s-8 lg:scroll-pl-s-7 xl:overflow-visible xl:p-0"
      >
        {/* w-max: the list is as wide as its tabs, so the row's end padding
            lands after the last tab instead of the last tab sitting under the fade. */}
        <ul className="flex w-max gap-s-2 xl:grid xl:w-auto xl:grid-cols-7">
          {tabs.map((tab) => (
            <li key={tab.key} className="flex w-[152px] shrink-0 snap-start xl:w-auto">
              {/* 152px: wide enough that no tagline runs past two lines, narrow
                  enough that "All tires" and Winter both fit on a 360px phone
                  with the next tab visibly peeking in. */}
              {/* Unclipped link, chamfered inner: clip-path would cut the focus ring. */}
              <Link
                href={tab.href}
                aria-current={tab.active ? "page" : undefined}
                className="group flex w-full"
              >
                <span
                  className={cn(
                    "relative flex w-full flex-col gap-s-1 border px-s-3 pt-s-2 pb-s-3 chamfer-8 transition-colors motion-reduce:transition-none",
                    tab.active
                      ? "border-steel bg-panel-2"
                      : "border-edge bg-void group-hover:border-steel group-hover:bg-panel",
                  )}
                >
                  <span className="flex items-baseline justify-between gap-s-2">
                    <span className="text-body font-semibold text-chrome">{tab.label}</span>
                    <span
                      className={cn(
                        "shrink-0 font-mono text-small",
                        tab.active ? "text-chrome" : "text-steel",
                      )}
                    >
                      <span className="sr-only">, </span>
                      {tab.count}
                      <span className="sr-only">{tab.count === 1 ? " tire, " : " tires, "}</span>
                    </span>
                  </span>
                  <span className="text-small text-steel">{tab.tagline}</span>
                  {/* The non-colour marker: a bar that only the current tab has,
                      like the underline under the current page in the header. */}
                  {tab.active ? (
                    <ViewTransition name="category-tab-bar" share="tab-glide" default="none">
                      <span
                        aria-hidden="true"
                        className="absolute right-s-3 bottom-0 left-s-3 h-[2px] bg-torch"
                      />
                    </ViewTransition>
                  ) : null}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </ScrollRow>
      {/* The fade over the page gutter says "there is more this way". It sits
          over the row's end padding, so nothing is ever hidden under it. */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 right-0 w-s-6 bg-linear-to-l from-void to-transparent lg:w-s-7 xl:hidden"
      />
    </nav>
  );
}

export default CategoryTabs;
