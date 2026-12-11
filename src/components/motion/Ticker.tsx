import { Fragment } from "react";

import { cn } from "@/lib/cn";

/**
 * A band of display type that runs on its own clock and with the page's scroll.
 * Decoration restating something the page already says in words, so the moving
 * copy is hidden from assistive tech and the sentence is given once, plainly.
 */
export function Ticker({ items, label, className }: { items: readonly string[]; label: string; className?: string }) {
  const track = (
    <span className="ticker-track" aria-hidden="true">
      {items.map((item, index) => (
        <Fragment key={item}>
          <span className={cn("whitespace-nowrap", index % 2 === 1 && "ticker-outline")}>{item}</span>
          <span className="size-s-3 shrink-0 bg-torch" />
        </Fragment>
      ))}
    </span>
  );

  return (
    <div className={cn("overflow-clip", className)}>
      <p className="sr-only">{label}</p>
      <div className="ticker-scroll">
        <div className="ticker font-display text-display-xl text-chrome uppercase">
          {track}
          {track}
          {track}
        </div>
      </div>
    </div>
  );
}
