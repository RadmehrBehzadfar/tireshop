"use client";

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FocusEvent as ReactFocusEvent,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { Button } from "@/components/ui";

/**
 * The catalogue's only client code.
 *
 * Every filter is still a server-rendered link. This file owns three small
 * pieces of browser behaviour the links cannot do themselves: opening the
 * filter rail as a modal sheet on phones and tablets, keeping the chosen
 * item of a sideways-scrolling row (category tabs, sort options) in view, and
 * telling a screen reader what the results became after every change.
 */

/* ──────────────────────────────────────────────────────────── the sheet ── */

const TABBABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function tabbables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(TABBABLE)).filter(
    (element) => element.getClientRects().length > 0,
  );
}

/* Never made inert behind the sheet: they are not content, or they have to
   keep announcing — Next's route announcer, and ResultsAnnouncer below, which
   speaks the new result as the sheet closes on a filter chosen inside it. */
const KEEP_AWAKE = "script, style, link, template, next-route-announcer, [aria-live]";

/** Matches Tailwind's `lg`, where the rail is inline and the sheet does not exist. */
const WIDE = "(min-width: 64rem)";

type CloseReason = "user" | "route";

function SlidersIcon() {
  return (
    <svg viewBox="0 0 16 14" aria-hidden="true" className="h-[14px] w-[16px] shrink-0">
      <path d="M0 3h16M0 11h16" stroke="currentColor" strokeWidth="1.5" />
      <rect x="3" y="0.75" width="3" height="4.5" fill="var(--color-panel)" stroke="currentColor" strokeWidth="1.5" />
      <rect x="10" y="8.75" width="3" height="4.5" fill="var(--color-panel)" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

export function FilterSheet({
  activeCount,
  total,
  resetKey,
  inlineFocusId,
  children,
}: {
  /** Filters currently set. Shown on the button and in the sheet title. */
  activeCount: number;
  /** Tires in the current result, for the "Show 42 tires" footer. */
  total: number;
  /** The canonical query string of the current view. A new value means the URL changed. */
  resetKey: string;
  /**
   * Where focus goes if the sheet closes while its button cannot take it: a
   * window widened past lg hides the button. The inline rail's heading.
   */
  inlineFocusId?: string;
  /** The filter rail, rendered on the server. */
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [closedBy, setClosedBy] = useState<CloseReason>("user");

  /* Every filter inside is a link, so choosing one changes the URL. A sheet
     that survived that would be covering the result the shopper just asked
     for. Adjusted during render, as Header.tsx does for its drawer: React
     throws this render away and re-runs with the sheet shut, so it is never
     painted over the new results — an effect would let one frame through. */
  const [seenKey, setSeenKey] = useState(resetKey);
  if (seenKey !== resetKey) {
    setSeenKey(resetKey);
    if (open) {
      setOpen(false);
      setClosedBy("route");
    }
  }

  const triggerRef = useRef<HTMLButtonElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const wasOpen = useRef(false);

  const baseId = useId();
  const dialogId = `${baseId}-sheet`;
  const titleId = `${baseId}-title`;

  const close = () => {
    setClosedBy("user");
    setOpen(false);
  };

  useEffect(() => {
    if (!open) return;
    const layer = layerRef.current;
    const dialog = dialogRef.current;
    if (!layer || !dialog) return;

    // Lock the page behind. The gutter keeps a desktop scrollbar from jolting the layout.
    const html = document.documentElement;
    const body = document.body;
    const saved = {
      htmlOverflow: html.style.overflow,
      bodyOverflow: body.style.overflow,
      bodyPaddingRight: body.style.paddingRight,
    };
    const gutter = window.innerWidth - html.clientWidth;
    html.style.overflow = "hidden";
    body.style.overflow = "hidden";
    if (gutter > 0) body.style.paddingRight = `${gutter}px`;

    /* aria-modal alone is not honoured by every screen reader's browse mode.
       inert takes the rest of the page out of reach for pointer, keyboard and
       assistive tech alike. The sheet is portalled to <body>, so its siblings
       there are the whole page. */
    const slept: HTMLElement[] = [];
    for (const node of Array.from(body.children)) {
      if (node === layer || !(node instanceof HTMLElement)) continue;
      if (node.inert || node.matches(KEEP_AWAKE)) continue;
      node.inert = true;
      slept.push(node);
    }

    // The title, not the first control: a screen reader hears "Filters, dialog"
    // and the top of a long list stays in view.
    titleRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setClosedBy("user");
        setOpen(false);
        return;
      }
      if (event.key !== "Tab") return;

      const items = tabbables(dialog);
      if (items.length === 0) {
        event.preventDefault();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const current = document.activeElement;
      const inside = current instanceof Node && dialog.contains(current);

      if (event.shiftKey && (!inside || current === first || current === titleRef.current)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (!inside || current === last)) {
        event.preventDefault();
        first.focus();
      }
    };

    // Belt and braces for anything that moves focus programmatically.
    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof Node && !layer.contains(event.target)) {
        titleRef.current?.focus();
      }
    };

    // Rotating a tablet or widening a window past lg: the rail is inline there.
    const wide = window.matchMedia(WIDE);
    const onWide = () => {
      if (wide.matches) {
        setClosedBy("route");
        setOpen(false);
      }
    };

    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusIn);
    wide.addEventListener("change", onWide);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
      wide.removeEventListener("change", onWide);
      for (const node of slept) node.inert = false;
      html.style.overflow = saved.htmlOverflow;
      body.style.overflow = saved.bodyOverflow;
      body.style.paddingRight = saved.bodyPaddingRight;
    };
  }, [open]);

  /* Focus goes back to the Filters button however the sheet closed. Runs after
     the effect above has cleaned up, so the page is no longer inert. On a
     route change the router has just placed the page, so do not scroll it. */
  useEffect(() => {
    if (open) {
      wasOpen.current = true;
      return;
    }
    if (!wasOpen.current) return;
    wasOpen.current = false;

    const current = document.activeElement;
    if (current && current !== document.body) return;

    const trigger = triggerRef.current;
    if (trigger && trigger.getClientRects().length > 0) {
      trigger.focus({ preventScroll: closedBy === "route" });
      return;
    }
    /* Widened past lg with the sheet open: the button is display:none there,
       so focusing it would leave focus on <body>. The same filters are now
       inline in the rail, so its heading takes focus, without moving the page. */
    if (inlineFocusId) document.getElementById(inlineFocusId)?.focus({ preventScroll: true });
  }, [open, closedBy, inlineFocusId]);

  const tires = total === 1 ? "tire" : "tires";

  return (
    <>
      {/* Unclipped button, chamfered inner: clip-path would cut the focus ring. */}
      <button
        ref={triggerRef}
        type="button"
        /* One deterministic name. Built from flex children, the count's own
           separator came out as "Filters , 3 in use". The label still starts
           with the visible word, so voice control's "click Filters" works. */
        aria-label={activeCount > 0 ? `Filters, ${activeCount} in use` : undefined}
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? dialogId : undefined}
        className="group inline-flex cursor-pointer"
      >
        <span className="inline-flex min-h-[44px] items-center gap-s-2 border border-edge bg-panel px-s-4 chamfer-8 font-display text-[12px] leading-none font-extrabold tracking-[0.06em] text-chrome uppercase transition-colors group-hover:border-steel group-hover:bg-panel-2 motion-reduce:transition-none">
          <SlidersIcon />
          Filters
          {activeCount > 0 ? (
            <span
              aria-hidden="true"
              className="inline-flex h-s-5 items-center border border-steel px-s-1 font-mono text-[12px] leading-[16px] font-medium tracking-normal text-chrome"
            >
              {activeCount}
            </span>
          ) : null}
        </span>
      </button>

      {open
        ? createPortal(
            <div ref={layerRef} className="fixed inset-0 z-50 lg:hidden">
              {/* Visible from sm up, where the sheet stops being full width. */}
              <div aria-hidden="true" onClick={close} className="absolute inset-0 bg-void/80" />

              <div
                ref={dialogRef}
                id={dialogId}
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                className="absolute inset-y-0 right-0 flex w-full flex-col bg-void sm:max-w-[440px] sm:border-l sm:border-edge"
              >
                <div className="flex shrink-0 items-center justify-between gap-s-4 border-b border-edge bg-panel py-s-1 pr-s-2 pl-s-4">
                  <h2
                    ref={titleRef}
                    id={titleId}
                    tabIndex={-1}
                    className="font-display text-subhead text-chrome outline-none"
                  >
                    Filters
                    {activeCount > 0 ? (
                      <span className="ml-s-2 font-mono text-small font-medium tracking-normal text-steel normal-case">
                        <span className="sr-only">, </span>
                        {activeCount} in use
                      </span>
                    ) : null}
                  </h2>
                  <button
                    type="button"
                    onClick={close}
                    className="inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center gap-s-2 px-s-3 font-display text-[12px] leading-none font-extrabold tracking-[0.06em] text-steel uppercase transition-colors hover:text-chrome motion-reduce:transition-none"
                  >
                    Close
                    <svg viewBox="0 0 12 12" aria-hidden="true" className="h-[12px] w-[12px]">
                      <path d="M2 2 10 10M10 2 2 10" stroke="currentColor" strokeWidth="1.8" />
                    </svg>
                  </button>
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-s-4 pt-s-5 pb-s-6">
                  {children}
                </div>

                <div className="shrink-0 border-t border-edge bg-panel px-s-4 pt-s-3 pb-[calc(var(--spacing-s-3)+env(safe-area-inset-bottom))]">
                  <Button onClick={close} className="w-full">
                    Show <span className="font-mono">{total}</span> {tires}
                  </Button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

/* ─────────────────────────────────────────────────── a sideways row ─────── */

/**
 * A horizontally scrolling row that keeps its current item — whatever inside
 * it carries `aria-current` — in view. Deep links matter here: a shopper who
 * arrives on /tires?category=highway-lt from the menu should see the Highway LT
 * tab marked, not four tabs they did not pick with the chosen one off-screen.
 *
 * Instant rather than animated, so it respects reduced motion by default, and
 * horizontal only: it never scrolls the page.
 */
export function ScrollRow({
  watch,
  revealFocus = false,
  onFocus,
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement> & {
  /** The current item's key. The row re-checks whenever it changes. */
  watch?: string;
  /**
   * Scroll an item that takes keyboard focus fully into view, inside the row's
   * scroll padding. Chromium leaves an item alone once 32px of it is on
   * screen, so Tab can land on a chip half under the fade, its ring cut off.
   */
  revealFocus?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);

  const onRowFocus = (event: ReactFocusEvent<HTMLDivElement>) => {
    onFocus?.(event);
    const row = ref.current;
    const item: EventTarget = event.target;
    if (!revealFocus || !row || !(item instanceof HTMLElement) || item === row) return;
    // Keyboard only. A tap focuses a link on pointerdown; moving the row before
    // the pointer comes up would move the thing being tapped.
    if (!item.matches(":focus-visible")) return;
    const maxScroll = row.scrollWidth - row.clientWidth;
    if (maxScroll <= 0) return;

    const style = window.getComputedStyle(row);
    const startPad = Number.parseFloat(style.scrollPaddingLeft) || 0;
    const endPad = Number.parseFloat(style.scrollPaddingRight) || 0;
    const box = row.getBoundingClientRect();
    const rect = item.getBoundingClientRect();
    const start = rect.left - box.left + row.scrollLeft;
    const end = start + rect.width;

    let scroll = row.scrollLeft;
    if (start - scroll < startPad) scroll = start - startPad;
    else if (end - scroll > row.clientWidth - endPad) scroll = end - (row.clientWidth - endPad);
    row.scrollLeft = Math.min(Math.max(scroll, 0), maxScroll);
  };

  useLayoutEffect(() => {
    const row = ref.current;
    if (!row) return;
    const maxScroll = row.scrollWidth - row.clientWidth;
    if (maxScroll <= 0) return;
    const target = row.querySelector<HTMLElement>('[aria-current]:not([aria-current="false"])');
    if (!target) return;

    const style = window.getComputedStyle(row);
    const startPad = Number.parseFloat(style.scrollPaddingLeft) || 0;
    // The row's end padding is where its fade sits. An item may run under the
    // lighter half of the fade and still read as fully in view.
    const endAllowance = (Number.parseFloat(style.paddingRight) || 0) / 2;
    const box = row.getBoundingClientRect();
    const offsetOf = (element: Element) =>
      element.getBoundingClientRect().left - box.left + row.scrollLeft;

    const targetStart = offsetOf(target);
    const targetEnd = targetStart + target.getBoundingClientRect().width;
    const fits = (scroll: number) =>
      targetStart - scroll >= 0 && targetEnd - scroll <= row.clientWidth - endAllowance;

    // Already whole on screen: leave it. Never move the row under a finger.
    if (fits(row.scrollLeft)) return;

    /* Each item's start is a snap point. Take the earliest one that shows the
       current item whole, so as much as possible before it stays visible too
       (choosing Winter should not hide "All tires"), and land exactly on a
       snap point so scroll snapping does not nudge it afterwards. */
    for (const item of Array.from(row.querySelectorAll("li"))) {
      const scroll = Math.min(Math.max(offsetOf(item) - startPad, 0), maxScroll);
      if (fits(scroll)) {
        row.scrollLeft = scroll;
        return;
      }
    }
    row.scrollLeft = Math.min(Math.max(targetStart - startPad, 0), maxScroll);
  }, [watch]);

  return (
    <div {...rest} ref={ref} onFocus={onRowFocus}>
      {children}
    </div>
  );
}

/* ─────────────────────────────────────────────── the results, out loud ─── */

const subscribeToNothing = () => () => {};

/**
 * One polite live region that says what the catalogue shows now — "6 tires.
 * Performance, brand Kestrel. Sorted by most fitted." — after every change of
 * query: a tab, a filter, a chip taken off, a sort, a page. The message names
 * the count and every filter, so two different views never sound the same.
 *
 * Next's route announcer cannot do this. It fires before streamed metadata
 * has set the new title, so it reads the h1, which has no count and does not
 * change at all for most filters.
 *
 * Portalled to <body> rather than left in the toolbar: while the sheet is
 * open everything else is inert, and a filter chosen inside it changes this
 * text in the same commit that closes the sheet. A region inside an inert
 * subtree is out of the accessibility tree at that moment; a body-level
 * [aria-live] is one of the things the sheet keeps awake.
 *
 * It starts empty, so a page load announces nothing. The page is not
 * re-mounted when only the query changes, so the same node updates in place.
 */
export function ResultsAnnouncer({ message }: { message: string }) {
  // False while hydrating, true after: document.body only exists in the browser.
  const hydrated = useSyncExternalStore(
    subscribeToNothing,
    () => true,
    () => false,
  );

  // Adjusted during render: the message the page arrived with is not news.
  const [heard, setHeard] = useState(message);
  const [spoken, setSpoken] = useState("");
  if (heard !== message) {
    setHeard(message);
    setSpoken(message);
  }

  if (!hydrated) return null;
  return createPortal(
    <p className="sr-only" aria-live="polite" aria-atomic="true">
      {spoken}
    </p>,
    document.body,
  );
}
