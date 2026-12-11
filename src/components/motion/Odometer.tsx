import type { CSSProperties, ElementType } from "react";

import { cn } from "@/lib/cn";

/**
 * A number on mechanical wheels: prices, years, counts.
 *
 * Every digit is a strip of 0–9 twice over that rolls up to its value, with the
 * punctuation standing still between the wheels. A server component and pure
 * CSS. The strip rests on the right digit by itself (`--d`), so if the
 * animation never runs the figure is simply correct. The real value is there
 * once, for assistive tech and copy-paste; the wheels are hidden from both.
 *
 * Use it where a number is the point of the view. A line item in a dense table
 * stays plain text: a price nobody can read for a second has failed at its job.
 */
export function Odometer({
  value,
  as,
  delay = 0,
  className,
}: {
  value: string;
  as?: ElementType;
  /** Waits this long before starting, in milliseconds. */
  delay?: number;
  className?: string;
}) {
  const Tag = (as ?? "span") as "span";
  const characters = Array.from(value);
  /* Rightmost wheel finishes last, as on a real counter. */
  const digits = characters.filter((character) => /\d/.test(character)).length;
  let seen = 0;

  return (
    <Tag className={cn("k", className)} style={{ "--k-delay": `${delay}ms` } as CSSProperties}>
      <span className="sr-only">{value}</span>
      <span aria-hidden="true">
        {characters.map((character, index) => {
          if (!/\d/.test(character)) return <span key={index}>{character}</span>;
          const wheel = Math.min(seen, digits);
          seen += 1;
          return (
            <span key={index} className="o-digit">
              <span
                className="o-strip"
                style={{ "--d": Number(character), "--i": wheel } as CSSProperties}
              >
                {STRIP.map((digit, position) => (
                  <span key={position}>{digit}</span>
                ))}
              </span>
            </span>
          );
        })}
      </span>
    </Tag>
  );
}

/* Twice over, so even a 1 travels a full turn of the wheel before it lands. */
const STRIP = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
