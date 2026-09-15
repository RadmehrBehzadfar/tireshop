import Link from "next/link";
import type { ReactNode } from "react";

import { cn } from "@/lib/cn";

import { describeActiveFilters } from "./ActiveFilters";
import { buildQuery, PAGE_SIZE, SORTS, type CatalogueResult } from "./catalogue";
import { ResultsAnnouncer, ScrollRow } from "./FilterSheet";

const BASE = "/tires";

function Check() {
  return (
    <svg viewBox="0 0 12 12" aria-hidden="true" className="h-[10px] w-[10px] shrink-0">
      <path d="M1.5 6.5 4.5 9.5 10.5 2.5" fill="none" stroke="currentColor" strokeWidth="2" />
    </svg>
  );
}

/**
 * The count, the Filters button (phones and tablets) and the sort options.
 *
 * Sort stays a row of links rather than a select that navigates on change —
 * that pattern moves a keyboard user to a new page the moment they arrow
 * through the options, which fails WCAG 3.2.2. On a phone the row scrolls
 * sideways instead of wrapping onto a second line above the results.
 *
 * It also carries the catalogue's one results announcement. The toolbar is on
 * every view, empty or not, in the same place, so a change of query updates
 * the announcer instead of mounting a new one.
 */
export function CatalogueToolbar({
  result,
  filters,
}: {
  result: CatalogueResult;
  /** The Filters sheet trigger. Shown beside the count below lg. */
  filters?: ReactNode;
}) {
  const { params, total, page, pageCount } = result;
  const first = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const last = Math.min(page * PAGE_SIZE, total);
  const sortLabel = SORTS.find((sort) => sort.key === params.sort)?.label ?? SORTS[0].label;

  // Count, filters, sort: enough that two different views never read the same.
  const filterWords = describeActiveFilters(result);
  const announcement = [
    total === 0
      ? "No tires match."
      : `${total} ${total === 1 ? "tire" : "tires"}${pageCount > 1 ? `, showing ${first} to ${last}` : ""}.`,
    filterWords ? `${filterWords}.` : "No filters.",
    `Sorted by ${sortLabel.toLowerCase()}.`,
  ].join(" ");

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-s-5 gap-y-s-2 border-b border-edge pb-s-2 lg:pb-s-3">
      <p className="font-mono text-[12px] leading-[16px] tracking-[0.08em] text-steel uppercase">
        <span className="text-chrome">{total}</span> {total === 1 ? "tire" : "tires"}
        {pageCount > 1 ? (
          <>
            {" · showing "}
            <span className="text-chrome">
              {first}–{last}
            </span>
          </>
        ) : null}
      </p>

      {filters ? <div className="lg:hidden">{filters}</div> : null}

      <div className="flex w-full min-w-0 items-center gap-s-3 lg:w-auto">
        <span
          id="catalogue-sort-label"
          className="shrink-0 font-mono text-mono-label text-steel uppercase"
        >
          Sort
        </span>
        <div className="relative -mr-s-4 min-w-0 flex-1 lg:mr-0 lg:flex-none">
          <ScrollRow
            watch={params.sort}
            className="overflow-x-auto py-s-1 pr-s-6 pl-s-1 scroll-pr-s-7 scroll-pl-s-1 [scrollbar-width:thin] lg:overflow-visible lg:pr-0"
          >
            {/* w-max so the row's end padding sits after the last option, clear of the fade. */}
            <ul aria-labelledby="catalogue-sort-label" className="flex w-max gap-s-2">
              {SORTS.map((sort) => {
                const active = params.sort === sort.key;
                return (
                  <li key={sort.key} className="flex shrink-0">
                    {/* Unclipped link, chamfered inner: clip-path would cut the focus ring. */}
                    <Link
                      href={`${BASE}${buildQuery(params, { sort: sort.key, page: 1 })}`}
                      aria-current={active ? "true" : undefined}
                      className="group flex"
                    >
                      <span
                        className={cn(
                          "flex min-h-[44px] items-center gap-s-1 border px-s-3 chamfer-8 text-small whitespace-nowrap transition-colors motion-reduce:transition-none lg:pointer-fine:min-h-[34px]",
                          active
                            ? "border-steel bg-panel-2 font-semibold text-chrome"
                            : "border-edge text-steel group-hover:border-steel group-hover:text-chrome",
                        )}
                      >
                        {active ? <Check /> : null}
                        {sort.label}
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </ScrollRow>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 w-s-6 bg-linear-to-l from-void to-transparent lg:hidden"
          />
        </div>
      </div>

      {/* Renders nothing here: the live region itself sits on <body>. */}
      <ResultsAnnouncer message={announcement} />
    </div>
  );
}

function PagerLink({
  href,
  current = false,
  rel,
  children,
}: {
  href: string;
  current?: boolean;
  rel?: string;
  children: ReactNode;
}) {
  return (
    <Link
      href={href}
      rel={rel}
      aria-current={current ? "page" : undefined}
      className="group inline-flex"
    >
      <span
        className={cn(
          "inline-flex min-h-[44px] min-w-[44px] items-center justify-center border px-s-3 chamfer-8 font-mono text-[12px] leading-[16px] tracking-[0.08em] uppercase transition-colors motion-reduce:transition-none lg:pointer-fine:min-h-[36px] lg:pointer-fine:min-w-[36px]",
          current
            ? "border-torch bg-torch font-bold text-void"
            : "border-edge text-steel group-hover:border-steel group-hover:text-chrome",
        )}
      >
        {children}
      </span>
    </Link>
  );
}

export function Pagination({ result }: { result: CatalogueResult }) {
  const { params, page, pageCount } = result;
  if (pageCount <= 1) return null;

  // A short catalogue never needs an ellipsis; keep the window at five.
  const start = Math.max(1, Math.min(page - 2, pageCount - 4));
  const end = Math.min(pageCount, start + 4);
  const pages: number[] = [];
  for (let value = start; value <= end; value++) pages.push(value);

  const step = (target: number) => `${BASE}${buildQuery(params, { page: target })}`;

  return (
    <nav
      aria-label="Catalogue pages"
      className="mt-s-7 flex flex-wrap items-center justify-center gap-s-2"
    >
      {page > 1 ? (
        <PagerLink href={step(page - 1)} rel="prev">
          Prev<span className="sr-only">ious page</span>
        </PagerLink>
      ) : null}

      {pages.map((value) => (
        <PagerLink key={value} href={step(value)} current={value === page}>
          <span className="sr-only">Page </span>
          {value}
        </PagerLink>
      ))}

      {page < pageCount ? (
        <PagerLink href={step(page + 1)} rel="next">
          Next<span className="sr-only"> page</span>
        </PagerLink>
      ) : null}
    </nav>
  );
}
