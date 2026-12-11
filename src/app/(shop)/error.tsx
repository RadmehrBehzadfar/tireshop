"use client";

import { SHOP } from "@/components/shop/shop-info";
import { Button, Rule } from "@/components/ui";

/**
 * What a storefront page shows when it fails on the server: a database blip,
 * a Kaissa timeout that escaped its handler, a bug (P-059).
 *
 * It sits INSIDE the shop layout, so the header, the menu, the footer with the
 * shop's address and phone, and the assistant all stay on screen; only the
 * page area is replaced. The layout's own reads fail soft for the same reason
 * (src/app/(shop)/layout.tsx). If the layout itself throws, the root boundary
 * (src/app/error.tsx) takes over with its own minimal chrome.
 *
 * `retry` refreshes the page's server data and then re-renders it: the fault
 * was on the server, so re-rendering the same failed payload would only fail
 * again. The error's text is not shown — in production Next replaces a server
 * error's message with a generic one — but its digest is, because that is what
 * matches this failure to its line in the server log when the customer calls.
 */
export default function ShopError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  return (
    <section className="mx-auto flex max-w-[1400px] justify-center px-s-4 py-s-9 md:px-s-7">
      <div className="flex w-full max-w-[560px] flex-col gap-s-6">
        <header className="flex flex-col gap-s-3">
          <span className="font-mono text-mono-label uppercase text-steel">Something broke</span>
          <h1 className="text-heading text-chrome">That page did not load</h1>
          <Rule kind="accent" />
        </header>

        <p className="text-body text-steel">
          The fault is on our side, not yours, and it has been logged. It is often momentary — try
          again. If you were part-way through an order, check your account or call us before placing
          it again, so it is not booked twice.
        </p>

        <div className="flex flex-wrap gap-s-3">
          <Button onClick={() => retry()}>Try again</Button>
          <Button variant="secondary" href="/">
            Back to the shop
          </Button>
        </div>

        <p className="text-small text-steel">
          Rather talk to someone? Call the shop on{" "}
          <a href={SHOP.phoneHref} className="font-mono text-chrome hover:text-torch">
            {SHOP.phone}
          </a>
          .
        </p>

        {error.digest ? (
          <p className="font-mono text-mono-label uppercase text-steel">Reference {error.digest}</p>
        ) : null}
      </div>
    </section>
  );
}
