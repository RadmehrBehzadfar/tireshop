"use client";

import { useEffect, type ReactNode } from "react";

/**
 * Arrive-on-scroll, for the whole storefront, from one observer.
 *
 * Nothing on a page has to opt in: every block of content in <main> is found by
 * selector. What makes this safe is the order of events. The server sends a
 * fully visible page. Once this hydrates, it hides ONLY what is still below the
 * fold, which nobody can see being hidden, and releases each block as it scrolls
 * into view. So with no JavaScript, or before it loads, or with reduced motion,
 * the page is simply there, and nothing above the fold can ever flash or wait.
 *
 * It only ever sets data attributes and one custom property. React leaves
 * attributes it did not render alone, so this does not fight re-renders.
 *
 * Off in /admin and /studio on purpose: those are tools people use all day, and
 * a table that animates in on every visit is a table that slows you down.
 */

/* Blocks, not leaves. Only the OUTERMOST match animates, so a card moves as one
   piece rather than its heading, price and copy each doing their own thing. */
const BLOCKS =
  "h1,h2,h3,h4,p,li,dl,figure,address,table,form,[class*='chamfer-14'],[data-rv-block]";

/* The blocks to animate are the ones in the page's content and its footer, and
   never anything in the header, a dialog or the chat. */
const ROOTS = BLOCKS.split(",")
  .flatMap((block) => [`main ${block}`, `footer ${block}`])
  .join(",");

/** How far past the bottom edge something must be to count as "not seen yet". */
const FOLD = 0.96;

/** A big batch arriving together indexes through this many, then stops waiting. */
const MAX_STAGGER = 7;

/* Wraps the page rather than sitting beside it: Next streams its metadata as a
   sibling inside <body>, and a second child of ours there breaks hydration. */
export function MotionRoot({ children }: { children: ReactNode }) {
  /* Pages here render on the server, so a click can take a moment to land. This
     says "heard you" at once: a segment runs along the top edge until the URL
     changes (src/app/motion.css). It only sets an attribute. */
  useEffect(() => {
    const root = document.documentElement;
    let frame = 0;
    let timeout = 0;

    const stop = () => {
      root.removeAttribute("data-nav");
      cancelAnimationFrame(frame);
      window.clearTimeout(timeout);
    };

    const onClick = (event: MouseEvent) => {
      if (event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = (event.target as Element | null)?.closest?.<HTMLAnchorElement>("a[href]");
      if (!link || link.hasAttribute("download")) return;
      if (link.target && link.target !== "_self") return;

      const url = new URL(link.href, window.location.href);
      const here = window.location;
      if (url.origin !== here.origin) return;
      if (url.pathname === here.pathname && url.search === here.search) return;

      stop();
      const from = here.href;
      root.setAttribute("data-nav", "pending");
      const watch = () => {
        if (window.location.href !== from) {
          stop();
          return;
        }
        frame = requestAnimationFrame(watch);
      };
      frame = requestAnimationFrame(watch);
      /* A navigation that fails must not leave the bar running. */
      timeout = window.setTimeout(stop, 8_000);
    };

    /* Capture: Next's <Link> cancels the click's default on its way through, so
       by the bubble phase a real navigation looks like one that was called off. */
    document.addEventListener("click", onClick, true);
    return () => {
      document.removeEventListener("click", onClick, true);
      stop();
    };
  }, []);

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    if (!("IntersectionObserver" in window)) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const arriving = entries.filter((entry) => entry.isIntersecting);
        arriving.forEach((entry, index) => {
          const element = entry.target as HTMLElement;
          element.style.setProperty("--rv-i", String(Math.min(index, MAX_STAGGER)));
          element.setAttribute("data-rv", "in");
          observer.unobserve(element);
        });
      },
      { rootMargin: "0px 0px -6% 0px", threshold: 0.01 },
    );

    const scan = () => {
      const path = window.location.pathname;
      if (path.startsWith("/admin") || path.startsWith("/studio")) return;
      const fold = window.innerHeight * FOLD;
      document.querySelectorAll<HTMLElement>(ROOTS).forEach((element) => {
        const state = element.getAttribute("data-rv");
        /* Something an earlier observer tagged and never released (React runs
           this effect twice in development) must be picked up again here, or it
           would stay hidden for good. Observing twice is harmless. */
        if (state === "wait") observer.observe(element);
        if (state !== null) return;
        if (element.closest("[data-rv-off]")) return;
        if (element.parentElement?.closest(BLOCKS)) return;

        /* Already on screen or scrolled past: it stays exactly as the server
           drew it. A hidden element measures 0, so it lands here too. */
        const { top, height } = element.getBoundingClientRect();
        if (top <= fold || height === 0) {
          element.setAttribute("data-rv", "rest");
          return;
        }
        element.setAttribute("data-rv", "wait");
        observer.observe(element);
      });
    };

    scan();

    /* A navigation, a filter, a streamed section: new content is scanned once
       per frame at most, however many nodes changed in it. */
    let queued = 0;
    const mutations = new MutationObserver(() => {
      if (queued) return;
      queued = requestAnimationFrame(() => {
        queued = 0;
        scan();
      });
    });
    mutations.observe(document.body, { childList: true, subtree: true });

    return () => {
      mutations.disconnect();
      observer.disconnect();
      if (queued) cancelAnimationFrame(queued);
    };
  }, []);

  return children;
}
