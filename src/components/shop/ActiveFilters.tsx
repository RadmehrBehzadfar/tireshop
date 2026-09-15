import Link from "next/link";
import type { ReactNode } from "react";

import { cn } from "@/lib/cn";

import {
  buildQuery,
  PRICE_BANDS,
  type CatalogueParams,
  type CatalogueResult,
  type FacetOption,
} from "./catalogue";
import { categoryInfo } from "./categories";
import { ScrollRow } from "./FilterSheet";

/**
 * What the shopper has narrowed the catalogue to, one removable chip per
 * filter. Every chip is an ordinary link to the same view minus that one
 * filter, so it works before JavaScript loads and the back button undoes it.
 */

const BASE = "/tires";

function without(params: CatalogueParams, overrides: Partial<CatalogueParams>): string {
  // A changed result set always starts again at page 1.
  return `${BASE}${buildQuery(params, { ...overrides, page: 1 })}`;
}

/** How many filters are set. Sort and page are views of a result, not filters. */
export function countActiveFilters(params: CatalogueParams): number {
  return (
    params.categories.length +
    params.brandSlugs.length +
    params.rims.length +
    params.widths.length +
    params.aspects.length +
    (params.price ? 1 : 0) +
    (params.severeSnow ? 1 : 0) +
    (params.inStock ? 1 : 0) +
    (params.size ? 1 : 0) +
    (params.q ? 1 : 0)
  );
}

/** Every filter off, the chosen sort kept. */
export function clearFiltersHref(params: CatalogueParams): string {
  return without(params, {
    categories: [],
    brandSlugs: [],
    rims: [],
    widths: [],
    aspects: [],
    price: null,
    severeSnow: false,
    inStock: false,
    size: null,
    q: null,
  });
}

function Mono({ children }: { children: ReactNode }) {
  return <span className="font-mono">{children}</span>;
}

type Removable = {
  key: string;
  label: ReactNode;
  /** The same filter in plain words, for the results announcement. */
  text: string;
  href: string;
};

/** A facet's display name, or null when all it has is the raw slug from the URL. */
function knownName(options: FacetOption<string>[], value: string): string | null {
  const label = options.find((option) => option.value === value)?.label;
  return label != null && label !== value ? label : null;
}

/** "Under $150" -> "under $150", for use mid-sentence. "$150 – $250" is left alone. */
function lowerFirst(text: string): string {
  return text.replace(/^[A-Z](?=[a-z])/, (letter) => letter.toLowerCase());
}

function removables({ params, facets }: CatalogueResult): Removable[] {
  const items: Removable[] = [];

  for (const value of params.categories) {
    const name = categoryInfo(value)?.label ?? knownName(facets.categories, value);
    items.push({
      key: `category-${value}`,
      // A slug nobody recognises, from a hand-edited URL, still reads as a filter.
      label: name ?? `Type: ${value}`,
      text: name ?? `type ${value}`,
      href: without(params, { categories: params.categories.filter((entry) => entry !== value) }),
    });
  }

  for (const value of params.brandSlugs) {
    const name = knownName(facets.brandSlugs, value);
    items.push({
      key: `brand-${value}`,
      label: name ?? `Brand: ${value}`,
      text: `brand ${name ?? value}`,
      href: without(params, { brandSlugs: params.brandSlugs.filter((entry) => entry !== value) }),
    });
  }

  for (const value of params.rims) {
    items.push({
      key: `rim-${value}`,
      label: (
        <>
          <Mono>{value}</Mono>-inch wheel
        </>
      ),
      text: `${value}-inch wheel`,
      href: without(params, { rims: params.rims.filter((entry) => entry !== value) }),
    });
  }

  for (const value of params.widths) {
    items.push({
      key: `width-${value}`,
      label: (
        <>
          <Mono>{value}</Mono> mm wide
        </>
      ),
      text: `${value} mm wide`,
      href: without(params, { widths: params.widths.filter((entry) => entry !== value) }),
    });
  }

  for (const value of params.aspects) {
    items.push({
      key: `aspect-${value}`,
      label: (
        <>
          Sidewall <Mono>{value}%</Mono>
        </>
      ),
      text: `sidewall ${value}%`,
      href: without(params, { aspects: params.aspects.filter((entry) => entry !== value) }),
    });
  }

  if (params.price) {
    const band = PRICE_BANDS.find((entry) => entry.key === params.price);
    const priceLabel: string = band?.label ?? params.price;
    items.push({
      key: "price",
      label: (
        <>
          <Mono>{priceLabel}</Mono> a tire
        </>
      ),
      text: `${lowerFirst(priceLabel).replace(/ – /, " to ")} a tire`,
      href: without(params, { price: null }),
    });
  }

  if (params.severeSnow) {
    items.push({
      key: "snow",
      label: "Winter-rated",
      text: "winter-rated",
      href: without(params, { severeSnow: false }),
    });
  }

  if (params.inStock) {
    items.push({
      key: "stock",
      label: "In stock",
      text: "in stock",
      href: without(params, { inStock: false }),
    });
  }

  if (params.size) {
    items.push({
      key: "size",
      label: (
        <>
          Size <Mono>{params.size}</Mono>
        </>
      ),
      text: `size ${params.size}`,
      href: without(params, { size: null }),
    });
  }

  if (params.q) {
    items.push({
      key: "q",
      label: <>Search &ldquo;{params.q}&rdquo;</>,
      text: `search “${params.q}”`,
      href: without(params, { q: null }),
    });
  }

  return items;
}

/**
 * The filters in use as plain words — "Performance, brand Kestrel, in stock" —
 * or null when there are none. Built from the same list as the chips, so the
 * results announcement names exactly what the chips show.
 */
export function describeActiveFilters(result: CatalogueResult): string | null {
  const text = removables(result)
    .map((item) => item.text)
    .join(", ");
  return text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}` : null;
}

export function ActiveFilters({
  result,
  className,
}: {
  result: CatalogueResult;
  className?: string;
}) {
  const items = removables(result);
  if (items.length === 0) return null;

  return (
    <div className={cn("flex items-center gap-x-s-3 gap-y-s-2 sm:flex-wrap", className)}>
      {/* Below sm the chips are one row that scrolls sideways, so seven filters
          cost one line above the results instead of four. Clear all sits
          outside the scrolling part, so it never scrolls away. From sm up the
          chips wrap as before. */}
      <div className="relative min-w-0 flex-1 sm:flex-initial">
        {/* The padding leaves room for the focus ring, which overflow would
            otherwise clip, and the negative margin keeps the chips on the
            gutter. The end padding is where the fade sits. revealFocus and the
            scroll padding bring a chip that takes keyboard focus whole into
            view, clear of the fade, ring and all. `relative` makes this the
            containing block of the chips' absolutely positioned sr-only text;
            without it that text escapes the scroll and widens the whole page. */}
        <ScrollRow
          revealFocus
          className="relative -my-s-1 -ml-s-1 scroll-pr-s-7 scroll-pl-s-1 overflow-x-auto py-s-1 pr-s-6 pl-s-1 [scrollbar-width:thin] sm:m-0 sm:overflow-visible sm:p-0"
        >
          {/* w-max: the list is as wide as its chips, so the row's end padding
              lands after the last chip instead of the last chip sitting under the fade. */}
          <ul
            aria-label="Filters in use"
            className="flex w-max items-center gap-s-2 sm:w-auto sm:flex-wrap"
          >
            {items.map((item) => (
              <li key={item.key} className="flex max-w-full">
                {/* Unclipped link, chamfered inner: clip-path would cut the focus ring. */}
                <Link href={item.href} className="group flex max-w-full">
                  <span className="flex min-h-[44px] max-w-full items-center gap-s-2 border border-edge bg-panel pr-s-3 pl-s-3 chamfer-8 text-small text-chrome transition-colors group-hover:border-steel group-hover:bg-panel-2 motion-reduce:transition-none lg:pointer-fine:min-h-[36px]">
                    <span className="sr-only">Remove </span>
                    <span className="min-w-0 truncate">{item.label}</span>
                    <span className="sr-only"> filter</span>
                    <svg
                      viewBox="0 0 12 12"
                      aria-hidden="true"
                      className="h-[10px] w-[10px] shrink-0 text-steel group-hover:text-chrome"
                    >
                      <path d="M2 2 10 10M10 2 2 10" stroke="currentColor" strokeWidth="1.6" />
                    </svg>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </ScrollRow>
        {/* "There is more this way." Over the row's end padding, so it never hides a chip. */}
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 right-0 w-s-6 bg-linear-to-l from-void to-transparent sm:hidden"
        />
      </div>
      <Link
        href={clearFiltersHref(result.params)}
        className="inline-flex min-h-[44px] shrink-0 items-center px-s-1 text-small font-semibold text-steel underline underline-offset-4 transition-colors hover:text-chrome motion-reduce:transition-none lg:pointer-fine:min-h-[36px]"
      >
        Clear all<span className="sr-only"> filters</span>
      </Link>
    </div>
  );
}

export default ActiveFilters;
