"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, ViewTransition, type ReactNode } from "react";

import { InteractiveLogo } from "@/components/brand/InteractiveLogo";
import type { CategorySummary } from "@/components/shop/category-summaries";
import { HeaderSizeSearch } from "@/components/shop/HeaderSizeSearch";
import {
  CurrentBar,
  DESKTOP_MEDIA,
  HEADER_FOCUS_RING,
  RowArrow,
  TiresDrawerSection,
  TiresMenu,
  isSection,
  useRoute,
} from "@/components/shop/TiresMenu";
import { cn } from "@/lib/cn";

/**
 * What the header needs to know about whoever is signed in. Deliberately no
 * email, id or role string: the header only picks a label and a link, and
 * everything handed to a client component is shipped to the browser.
 */
export type HeaderAccount = {
  firstName: string;
  isStaff: boolean;
};

/** Everything after "Tires". Tires itself is the disclosure in TiresMenu. */
const SECTIONS = [
  { href: "/storage", label: "Storage" },
  { href: "/services", label: "Services" },
] as const;

/** The account pages worth a tap from the phone menu. Overview is the row at the top. */
const ACCOUNT_DRAWER_LINKS = [
  { href: "/account/orders", label: "Orders" },
  { href: "/account/storage", label: "Tires in storage" },
  { href: "/account/vehicles", label: "Saved vehicles" },
] as const;

/**
 * Sign in and register bring the customer back to the page they left, so
 * signing in halfway through choosing a tire does not lose the tire. From the
 * homepage there is nothing to come back to, so the server's own landing page
 * applies instead — the account for a customer, the admin for the owner. The
 * server re-checks the path (safeNextPath), so this only has to encode it.
 */
function authHref(base: "/login" | "/register", returnTo: string): string {
  return returnTo === "/" ? base : `${base}?next=${encodeURIComponent(returnTo)}`;
}

function PersonGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" className={cn("h-[16px] w-[16px] shrink-0", className)}>
      <circle cx="8" cy="5" r="3" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="M2 15c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}

/* Runs out under the word on hover. Steel, so Torch stays the current page's. */
const HOVER_RULE =
  "absolute bottom-0 left-0 h-[2px] w-full origin-left scale-x-0 bg-steel group-hover:scale-x-100 motion-safe:transition-transform motion-safe:duration-[320ms] motion-safe:ease-machined";

function NavLink({ href, label, active }: { href: string; label: string; active: boolean }) {
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={cn(
        "group relative flex h-[64px] items-center font-display text-[13px] leading-none font-extrabold tracking-[0.06em] uppercase focus-visible:outline-hidden motion-safe:transition-colors",
        active ? "text-chrome" : "text-steel hover:text-chrome",
      )}
    >
      {label}
      {/* The one accent rule the header is allowed: 2px Torch, under the page
          you are on, never longer than the word it underlines. */}
      {active ? (
        <ViewTransition name="nav-accent" share="nav-accent" default="none">
          <span aria-hidden="true" className="absolute bottom-0 left-0 h-[2px] w-full bg-torch" />
        </ViewTransition>
      ) : (
        <span aria-hidden="true" className={HOVER_RULE} />
      )}
      <span aria-hidden="true" className={HEADER_FOCUS_RING} />
    </Link>
  );
}

/**
 * The account control in the bar. A person glyph everywhere; the words join it
 * from xl, where there is room. Below xl the words are still there for screen
 * readers and voice control, and the accessible name always contains whatever
 * is visible, so "click Amara" and "click Sign in" both work.
 */
function AccountLink({ account, returnTo }: { account: HeaderAccount | null; returnTo: string }) {
  const label = "font-mono text-[12px] leading-[16px] tracking-[0.08em] uppercase xl:whitespace-nowrap";
  return (
    // Chamfer on the inner span, not the link: clip-path would cut the link's
    // own focus ring away.
    <Link href={account ? "/account" : authHref("/login", returnTo)} className="group hidden sm:inline-flex">
      <span className="inline-flex h-[44px] min-w-[44px] items-center justify-center gap-s-2 border chamfer-8 border-edge px-s-3 text-steel group-hover:border-steel group-hover:text-chrome motion-safe:transition-colors">
        <PersonGlyph />
        {account ? (
          <>
            <span className="sr-only">Your account, </span>
            <span className={cn("sr-only xl:not-sr-only", label)}>{account.firstName}</span>
          </>
        ) : (
          <span className={cn("sr-only xl:not-sr-only", label)}>Sign in</span>
        )}
      </span>
    </Link>
  );
}

function DrawerSectionLink({
  href,
  label,
  active,
  onNavigate,
}: {
  href: string;
  label: string;
  active: boolean;
  onNavigate: () => void;
}) {
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      onClick={onNavigate}
      className="group relative flex min-h-[56px] items-center justify-between gap-s-3 border-b border-edge py-s-2 pr-s-2 pl-s-4 font-display text-subhead text-chrome uppercase hover:bg-panel-2 motion-safe:transition-colors"
    >
      {active ? <CurrentBar /> : null}
      {label}
      <RowArrow />
    </Link>
  );
}

/** A full-width bordered button-link for the phone menu's sign-in pair. */
function DrawerButtonLink({
  href,
  onNavigate,
  strong = false,
  children,
}: {
  href: string;
  onNavigate: () => void;
  strong?: boolean;
  children: ReactNode;
}) {
  return (
    <Link href={href} onClick={onNavigate} className="group flex w-full">
      <span
        className={cn(
          "flex min-h-[56px] w-full items-center justify-center border chamfer-8 px-s-3 text-center font-display text-[13px] leading-none font-extrabold tracking-[0.06em] uppercase motion-safe:transition-colors",
          strong
            ? "border-steel text-chrome group-hover:bg-panel-2"
            : "border-edge text-steel group-hover:border-steel group-hover:text-chrome",
        )}
      >
        {children}
      </span>
    </Link>
  );
}

export function Header({
  cartCount,
  categories,
  account,
  signOut,
}: {
  cartCount: number;
  /** Loaded by the shop layout on the server and passed down as plain data. */
  categories: readonly CategorySummary[];
  /** Null when nobody is signed in. */
  account: HeaderAccount | null;
  /** The sign-out form, rendered on the server. Only present when signed in. */
  signOut?: ReactNode;
}) {
  const route = useRoute();
  const { pathname } = route;
  const [open, setOpen] = useState(false);
  const drawerId = useId();
  const accountHeadingId = useId();
  const accountLinksHeadingId = useId();
  const headerRef = useRef<HTMLElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);

  /* A drawer that survives a navigation is a drawer covering the page you just
     asked for. Adjusted during render rather than in an effect: React discards
     this render and immediately re-runs with open=false, so the drawer is never
     painted over the new page — an effect would let one frame through. Keyed on
     the query as well as the path, because Winter to All-season is the same
     path. */
  const [renderedRoute, setRenderedRoute] = useState(route.key);
  if (renderedRoute !== route.key) {
    setRenderedRoute(route.key);
    setOpen(false);
  }

  useEffect(() => {
    if (!open) return;

    const header = headerRef.current;
    const drawer = drawerRef.current;

    // To the top of the drawer — the account, then the categories — so focus
    // order and reading order agree.
    drawer?.querySelector<HTMLElement>("a[href]")?.focus();

    /* The drawer covers the page, so the page must not scroll or take focus
       behind it. Scroll is locked on the root (with the scrollbar's width
       given back so nothing jumps sideways). The header's siblings — skip
       link, main, footer — go inert, which keeps Tab and a screen reader in
       the header and the drawer while the logo, the cart and the button that
       closes the drawer all stay reachable. */
    const root = document.documentElement;
    const body = document.body;
    const previousOverflow = root.style.overflow;
    const previousPadding = body.style.paddingRight;
    const widthBefore = root.clientWidth;
    root.style.overflow = "hidden";
    /* Measured, not inferred: only a classic scrollbar that actually went away
       widens the root. innerWidth minus clientWidth is not that on a phone —
       it also counts any page content wider than the screen, and padding the
       body by it squeezes the whole header. */
    const scrollbar = root.clientWidth - widthBefore;
    if (scrollbar > 0) body.style.paddingRight = `${scrollbar}px`;

    const covered = header?.parentElement
      ? Array.from(header.parentElement.children).filter(
          (element) => element !== header && !element.hasAttribute("inert"),
        )
      : [];
    for (const element of covered) element.setAttribute("inert", "");

    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      setOpen(false);
      toggleRef.current?.focus();
    }

    function onPointerDown(event: PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (drawerRef.current?.contains(target) || toggleRef.current?.contains(target)) return;
      setOpen(false);
    }

    // The drawer is lg:hidden. Widen past it and it must not keep the page locked.
    const desktop = window.matchMedia(DESKTOP_MEDIA);
    function onViewportChange() {
      if (desktop.matches) setOpen(false);
    }

    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    desktop.addEventListener("change", onViewportChange);

    return () => {
      root.style.overflow = previousOverflow;
      body.style.paddingRight = previousPadding;
      for (const element of covered) element.removeAttribute("inert");
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
      desktop.removeEventListener("change", onViewportChange);
    };
  }, [open]);

  const close = () => setOpen(false);
  const tiresActive = isSection(pathname, "/tires") || isSection(pathname, "/fitment");

  return (
    <header ref={headerRef} className="header-step sticky top-0 z-40 border-b border-edge bg-panel">
      <div className="mx-auto flex h-[64px] max-w-[1400px] items-center gap-s-5 px-s-4 lg:px-s-7">
        <Link
          href="/"
          aria-label="BandB, home"
          className="flex h-[44px] shrink-0 items-center text-chrome"
        >
          <InteractiveLogo variant="horizontal" size={26} behavior="hover" title={null} />
        </Link>

        <nav aria-label="Main" className="hidden self-stretch lg:flex">
          <ul className="flex items-stretch gap-s-6">
            <li className="flex">
              <TiresMenu categories={categories} sectionActive={tiresActive} />
            </li>
            {SECTIONS.map((item) => (
              <li key={item.href} className="flex">
                <NavLink href={item.href} label={item.label} active={isSection(pathname, item.href)} />
              </li>
            ))}
          </ul>
        </nav>

        <div className="ml-auto flex items-center gap-s-2">
          <HeaderSizeSearch variant="inline" className="hidden md:block" />

          {account?.isStaff ? (
            <Link href="/admin" className="group hidden xl:inline-flex">
              <span className="inline-flex h-[44px] items-center border chamfer-8 border-edge px-s-3 font-mono text-[12px] leading-[16px] tracking-[0.08em] whitespace-nowrap text-steel uppercase group-hover:border-steel group-hover:text-chrome motion-safe:transition-colors">
                Shop admin
              </span>
            </Link>
          ) : null}

          <AccountLink account={account} returnTo={route.key} />

          {/* Chamfer on the inner span, not the link: clip-path would cut the
              link's own focus ring away. */}
          <Link
            href="/cart"
            aria-current={isSection(pathname, "/cart") ? "page" : undefined}
            className="group inline-flex"
          >
            <span
              className={cn(
                "inline-flex h-[44px] items-center gap-s-2 border chamfer-8 px-s-3 font-mono text-[12px] leading-[16px] tracking-[0.08em] uppercase motion-safe:transition-colors",
                cartCount > 0
                  ? "border-torch text-chrome"
                  : "border-edge text-steel group-hover:border-steel group-hover:text-chrome",
              )}
            >
              <span>Cart</span>
              {/* Keyed on the value: a change remounts it, and it rolls in. */}
              <span key={cartCount} className={cn("count-roll font-bold", cartCount > 0 ? "text-torch" : "text-steel")}>
                {cartCount}
              </span>
              <span className="sr-only">
                {cartCount === 1 ? "1 item in your cart" : `${cartCount} items in your cart`}
              </span>
            </span>
          </Link>

          <button
            ref={toggleRef}
            type="button"
            aria-expanded={open}
            aria-controls={drawerId}
            onClick={() => setOpen((value) => !value)}
            className="group inline-flex cursor-pointer lg:hidden"
          >
            <span className="inline-flex h-[44px] w-[44px] items-center justify-center border chamfer-8 border-edge text-steel group-hover:border-steel group-hover:text-chrome motion-safe:transition-colors">
              {/* One steady name; aria-expanded says whether it is open. */}
              <span className="sr-only">Menu</span>
              <svg viewBox="0 0 18 14" className="h-[14px] w-[18px]" aria-hidden="true">
                {open ? (
                  <>
                    <path d="M2 2 16 12" stroke="currentColor" strokeWidth="1.8" />
                    <path d="M16 2 2 12" stroke="currentColor" strokeWidth="1.8" />
                  </>
                ) : (
                  <>
                    <path d="M0 1.5h18" stroke="currentColor" strokeWidth="1.8" />
                    <path d="M0 7h18" stroke="currentColor" strokeWidth="1.8" />
                    <path d="M0 12.5h18" stroke="currentColor" strokeWidth="1.8" />
                  </>
                )}
              </svg>
            </span>
          </button>
        </div>
      </div>

      {/* Hangs from the sticky header and fills the rest of the screen; long
          content scrolls inside it, never the page behind. */}
      <div
        ref={drawerRef}
        id={drawerId}
        hidden={!open}
        className="panel-open absolute inset-x-0 top-full h-[calc(100dvh-64px)] overflow-y-auto overscroll-contain border-t border-edge bg-panel lg:hidden"
      >
        <nav aria-label="Main" className="mx-auto max-w-[1400px] px-s-4 pt-s-5 pb-s-8">
          {/* The account first: on a phone the menu is the only place it lives. */}
          <section aria-labelledby={accountHeadingId} className="mb-s-6">
            <h2 id={accountHeadingId} className="font-mono text-mono-label text-steel uppercase">
              {account ? "Signed in" : "Your account"}
            </h2>

            {account ? (
              <ul className="mt-s-3 border-t border-edge">
                <li>
                  <Link
                    href="/account"
                    onClick={close}
                    className="group relative flex min-h-[64px] items-center gap-s-4 border-b border-edge py-s-3 pr-s-2 pl-s-4 hover:bg-panel-2 motion-safe:transition-colors"
                  >
                    <PersonGlyph className="text-steel" />
                    <span className="min-w-0 flex-1">
                      <span className="block font-display text-subhead text-chrome uppercase">
                        {account.firstName}
                      </span>
                      <span className="mt-s-1 block text-body text-steel">My account</span>
                    </span>
                    <RowArrow />
                  </Link>
                </li>
              </ul>
            ) : (
              <>
                <p className="mt-s-2 text-small text-steel">
                  Track your orders and the tires we are storing for you.
                </p>
                <ul className="mt-s-3 grid grid-cols-2 gap-s-2">
                  <li className="flex">
                    <DrawerButtonLink href={authHref("/login", route.key)} onNavigate={close} strong>
                      Sign in
                    </DrawerButtonLink>
                  </li>
                  <li className="flex">
                    <DrawerButtonLink href={authHref("/register", route.key)} onNavigate={close}>
                      Create account
                    </DrawerButtonLink>
                  </li>
                </ul>
              </>
            )}
          </section>

          <TiresDrawerSection categories={categories} onNavigate={close} />

          <ul className="mt-s-6 border-t border-edge">
            {SECTIONS.map((item) => (
              <li key={item.href}>
                <DrawerSectionLink
                  href={item.href}
                  label={item.label}
                  active={isSection(pathname, item.href)}
                  onNavigate={close}
                />
              </li>
            ))}
          </ul>

          {account ? (
            <section aria-labelledby={accountLinksHeadingId} className="mt-s-6">
              <h2 id={accountLinksHeadingId} className="font-mono text-mono-label text-steel uppercase">
                Your account
              </h2>
              <ul className="mt-s-3 border-t border-edge">
                {ACCOUNT_DRAWER_LINKS.map((item) => (
                  <li key={item.href}>
                    <DrawerSectionLink
                      href={item.href}
                      label={item.label}
                      active={false}
                      onNavigate={close}
                    />
                  </li>
                ))}
                {account.isStaff ? (
                  <li>
                    <DrawerSectionLink href="/admin" label="Shop admin" active={false} onNavigate={close} />
                  </li>
                ) : null}
                {signOut ? <li>{signOut}</li> : null}
              </ul>
            </section>
          ) : null}
        </nav>
      </div>
    </header>
  );
}

export default Header;
