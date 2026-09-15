import Link from "next/link";
import type { ReactNode } from "react";

import { Rule } from "@/components/ui";
import { cn } from "@/lib/cn";

import { ActiveFilters, countActiveFilters } from "./ActiveFilters";
import {
  buildQuery,
  toggleValue,
  type CatalogueParams,
  type CatalogueResult,
  type FacetOption,
} from "./catalogue";

/**
 * Every filter is a real search param and every control is an ordinary link,
 * so the back button is correct, a filtered view is shareable, and the whole
 * rail works before any JavaScript has loaded.
 *
 * Two presentations of the same controls: `rail` is the sticky card beside the
 * results from lg up; `sheet` is the bare list that FilterSheet opens on
 * phones and tablets, where the chips for filters in use sit on top because
 * the page behind is covered.
 */

const BASE = "/tires";

/** The inline rail's heading. FilterSheet sends focus here if a wide window hides its button. */
export const RAIL_HEADING_ID = "catalogue-filters-heading";

type Variant = "rail" | "sheet";

function href(params: CatalogueParams, overrides: Partial<CatalogueParams>): string {
  // Any change of filter resets the pager: page 3 of a different result set is
  // never what the shopper meant.
  return `${BASE}${buildQuery(params, { ...overrides, page: 1 })}`;
}

function Check() {
  return (
    <svg viewBox="0 0 12 12" aria-hidden="true" className="h-[10px] w-[10px] shrink-0">
      <path d="M1.5 6.5 4.5 9.5 10.5 2.5" fill="none" stroke="currentColor" strokeWidth="2" />
    </svg>
  );
}

function OptionLink({
  option,
  target,
  mono = false,
}: {
  option: FacetOption<string | number>;
  target: string;
  /** Sizes and prices are specs, set in mono. Words stay in Barlow. */
  mono?: boolean;
}) {
  const empty = option.count === 0 && !option.active;
  return (
    <li className="flex min-w-0">
      {/* Unclipped link, chamfered inner: clip-path would cut the focus ring. */}
      <Link href={target} className="group flex w-full min-w-0">
        <span
          className={cn(
            "flex min-h-[44px] w-full min-w-0 items-center justify-between gap-s-2 border px-s-2 chamfer-8 transition-colors motion-reduce:transition-none lg:pointer-fine:min-h-[32px]",
            option.active
              ? "border-torch bg-torch text-void"
              : cn(
                  "border-edge group-hover:border-steel group-hover:bg-panel-2",
                  empty ? "text-steel" : "text-chrome",
                ),
          )}
        >
          <span className="flex min-w-0 items-center gap-s-1">
            {/* Not colour alone: the chosen option also carries a tick. */}
            {option.active ? <Check /> : null}
            <span
              className={cn(
                "truncate",
                mono ? "font-mono text-[12px] leading-[16px]" : "text-small",
                option.active && "font-semibold",
              )}
            >
              {option.label}
            </span>
          </span>
          <span
            className={cn(
              "shrink-0 font-mono text-[12px] leading-[16px]",
              option.active ? "text-void" : "text-steel",
            )}
          >
            <span className="sr-only">, </span>
            {option.count}
            <span className="sr-only">
              {option.count === 1 ? " tire" : " tires"}
              {option.active ? ", selected" : ""}
            </span>
          </span>
        </span>
      </Link>
    </li>
  );
}

function Group({
  title,
  hint,
  dense = false,
  variant,
  children,
}: {
  title: string;
  hint?: ReactNode;
  /** Short numeric options (rim, width, aspect) that sit several to a row. */
  dense?: boolean;
  variant: Variant;
  children: ReactNode;
}) {
  const columns =
    variant === "sheet"
      ? dense
        ? "grid-cols-3"
        : "grid-cols-2"
      : dense
        ? "grid-cols-2"
        : "grid-cols-1";
  return (
    <section className="flex flex-col gap-s-2">
      <h3 className="font-mono text-mono-label text-steel uppercase">{title}</h3>
      {hint ? <p className="text-small text-steel">{hint}</p> : null}
      <ul className={cn("grid gap-s-2", columns)}>{children}</ul>
    </section>
  );
}

export function FilterRail({
  result,
  variant = "rail",
  idPrefix = "",
}: {
  result: CatalogueResult;
  variant?: Variant;
  /** The rail can be on the page twice (inline and in the sheet); ids must not collide. */
  idPrefix?: string;
}) {
  const { params, facets } = result;
  const activeCount = countActiveFilters(params);
  const searchId = `${idPrefix}catalogue-search`;
  const hintId = `${idPrefix}catalogue-search-hint`;
  const headingId = `${idPrefix}${RAIL_HEADING_ID}`;

  const controls = (
    <>
      <form action={BASE} method="get" role="search" className="flex flex-col gap-s-2">
        <label htmlFor={searchId} className="font-mono text-mono-label text-steel uppercase">
          Search
        </label>
        {/* Every other active filter rides along as a hidden field so a
            search narrows the current view instead of resetting it. */}
        {params.categories.map((value) => (
          <input key={`c-${value}`} type="hidden" name="category" value={value} />
        ))}
        {params.brandSlugs.map((value) => (
          <input key={`b-${value}`} type="hidden" name="brand" value={value} />
        ))}
        {params.rims.map((value) => (
          <input key={`r-${value}`} type="hidden" name="rim" value={value} />
        ))}
        {params.widths.map((value) => (
          <input key={`w-${value}`} type="hidden" name="width" value={value} />
        ))}
        {params.aspects.map((value) => (
          <input key={`a-${value}`} type="hidden" name="aspect" value={value} />
        ))}
        {params.price ? <input type="hidden" name="price" value={params.price} /> : null}
        {params.severeSnow ? <input type="hidden" name="snow" value="1" /> : null}
        {params.inStock ? <input type="hidden" name="stock" value="1" /> : null}
        {params.size ? <input type="hidden" name="size" value={params.size} /> : null}
        {params.sort !== "popular" ? <input type="hidden" name="sort" value={params.sort} /> : null}
        <div className="flex gap-s-2">
          <span className="min-w-0 flex-1 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-torch">
            <span className="flex h-[44px] w-full items-center border border-edge bg-void chamfer-8 focus-within:border-steel lg:pointer-fine:h-[38px]">
              <input
                /* Keyed on the term so removing the search chip also empties
                   the box — defaultValue only applies on mount. */
                key={params.q ?? ""}
                id={searchId}
                name="q"
                type="search"
                defaultValue={params.q ?? ""}
                aria-describedby={hintId}
                /* 16px on touch layouts: anything smaller makes iOS zoom the page on focus. */
                className="h-full w-full bg-transparent px-s-3 font-body text-body text-chrome outline-none lg:pointer-fine:text-small"
              />
            </span>
          </span>
          <button type="submit" className="group inline-flex shrink-0 cursor-pointer">
            <span className="inline-flex h-[44px] items-center border border-edge bg-void px-s-4 chamfer-8 font-display text-[12px] leading-none font-extrabold tracking-[0.06em] text-chrome uppercase transition-colors group-hover:border-steel group-hover:bg-panel-2 motion-reduce:transition-none lg:pointer-fine:h-[38px]">
              Search
            </span>
          </button>
        </div>
        <p id={hintId} className="text-small text-steel">
          A name, a brand, or a size like <span className="font-mono">225/65R17</span>.
        </p>
      </form>

      <Rule />

      <Group variant={variant} title="Combine types" hint="Pick more than one to see them together.">
        {facets.categories.map((option) => (
          <OptionLink
            key={option.value}
            option={option}
            target={href(params, { categories: toggleValue(params.categories, option.value) })}
          />
        ))}
      </Group>

      <Group variant={variant} title="Only show">
        <OptionLink
          option={{
            value: "snow",
            label: "Winter-rated",
            count: facets.severeSnowCount,
            active: params.severeSnow,
          }}
          target={href(params, { severeSnow: !params.severeSnow })}
        />
        <OptionLink
          option={{
            value: "stock",
            label: "In stock",
            count: facets.inStockCount,
            active: params.inStock,
          }}
          target={href(params, { inStock: !params.inStock })}
        />
      </Group>

      <Group variant={variant} title="Brand">
        {facets.brandSlugs.map((option) => (
          <OptionLink
            key={option.value}
            option={option}
            target={href(params, { brandSlugs: toggleValue(params.brandSlugs, option.value) })}
          />
        ))}
      </Group>

      <Group variant={variant} title="Wheel size, inches" dense>
        {facets.rims.map((option) => (
          <OptionLink
            key={option.value}
            option={option}
            mono
            target={href(params, { rims: toggleValue(params.rims, option.value) })}
          />
        ))}
      </Group>

      <Group variant={variant} title="Width, mm" dense>
        {facets.widths.map((option) => (
          <OptionLink
            key={option.value}
            option={option}
            mono
            target={href(params, { widths: toggleValue(params.widths, option.value) })}
          />
        ))}
      </Group>

      <Group variant={variant} title="Sidewall, % of width" dense>
        {facets.aspects.map((option) => (
          <OptionLink
            key={option.value}
            option={option}
            mono
            target={href(params, { aspects: toggleValue(params.aspects, option.value) })}
          />
        ))}
      </Group>

      <Group variant={variant} title="Price per tire">
        {facets.prices.map((option) => (
          <OptionLink
            key={option.value}
            option={option}
            mono
            target={href(params, {
              price:
                params.price === option.value ? null : (option.value as CatalogueParams["price"]),
            })}
          />
        ))}
      </Group>
    </>
  );

  if (variant === "sheet") {
    return (
      <div className="flex flex-col gap-s-5">
        <ActiveFilters result={result} />
        {controls}
      </div>
    );
  }

  return (
    <section
      aria-labelledby={headingId}
      /* Sticky, and scrollable inside itself: a rail taller than the window
         would otherwise hide its last groups until the results ran out. */
      className="flex flex-col gap-s-5 border border-edge bg-panel p-s-5 chamfer-14 lg:sticky lg:top-[88px] lg:max-h-[calc(100dvh-112px)] lg:overflow-y-auto lg:overscroll-contain"
    >
      {/* tabIndex -1: somewhere for FilterSheet to put focus, never a tab stop. */}
      <h2
        id={headingId}
        tabIndex={-1}
        className="font-mono text-mono-label text-chrome uppercase outline-none"
      >
        Filters
        {activeCount > 0 ? (
          <span className="text-steel">
            {" · "}
            <span className="font-mono">{activeCount}</span> in use
          </span>
        ) : null}
      </h2>
      {controls}
    </section>
  );
}

export default FilterRail;
