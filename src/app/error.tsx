"use client";

import Link from "next/link";

import { Logo } from "@/components/brand/Logo";
import { SHOP } from "@/components/shop/shop-info";
import { Button, Rule } from "@/components/ui";

/**
 * What a customer sees when a page fails on the server: a database blip, a
 * Kaissa timeout that escaped its handler, a bug. It replaces the page from
 * the failing segment down, inside the root layout — so it works for the
 * shop, the account area and the back office alike, and even when the shop's
 * own layout (which reads the cart and the catalogue) is the thing that failed.
 *
 * It offers the three ways forward a person actually has: try again, go back
 * to the shop, or ring the shop. The error itself is not shown — in
 * production Next replaces a server error's message with a generic one — but
 * its digest is, because that is what matches this failure to its line in the
 * server log (instrumentation.ts logs every one) when the customer calls.
 */
export default function ErrorPage({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  return (
    <div className="flex min-h-screen flex-col bg-void">
      <header className="border-b border-edge">
        <div className="mx-auto flex max-w-[1400px] items-center justify-between gap-s-4 px-s-4 py-s-4 md:px-s-7">
          <Link href="/" aria-label={`${SHOP.operatingName} home`} className="inline-flex">
            <Logo variant="horizontal" size={28} title={null} />
          </Link>
        </div>
      </header>

      <main className="flex grow justify-center px-s-4 py-s-7 md:px-s-7 md:py-s-9">
        <div className="flex w-full max-w-[560px] flex-col gap-s-6">
          <header className="flex flex-col gap-s-3">
            <span className="font-mono text-mono-label uppercase text-steel">Something broke</span>
            <h1 className="text-heading text-chrome">That page did not load</h1>
            <Rule kind="accent" />
          </header>

          <p className="text-body text-steel">
            The fault is on our side, not yours, and it has been logged. It is often
            momentary — try again. If you were part-way through an order, check your
            account or call us before placing it again, so it is not booked twice.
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
      </main>
    </div>
  );
}
