import { unstable_rethrow } from "next/navigation";
import type { ReactNode } from "react";

import { SignOutRow } from "@/components/auth/SignOutRow";
import { ChatLauncher } from "@/components/chat/ChatLauncher";
import { Footer } from "@/components/shop/Footer";
import { Header, type HeaderAccount } from "@/components/shop/Header";
import { cartItemCount } from "@/components/shop/cart";
import { loadCategorySummaries } from "@/components/shop/category-summaries";
import { getSession, isStaff } from "@/lib/auth/session";
import { log } from "@/lib/platform/log";
import { isDemo } from "@/lib/platform/settings";

/** `read`, or `fallback` (logged) when it fails for any reason that is not Next's own. */
async function softly<T>(event: string, read: Promise<T>, fallback: T): Promise<T> {
  try {
    return await read;
  } catch (error) {
    unstable_rethrow(error);
    log.error(event, error);
    return fallback;
  }
}

/**
 * The storefront chrome. Every customer-facing page sits inside it.
 *
 * The cart count is read from the cookie-backed cart on every request, which
 * makes the whole group dynamic. That is the right trade here: the catalogue is
 * database-driven anyway, and a stale badge over a full cart is the one bit of
 * staleness a shopper notices immediately.
 *
 * The header's Tires menu shows live stock counts and entry prices for all six
 * categories, so those are loaded here too — in parallel with the cart — and
 * handed to the client header as plain data. The loaders are server-only; the
 * header imports only their types.
 *
 * The session is read here as well, so the header can offer "Sign in" or the
 * customer's account. Only a first name and a staff flag cross to the client,
 * and the sign-out form is rendered on the server and passed down whole, so the
 * header never imports the auth actions.
 *
 * ── FAIL SOFT ───────────────────────────────────────────────────────────────
 * This layout wraps every storefront page, so a throw here takes down all of
 * them at once, chrome included — no header, no phone number (P-059): only the
 * root boundary (src/app/error.tsx, minimal chrome) can catch it. Each read
 * therefore falls back on its own: no badge, a menu without counts, the
 * "Sign in" link. A failing PAGE is caught by ./error.tsx, which renders
 * inside this layout, so the header, footer and phone number stay on screen. Logged by event name
 * only: a failed query's message carries its parameters. Next's own control
 * flow (the dynamic-rendering bailout cookies() throws while prerendering,
 * redirects) is rethrown untouched by `softly`.
 * ────────────────────────────────────────────────────────────────────────────
 */
export default async function ShopLayout({ children }: { children: ReactNode }) {
  const [cartCount, categories, session] = await Promise.all([
    softly("shop.layout.cart_count_failed", cartItemCount(), 0),
    softly("shop.layout.categories_failed", loadCategorySummaries(), []),
    softly("shop.layout.session_failed", getSession(), null),
  ]);

  const account: HeaderAccount | null = session
    ? { firstName: session.name.trim().split(/\s+/)[0] || "Account", isStaff: isStaff(session) }
    : null;

  return (
    <div className="flex min-h-screen flex-col bg-void">
      <a
        href="#shop-main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-s-4 focus:top-s-4 focus:z-50 focus:border focus:border-torch focus:bg-panel focus:px-s-4 focus:py-s-2 focus:font-mono focus:text-mono-label focus:text-chrome focus:uppercase"
      >
        Skip to content
      </a>
      <Header
        cartCount={cartCount}
        categories={categories}
        account={account}
        signOut={session ? <SignOutRow /> : null}
      />
      <main id="shop-main" className="flex-1">
        {children}
      </main>
      <Footer demo={isDemo()} />
      {/* Storefront only. The admin and account areas have their own chrome,
          and an assistant that can read one customer's orders has no business
          floating over the owner's dashboard. */}
      <ChatLauncher />
    </div>
  );
}
