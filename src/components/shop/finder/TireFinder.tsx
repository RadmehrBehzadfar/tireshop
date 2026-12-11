"use client";

import { startTransition, useEffect, useRef, useState, ViewTransition, type KeyboardEvent } from "react";

import { cn } from "@/lib/cn";

import type { CategorySummary } from "../category-summaries";
import type { FitmentEntry, VehicleSelection } from "../fitment";

import { CategoryGrid } from "./CategoryGrid";
import { DisclosureToggle } from "./DisclosureToggle";
import { SizeSearch } from "./SizeSearch";
import { TireChooser } from "./TireChooser";
import { VehicleSearch } from "./VehicleSearch";

export type FinderTab = "vehicle" | "size" | "type";

export type TireFinderProps = {
  tree: FitmentEntry[];
  categories: CategorySummary[];
  popularSizes: string[];
  /** Which way in is showing first. Default "vehicle". */
  defaultTab?: FinderTab;
  /** Opens the "Not sure which?" chooser under the Type tab. */
  defaultChooserOpen?: boolean;
  /** Pre-fills the vehicle selects, usually from the URL. */
  selection?: VehicleSelection;
  /** Default true. False renders every submit as secondary, for pages that already have their one primary. */
  primaryAction?: boolean;
  /** "compact" for the homepage hero and other tight spaces. */
  density?: "compact" | "full";
  headingLevel?: 2 | 3;
  /** Root id, for #finder links. Also prefixes every id inside, so two finders need two ids. */
  id?: string;
  className?: string;
};

const TABS: readonly { value: FinderTab; label: string }[] = [
  { value: "vehicle", label: "By vehicle" },
  { value: "size", label: "By size" },
  { value: "type", label: "By type" },
];

/**
 * One place to get to the right tire from anywhere: by vehicle, by size, or by
 * type, with a "which one do I need?" helper under the types.
 *
 * The three ways in are WAI-ARIA tabs: a tablist of real buttons with a roving
 * tabindex, Left/Right to move (wrapping), Home/End to jump, and selection
 * following focus because every panel is already rendered and shows instantly.
 * Inactive panels stay mounted but hidden, so switching tabs never loses what
 * was typed.
 */
export function TireFinder({
  tree,
  categories,
  popularSizes,
  defaultTab = "vehicle",
  defaultChooserOpen = false,
  selection,
  primaryAction = true,
  density = "full",
  headingLevel = 2,
  id = "finder",
  className,
}: TireFinderProps) {
  const compact = density === "compact";
  const [tab, setTab] = useState<FinderTab>(defaultTab);
  const [chooserOpen, setChooserOpen] = useState(defaultChooserOpen);

  /* A link to /fitment?tab=type&choose=1 followed from /fitment itself is a
     soft navigation: same component, new props, no remount. Honour the new
     defaults when they change, adjusting during render so the old tab is never
     painted. */
  const [appliedDefaults, setAppliedDefaults] = useState({
    tab: defaultTab,
    chooser: defaultChooserOpen,
  });
  if (appliedDefaults.tab !== defaultTab || appliedDefaults.chooser !== defaultChooserOpen) {
    setAppliedDefaults({ tab: defaultTab, chooser: defaultChooserOpen });
    setTab(defaultTab);
    setChooserOpen(defaultChooserOpen);
  }

  const tabRefs = useRef<Partial<Record<FinderTab, HTMLButtonElement | null>>>({});
  const chooserBlockRef = useRef<HTMLDivElement>(null);

  /* Someone who followed a "help me choose" link asked for the chooser, which
     sits under six tiles — about two phone screens down. Bring it into view
     once, if it is not already. Scroll only: focus stays with the page. */
  const deepLinkedToChooser = defaultTab === "type" && defaultChooserOpen;
  useEffect(() => {
    if (!deepLinkedToChooser) return;
    const block = chooserBlockRef.current;
    if (!block || block.getBoundingClientRect().top < window.innerHeight * 0.75) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    block.scrollIntoView({ block: "start", behavior: reduceMotion ? "auto" : "smooth" });
  }, [deepLinkedToChooser]);

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, current: FinderTab) {
    const index = TABS.findIndex((item) => item.value === current);
    let nextIndex: number;
    switch (event.key) {
      case "ArrowRight":
        nextIndex = (index + 1) % TABS.length;
        break;
      case "ArrowLeft":
        nextIndex = (index - 1 + TABS.length) % TABS.length;
        break;
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = TABS.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const next = TABS[nextIndex].value;
    startTransition(() => setTab(next));
    tabRefs.current[next]?.focus();
  }

  const Heading = headingLevel === 3 ? "h3" : "h2";
  const innerLevel = headingLevel === 3 ? 4 : 3;
  const headingId = `${id}-heading`;
  const tabId = (value: FinderTab) => `${id}-tab-${value}`;
  const panelId = (value: FinderTab) => `${id}-panel-${value}`;
  const chooserId = `${id}-chooser`;

  return (
    <section
      id={id}
      aria-labelledby={headingId}
      className={cn(
        /* w-full: everything inside sizes itself by container query, so the
           finder has to fill its slot, never shrink to fit its content. */
        "scroll-mt-s-9 w-full border border-edge bg-panel chamfer-14",
        compact ? "p-s-4 sm:p-s-5" : "p-s-4 sm:p-s-6",
        className,
      )}
    >
      <div className="@container">
        <div className="flex flex-col gap-s-2 @3xl:flex-row @3xl:items-end @3xl:justify-between @3xl:gap-s-6">
          <Heading id={headingId} className="font-display text-heading text-chrome uppercase">
            Find your tires
          </Heading>
          {compact ? null : (
            <p className="max-w-[52ch] text-body text-steel">
              Three ways in. Start with whichever you know: the car, the size on the tire, or the
              kind of driving you do.
            </p>
          )}
        </div>

        {/* Square and unclipped, with a 4px inset, so every tab's focus ring has room to show. */}
        <div
          role="tablist"
          aria-labelledby={headingId}
          className="mt-s-4 grid grid-cols-3 gap-s-1 border border-edge bg-void p-s-1 @3xl:inline-grid"
        >
          {TABS.map(({ value, label }) => {
            const selected = tab === value;
            return (
              <button
                key={value}
                ref={(node) => {
                  tabRefs.current[value] = node;
                }}
                type="button"
                role="tab"
                id={tabId(value)}
                aria-selected={selected}
                aria-controls={panelId(value)}
                tabIndex={selected ? 0 : -1}
                onClick={() => startTransition(() => setTab(value))}
                onKeyDown={(event) => handleTabKeyDown(event, value)}
                className="group flex min-h-s-7 min-w-0 cursor-pointer"
              >
                {/* The chamfer is on the inner span so the button's own focus ring is not clipped.
                    Selected is a fill AND a 2px bar, never colour alone. */}
                <span
                  className={cn(
                    "relative flex w-full items-center justify-center px-s-2 text-center font-body text-body font-semibold chamfer-8 motion-safe:transition-colors @3xl:px-s-6",
                    selected ? "bg-panel-2 text-chrome" : "text-steel group-hover:text-chrome",
                  )}
                >
                  {label}
                  {/* The same 2px bar in every tab it visits: it slides across. */}
                  {selected ? (
                    <ViewTransition name="finder-tab-bar" share="tab-glide" default="none">
                      <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-[2px] bg-torch" />
                    </ViewTransition>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>

        <div
          role="tabpanel"
          id={panelId("vehicle")}
          aria-labelledby={tabId("vehicle")}
          hidden={tab !== "vehicle"}
          className="rise mt-s-5"
        >
          <VehicleSearch
            tree={tree}
            selection={selection}
            compact={compact}
            primaryAction={primaryAction}
            idPrefix={id}
          />
        </div>

        <div
          role="tabpanel"
          id={panelId("size")}
          aria-labelledby={tabId("size")}
          hidden={tab !== "size"}
          className="rise mt-s-5"
        >
          <SizeSearch
            popularSizes={popularSizes}
            compact={compact}
            primaryAction={primaryAction}
            idPrefix={id}
          />
        </div>

        <div
          role="tabpanel"
          id={panelId("type")}
          aria-labelledby={tabId("type")}
          hidden={tab !== "type"}
          className="rise mt-s-5"
        >
          <div className="flex flex-col gap-s-5">
            <p className="max-w-[60ch] text-body text-steel">
              {compact
                ? "Each type says what it is for. Not sure? There are three quick questions under the list."
                : "Not a tire person? Each type below says what it is for, in plain words. Still not sure? There are three quick questions under the list."}
            </p>

            <CategoryGrid categories={categories} headingLevel={innerLevel} compact={compact} />

            <div ref={chooserBlockRef} className="flex scroll-mt-s-9 flex-col gap-s-5">
              <DisclosureToggle
                variant="row"
                expanded={chooserOpen}
                controls={chooserId}
                onClick={() => setChooserOpen((open) => !open)}
              >
                Not sure which? Answer 3 quick questions
              </DisclosureToggle>
              <div id={chooserId} hidden={!chooserOpen}>
                <TireChooser
                  categories={categories}
                  headingLevel={innerLevel}
                  primaryAction={primaryAction}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

export default TireFinder;
