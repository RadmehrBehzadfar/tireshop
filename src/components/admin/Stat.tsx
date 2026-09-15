import type { ReactNode } from "react";

import { cn } from "@/lib/cn";

/**
 * The figure grid.
 *
 * Lifted from the brand board's card grid: a 1px gap over an Edge-coloured
 * background, so the gap *is* the divider line. No borders between tiles, no
 * shadow, no rounded corners — the same construction as the swatch grid, at
 * admin density.
 */
const COLUMN_CLASSES: Record<number, string> = {
  2: "grid-cols-1 sm:grid-cols-2",
  3: "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3",
  4: "grid-cols-2 lg:grid-cols-4",
  5: "grid-cols-2 md:grid-cols-3 lg:grid-cols-5",
  6: "grid-cols-2 md:grid-cols-3 lg:grid-cols-6",
};

export function StatGrid({
  columns = 4,
  children,
  className,
}: {
  columns?: 2 | 3 | 4 | 5 | 6;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "chamfer-14 grid gap-px border border-edge bg-edge",
        COLUMN_CLASSES[columns],
        className,
      )}
    >
      {children}
    </div>
  );
}

export function StatTile({
  label,
  value,
  hint,
  accent = false,
  children,
}: {
  label: ReactNode;
  value: ReactNode;
  hint?: ReactNode;
  /** One tile per view may carry the Torch figure. Use it for the headline number. */
  accent?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="min-w-0 bg-panel p-s-4">
      <p className="font-mono text-mono-label uppercase text-steel">{label}</p>
      <p
        className={cn(
          "mt-s-2 truncate font-mono text-heading tracking-[0.01em]",
          accent ? "text-torch" : "text-chrome",
        )}
      >
        {value}
      </p>
      {hint != null && <p className="mt-s-1 text-small text-steel">{hint}</p>}
      {children}
    </div>
  );
}

/**
 * A period-on-period change. Stated as the plain arithmetic it is, with the
 * comparison named, because "+18%" with no denominator is marketing.
 */
export function Delta({
  current,
  previous,
  label,
}: {
  current: number;
  previous: number;
  label: string;
}) {
  if (previous <= 0) {
    return <span className="text-steel">no comparable {label}</span>;
  }
  const change = Math.round(((current - previous) * 100) / previous);
  const sign = change > 0 ? "+" : "";
  return (
    <span className={change >= 0 ? "text-confirm" : "text-steel"}>
      {sign}
      {change}% vs {label}
    </span>
  );
}

/** Basis points as a percentage, for margin and discount shares. */
export function formatBps(bps: number, digits = 1): string {
  return `${(bps / 100).toFixed(digits)}%`;
}
