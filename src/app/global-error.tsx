"use client";

import { SHOP } from "@/components/shop/shop-info";
import { Button } from "@/components/ui";

import "./globals.css";

/**
 * The last resort: the root layout itself failed, so there is no <html>, no
 * fonts and no app around this. It brings its own document and the global
 * stylesheet, and keeps to leaf components with no data behind them — nothing here
 * may depend on the code that just broke.
 *
 * "Back to the shop" is a plain link, not a client-side navigation, so it
 * works even if the page's scripts never ran.
 */
export default function GlobalError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  return (
    <html lang="en">
      <body className="bg-void">
        <title>{`Something broke · ${SHOP.operatingName}`}</title>
        <main className="flex min-h-screen justify-center px-s-4 py-s-9 md:px-s-7">
          <div className="flex w-full max-w-[560px] flex-col gap-s-5">
            <span className="font-mono text-mono-label uppercase text-steel">{SHOP.operatingName}</span>
            <h1 className="text-heading text-chrome">The shop did not load</h1>
            <p className="text-body text-steel">
              The fault is on our side and it has been logged. Try again in a moment, or
              call the shop on{" "}
              <a href={SHOP.phoneHref} className="font-mono text-chrome hover:text-torch">
                {SHOP.phone}
              </a>
              .
            </p>
            <div className="flex flex-wrap items-center gap-s-5">
              <Button onClick={() => retry()}>Try again</Button>
              {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- a full page load is the point: the app shell is broken */}
              <a href="/" className="font-mono text-mono-label uppercase text-torch hover:text-chrome">
                Back to the shop &rarr;
              </a>
            </div>
            {error.digest ? (
              <p className="font-mono text-mono-label uppercase text-steel">Reference {error.digest}</p>
            ) : null}
          </div>
        </main>
      </body>
    </html>
  );
}
