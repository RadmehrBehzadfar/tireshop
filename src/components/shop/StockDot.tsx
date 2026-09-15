import { availabilityBadge, type AvailabilityLike } from "@/lib/kaissa/badge";
import { cn } from "@/lib/cn";

import { stockState } from "./format";

export type StockDotTone = "in" | "low" | "out" | "pending";

/** What to print instead of the local stock count. Kaissa mode only. */
export type StockDotOverride = { tone: StockDotTone; label: string };

const TONE: Record<StockDotTone, string> = {
  in: "text-confirm",
  low: "text-torch",
  out: "text-steel",
  pending: "text-steel",
};

/**
 * Kaissa's answer in the same words the dot already speaks (spec section 6.1).
 *
 * `null` availability means Kaissa could not be reached, so the honest thing
 * to say is that we are still checking — never a stale green tick.
 */
export function kaissaStockState(
  availability: (AvailabilityLike & { backorderable: boolean }) | null,
  backorderText: string,
): StockDotOverride {
  if (availability == null) return { tone: "pending", label: "Confirming stock" };
  if (!availability.orderable) return { tone: "out", label: "Not available" };

  const badge = availabilityBadge(availability, backorderText);
  // A service has no shelf to describe, so section 6.1 gives it no badge.
  if (badge == null) return { tone: "in", label: "Available" };
  if (badge.startsWith("Only ")) return { tone: "low", label: badge };
  if (badge === "In stock") return { tone: "in", label: badge };
  // Backorder: the shop can get it, it is simply not on the shelf today.
  return { tone: "low", label: badge };
}

/**
 * Stock, stated plainly. Four is a set, so "in stock" has to mean four are on
 * the shelf — three left says three left rather than showing a green tick and
 * losing the argument at the counter.
 *
 * In Kaissa mode the shop's system owns that answer, so the caller passes an
 * `override` built from a live availability row and the local count is ignored.
 */
export function StockDot({
  stock,
  override = null,
  className,
}: {
  stock: number;
  override?: StockDotOverride | null;
  className?: string;
}) {
  const state = override ?? stockState(stock);
  return (
    <span
      className={cn(
        "inline-flex items-center gap-s-2 font-mono text-[12px] leading-[16px] tracking-[0.08em] uppercase",
        TONE[state.tone],
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "h-[6px] w-[6px] shrink-0",
          state.tone === "in" && "bg-confirm",
          state.tone === "low" && "bg-torch",
          (state.tone === "out" || state.tone === "pending") && "border border-steel",
        )}
      />
      {state.label}
    </span>
  );
}
