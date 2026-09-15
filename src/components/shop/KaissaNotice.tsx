import type { ReactNode } from "react";

import { cn } from "@/lib/cn";

/**
 * The storefront's plain notices: the Ontario recycling fee, and the handful
 * of things the shop's system can tell us that a shopper has to hear.
 *
 * No colour beyond a single hairline rule — Torch is reserved for the thing
 * you are meant to press. Every string here is ours, written plainly. Kaissa's
 * own `userMessage` is passed in as `children` and rendered as text, never as
 * markup (hard rule 9).
 */

/**
 * Ontario's tire stewardship fee. The shop charges it at the counter, because
 * Kaissa refuses to list a fee on a web channel and putting it into shipping
 * or tax would record the shop's money under the wrong name (spec section 7).
 * Every price on the site has to say so.
 */
export const RECYCLING_FEE_NOTE = "Tire recycling fee charged in store.";

/** The one-line version that sits under a price. */
export function RecyclingFeeNote({ className }: { className?: string }) {
  return (
    <p className={cn("font-mono text-[11px] leading-[16px] tracking-[0.18em] text-steel uppercase", className)}>
      {RECYCLING_FEE_NOTE}
    </p>
  );
}

export type NoticeTone = "quiet" | "attention";

/**
 * A short block of plain text set off from the page. `attention` gets the
 * Torch rule because something is actually blocked; `quiet` is a rule in the
 * hairline grey, for "we are still checking".
 */
export function KaissaNotice({
  title,
  tone = "quiet",
  className,
  children,
}: {
  title?: string;
  tone?: NoticeTone;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "border-l-2 bg-panel px-s-5 py-s-4",
        tone === "attention" ? "border-torch" : "border-edge",
        className,
      )}
    >
      {title ? (
        <p
          className={cn(
            "font-mono text-mono-label uppercase",
            tone === "attention" ? "text-torch" : "text-steel",
          )}
        >
          {title}
        </p>
      ) : null}
      <div className={cn("max-w-[64ch] text-small text-steel", title ? "mt-s-2" : undefined)}>
        {children}
      </div>
    </div>
  );
}

/**
 * Kaissa did not answer this render. Listing pages may still show the last
 * synced catalogue, but nothing can be added to a cart without a fresh
 * `orderable: true` (spec section 8).
 */
export function AvailabilityPendingNotice({ className }: { className?: string }) {
  return (
    <KaissaNotice title="Availability being confirmed" className={className}>
      We could not reach the shop&rsquo;s system just now, so what you see below is the last
      catalogue we read from it. Prices are right; stock may not be. Nothing can be added to a cart
      until it answers again — try once more in a minute, or call the shop.
    </KaissaNotice>
  );
}

/** Kaissa mode is on but the catalogue has never been synced. */
export function CatalogueNotSyncedNotice({ className }: { className?: string }) {
  return (
    <KaissaNotice title="Catalogue not loaded yet" tone="attention" className={className}>
      The shop&rsquo;s system has not been read yet, so there is nothing to list. This is a setup
      step, not a sold-out shelf — run the catalogue sync and the tires appear here.
    </KaissaNotice>
  );
}

export default KaissaNotice;
