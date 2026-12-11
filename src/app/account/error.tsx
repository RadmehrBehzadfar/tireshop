"use client";

import { SHOP } from "@/components/shop/shop-info";
import { Button, Rule } from "@/components/ui";

/**
 * What an account page shows when it fails on the server (P-059).
 *
 * It replaces the page area only: the account layout — its header, the
 * account menu and sign-out — stays, so the customer can move to another part
 * of their account or sign out instead of facing a bare error page. `retry`
 * refreshes the page's server data before re-rendering it. The digest, not the
 * message, is shown: it is what finds this failure in the server log.
 */
export default function AccountError({
  error,
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  return (
    <div className="flex max-w-[560px] flex-col gap-s-6">
      <header className="flex flex-col gap-s-3">
        <span className="font-mono text-mono-label uppercase text-steel">Something broke</span>
        <h1 className="text-heading text-chrome">This part of your account did not load</h1>
        <Rule kind="accent" />
      </header>

      <p className="text-body text-steel">
        The fault is on our side and it has been logged. Try again, or use the menu to go somewhere
        else in your account. If you had just saved a change, check it went through before making it
        again.
      </p>

      <div className="flex flex-wrap gap-s-3">
        <Button onClick={() => retry()}>Try again</Button>
        <Button variant="secondary" href="/account">
          Account overview
        </Button>
      </div>

      <p className="text-small text-steel">
        Something you need now? Call the shop on{" "}
        <a href={SHOP.phoneHref} className="font-mono text-chrome hover:text-torch">
          {SHOP.phone}
        </a>
        .
      </p>

      {error.digest ? (
        <p className="font-mono text-mono-label uppercase text-steel">Reference {error.digest}</p>
      ) : null}
    </div>
  );
}
