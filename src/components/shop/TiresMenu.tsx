"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useId, useRef, useState, ViewTransition } from "react";

import { HeaderSizeSearch } from "@/components/shop/HeaderSizeSearch";
import { TreadGlyph } from "@/components/shop/TreadGlyph";
import { isCategorySlug, type CategorySlug } from "@/components/shop/categories";
import type { CategorySummary } from "@/components/shop/category-summaries";
import { cn } from "@/lib/cn";
import { formatCents } from "@/lib/money";

/**
 * "Tires" in the header — every category one tap from every page.
 *
 * Two renderings of the same six categories and the same ways in:
 *
 *   TiresMenu           the desktop disclosure. A plain button with
 *                       aria-expanded that reveals a full-width panel of links.
 *                       Deliberately not role="menu": these are links to pages,
 *                       and the menu role would take a screen reader's normal
 *                       link navigation away.
 *   TiresDrawerSection  the same content as large rows at the top of the phone
 *                       and tablet drawer.
 *
 * Counts and prices arrive as props from the shop layout, which is a server
 * component. This file imports only the CategorySummary type; the loader reads
 * the database and must never be pulled into the browser bundle.
 */

/** Tailwind's `lg`. From here up the desktop nav shows; below it the drawer does. */
export const DESKTOP_MEDIA = "(min-width: 64rem)";

/**
 * The 2px Torch ring at 2px offset, drawn on a 36px box centred inside a
 * full-height (64px) header item. On the item itself the ring would sit 4px
 * above the top of the viewport, where the sticky header is pinned, and the
 * top edge would be cut off.
 */
export const HEADER_FOCUS_RING =
  "pointer-events-none absolute inset-x-0 top-1/2 hidden h-[36px] -translate-y-1/2 outline-2 outline-offset-2 outline-torch group-focus-visible:block";

/** The ways in that are not a category. Shared by the desktop panel and the drawer. */
export const WAYS_IN = {
  all: { href: "/tires", label: "All tires" },
  vehicle: { href: "/fitment", label: "Find by vehicle" },
  size: { href: "/fitment?tab=size", label: "Search by size" },
  chooser: {
    href: "/fitment?tab=type&choose=1",
    lead: "Not sure which type?",
    label: "Answer 3 questions",
  },
} as const;

/* ─────────────────────────────────────────────────────────── the route ──── */

export type ShopRoute = {
  pathname: string;
  searchParams: URLSearchParams;
  /** Path plus query. Anything that opens closes when this changes. */
  key: string;
};

/**
 * The current path and query. Keyed on both, not the path alone: going from
 * Winter to All-season stays on /tires, and a menu left open over the new
 * category is a menu covering what was just asked for.
 */
export function useRoute(): ShopRoute {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const search = searchParams.toString();
  return { pathname, searchParams, key: search ? `${pathname}?${search}` : pathname };
}

/** True on the section itself and anything under it (/tires, /tires/SKU). */
export function isSection(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}

/**
 * The one category being browsed, or null. A filter on two categories is not
 * "the Winter page", so it marks neither. Other filters (size, sort, page)
 * narrow the category without changing which one it is.
 */
export function currentCategory(route: ShopRoute): CategorySlug | null {
  if (route.pathname !== "/tires") return null;
  const values = route.searchParams
    .getAll("category")
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  if (values.length !== 1) return null;
  const [only] = values;
  return isCategorySlug(only) ? only : null;
}

/** True when a link points at exactly the page on screen, query included. */
export function isCurrentHref(href: string, route: ShopRoute): boolean {
  const target = new URL(href, "https://shop.invalid");
  if (target.pathname !== route.pathname) return false;
  const pairs = (params: URLSearchParams) =>
    [...params.entries()].map(([key, value]) => `${key}=${value}`).sort();
  const want = pairs(target.searchParams);
  const have = pairs(route.searchParams);
  return want.length === have.length && want.every((pair, index) => pair === have[index]);
}

/* ─────────────────────────────────────────────────────── shared pieces ──── */

export function RowArrow() {
  return (
    <svg
      viewBox="0 0 14 10"
      aria-hidden="true"
      className="h-[10px] w-[14px] shrink-0 text-steel group-hover:text-chrome"
    >
      <path d="M0 5h12M8 1l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

/**
 * The you-are-here mark on a row: a 2px Torch bar. A shape as well as a
 * colour, and always paired with aria-current on the link.
 */
export function CurrentBar() {
  return <span aria-hidden="true" className="absolute inset-y-s-3 left-0 w-[2px] bg-torch" />;
}

/**
 * "42 in stock · from $119.95". Counts and prices are mono. The non-breaking
 * spaces keep each half whole, so a narrow card breaks after the dot rather
 * than stranding "$119.95" on a line of its own.
 */
function StockLine({ category }: { category: CategorySummary }) {
  return (
    <span className="font-mono text-small text-steel">
      <span className="text-chrome">{category.inStock}</span>
      {" in stock"}
      {category.fromCents != null ? (
        <>
          {" · from "}
          <span className="text-chrome">{formatCents(category.fromCents)}</span>
        </>
      ) : null}
    </span>
  );
}

function WayInRow({
  href,
  label,
  lead,
  route,
  onNavigate,
  roomy = false,
}: {
  href: string;
  label: string;
  lead?: string;
  route: ShopRoute;
  onNavigate: () => void;
  roomy?: boolean;
}) {
  const current = isCurrentHref(href, route);
  return (
    <Link
      href={href}
      aria-current={current ? "page" : undefined}
      onClick={onNavigate}
      className={cn(
        "group relative flex items-center justify-between gap-s-3 border-b border-edge py-s-2 pr-s-2 pl-s-4 hover:bg-panel-2 motion-safe:transition-colors",
        roomy ? "min-h-[56px]" : "min-h-[48px]",
      )}
    >
      {current ? <CurrentBar /> : null}
      <span className="min-w-0">
        {lead ? <span className="block text-small text-steel">{lead}</span> : null}
        <span className="block text-body text-chrome">{label}</span>
      </span>
      <RowArrow />
    </Link>
  );
}

/**
 * A whole-card link. The chamfer clips its own outline and its children's, so
 * it sits on an inner span and the focusable <a> stays unclipped: the global
 * Torch ring traces the real box. The card also changes on focus — border and
 * fill — so focus shows even where the ring is hard to pick out. The current
 * card already rests on that steel border and Panel 2 fill, so its focus change
 * is the border going to Chrome.
 */
function CategoryCard({
  category,
  current,
  onNavigate,
}: {
  category: CategorySummary;
  current: boolean;
  onNavigate: () => void;
}) {
  return (
    <Link
      href={category.href}
      aria-current={current ? "page" : undefined}
      onClick={onNavigate}
      className="group flex w-full"
    >
      <span
        className={cn(
          "relative flex w-full items-stretch border chamfer-14 motion-safe:transition-colors",
          current
            ? "border-steel bg-panel-2 group-focus-visible:border-chrome"
            : "border-edge bg-void group-hover:border-steel group-hover:bg-panel-2 group-focus-visible:border-steel group-focus-visible:bg-panel-2",
        )}
      >
        <TreadGlyph pattern={category.pattern} className="hidden w-[40px] shrink-0 xl:block" />
        <span className="flex min-w-0 flex-1 flex-col gap-s-1 px-s-4 py-s-3">
          <span className="font-display text-subhead text-chrome uppercase">{category.label}</span>
          <span className="text-body text-steel">{category.tagline}</span>
          <StockLine category={category} />
        </span>
        {/* Top-left is the one corner the chamfer never cuts. */}
        {current ? (
          <span aria-hidden="true" className="absolute top-0 left-0 h-[2px] w-s-7 bg-torch" />
        ) : null}
      </span>
    </Link>
  );
}

/* ──────────────────────────────────────────────────── desktop disclosure ── */

export function TiresMenu({
  categories,
  sectionActive,
}: {
  categories: readonly CategorySummary[];
  /** On /tires, a product page or /fitment: the button carries the current-section rule. */
  sectionActive: boolean;
}) {
  const route = useRoute();
  const [open, setOpen] = useState(false);

  /* Closed on any navigation. Adjusted during render rather than in an effect:
     React discards this render and re-runs with open=false, so the panel is
     never painted over the page that was just asked for. */
  const [renderedRoute, setRenderedRoute] = useState(route.key);
  if (renderedRoute !== route.key) {
    setRenderedRoute(route.key);
    setOpen(false);
  }

  const panelId = useId();
  const typesHeadingId = useId();
  const waysHeadingId = useId();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  /* True from a pointer press inside the wrapper until that press is over. A
     press on space that cannot take focus (a heading, the gap between cards)
     blurs the focused link with no relatedTarget, and that is not leaving. */
  const pressedInside = useRef(false);

  useEffect(() => {
    if (!open) return;

    function onPointerDown(event: PointerEvent) {
      if (event.target instanceof Node && wrapperRef.current?.contains(event.target)) {
        pressedInside.current = true;
        return;
      }
      setOpen(false);
    }

    // A press is over once its click lands, or once the browser takes it for a scroll.
    function onPressEnd() {
      pressedInside.current = false;
    }

    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      setOpen(false);
      buttonRef.current?.focus();
    }

    // The button only exists at lg and up. Shrink past it and the panel goes too.
    const desktop = window.matchMedia(DESKTOP_MEDIA);
    function onViewportChange() {
      if (!desktop.matches) setOpen(false);
    }

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("click", onPressEnd, true);
    document.addEventListener("pointercancel", onPressEnd, true);
    document.addEventListener("keydown", onKeyDown);
    desktop.addEventListener("change", onViewportChange);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("click", onPressEnd, true);
      document.removeEventListener("pointercancel", onPressEnd, true);
      document.removeEventListener("keydown", onKeyDown);
      desktop.removeEventListener("change", onViewportChange);
      pressedInside.current = false;
    };
  }, [open]);

  const close = () => setOpen(false);
  const activeSlug = currentCategory(route);

  return (
    <div
      ref={wrapperRef}
      className="flex"
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && event.currentTarget.contains(next)) return;
        /* No relatedTarget: focus went to nothing that can hold it. That is
           leaving too, except for a press on the panel's own empty space, and
           except when the whole window lost focus to another app or tab; the
           panel should still be there on the way back. */
        if (!next && (pressedInside.current || !document.hasFocus())) return;
        // Tabbing past the last link, back past the button, or focus dropping to the page closes it.
        setOpen(false);
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          "group relative flex h-[64px] cursor-pointer items-center gap-s-2 font-display text-[13px] leading-none font-extrabold tracking-[0.06em] uppercase focus-visible:outline-hidden motion-safe:transition-colors",
          open || sectionActive ? "text-chrome" : "text-steel hover:text-chrome",
        )}
      >
        <span className="relative flex items-center self-stretch">
          Tires
          {sectionActive ? (
            <>
              {/* The rule below shows it; this says it. Not aria-current: this
                  is a disclosure button, not a link to the page. */}
              <span className="sr-only normal-case">, current section</span>
              {/* The one accent rule the header is allowed: under the section you
                  are in, never longer than the word. */}
              <ViewTransition name="nav-accent" share="nav-accent" default="none">
                <span aria-hidden="true" className="absolute bottom-0 left-0 h-[2px] w-full bg-torch" />
              </ViewTransition>
            </>
          ) : (
            <span
              aria-hidden="true"
              className="absolute bottom-0 left-0 h-[2px] w-full origin-left scale-x-0 bg-steel group-hover:scale-x-100 motion-safe:transition-transform motion-safe:duration-[320ms] motion-safe:ease-machined"
            />
          )}
        </span>
        <svg
          viewBox="0 0 12 8"
          aria-hidden="true"
          className={cn("h-[8px] w-[12px] motion-safe:transition-transform", open && "rotate-180")}
        >
          <path d="M1 1.5 6 6.5 11 1.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
        </svg>
        <span aria-hidden="true" className={HEADER_FOCUS_RING} />
      </button>

      {/* Straight after the button in the DOM, so Tab walks from the button
          into the panel. Positioned against the sticky header, so it spans the
          full width directly under it. */}
      <div
        id={panelId}
        hidden={!open}
        className="panel-open absolute inset-x-0 top-full hidden border-y border-edge bg-panel lg:block"
      >
        <div className="mx-auto grid max-w-[1400px] grid-cols-[minmax(0,1fr)_240px] gap-s-6 px-s-7 pt-s-5 pb-s-6 xl:grid-cols-[minmax(0,1fr)_280px] xl:gap-s-7">
          <div>
            <h2 id={typesHeadingId} className="font-mono text-mono-label text-steel uppercase">
              Shop by type
            </h2>
            <ul aria-labelledby={typesHeadingId} className="mt-s-4 grid grid-cols-3 gap-s-3">
              {categories.map((category) => (
                <li key={category.slug} className="flex">
                  <CategoryCard
                    category={category}
                    current={category.slug === activeSlug}
                    onNavigate={close}
                  />
                </li>
              ))}
            </ul>
          </div>

          <div>
            <h2 id={waysHeadingId} className="font-mono text-mono-label text-steel uppercase">
              Other ways to shop
            </h2>
            <ul aria-labelledby={waysHeadingId} className="mt-s-4 border-t border-edge">
              <li>
                <WayInRow {...WAYS_IN.all} route={route} onNavigate={close} />
              </li>
              <li>
                <WayInRow {...WAYS_IN.vehicle} route={route} onNavigate={close} />
              </li>
              <li>
                <WayInRow {...WAYS_IN.size} route={route} onNavigate={close} />
              </li>
              <li>
                <WayInRow {...WAYS_IN.chooser} route={route} onNavigate={close} />
              </li>
            </ul>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ─────────────────────────────────────────────── phone and tablet drawer ── */

export function TiresDrawerSection({
  categories,
  onNavigate,
}: {
  categories: readonly CategorySummary[];
  /** Closes the drawer. Called on every link, so re-tapping the current page closes it too. */
  onNavigate: () => void;
}) {
  const route = useRoute();
  const activeSlug = currentCategory(route);
  const headingId = useId();

  return (
    <div>
      <h2 id={headingId} className="font-mono text-mono-label text-steel uppercase">
        Tires
      </h2>

      <ul
        aria-labelledby={headingId}
        className="mt-s-3 border-t border-edge md:grid md:grid-cols-2 md:gap-x-s-5"
      >
        {categories.map((category) => {
          const current = category.slug === activeSlug;
          return (
            <li key={category.slug}>
              <Link
                href={category.href}
                aria-current={current ? "page" : undefined}
                onClick={onNavigate}
                className="group relative flex h-full min-h-[64px] items-center gap-s-4 border-b border-edge py-s-3 pr-s-2 pl-s-4 hover:bg-panel-2 motion-safe:transition-colors"
              >
                {current ? <CurrentBar /> : null}
                <span className="min-w-0 flex-1">
                  <span className="block font-display text-subhead text-chrome uppercase">
                    {category.label}
                  </span>
                  <span className="mt-s-1 block text-body text-steel">{category.tagline}</span>
                </span>
                <span className="shrink-0 text-right">
                  <span className="block font-mono text-mono-spec text-chrome">
                    {category.inStock}
                  </span>
                  <span className="block font-mono text-mono-label text-steel uppercase">
                    in stock
                  </span>
                </span>
              </Link>
            </li>
          );
        })}
      </ul>

      <ul className="mt-s-5 border-t border-edge">
        <li>
          <WayInRow {...WAYS_IN.all} route={route} onNavigate={onNavigate} roomy />
        </li>
        <li>
          <WayInRow {...WAYS_IN.vehicle} route={route} onNavigate={onNavigate} roomy />
        </li>
      </ul>

      {/* From md up the header carries its own size search, visible above the
          drawer — one labelled size field on screen, not two. */}
      <HeaderSizeSearch variant="stacked" onNavigate={onNavigate} className="mt-s-5 md:hidden" />

      <ul className="mt-s-5 border-t border-edge">
        <li>
          <WayInRow {...WAYS_IN.chooser} route={route} onNavigate={onNavigate} roomy />
        </li>
      </ul>
    </div>
  );
}

export default TiresMenu;
