import type { ReactNode } from "react";

import { Button, Chip, SpecBadge } from "@/components/ui";
import { cn } from "@/lib/cn";

import { Kinetic } from "./Kinetic";

/**
 * The storage pitch, told by the tire itself.
 *
 * As written here this is simply a section: a headline and four numbered steps,
 * fully readable with nothing running. TireJourney adds data-live to it, and the
 * CSS in src/app/motion.css pins it to the screen and shows one panel at a time
 * while the page's scroll drives the tire through the same four steps.
 *
 * The bay code and appointment times are illustrations of the board, not live
 * data: nobody's booking or rack is being shown.
 */

const RACK_ROWS = 3;
const RACK_COLUMNS = 5;
/** The cell the tire rolls into. Middle row, right of centre. */
const RACK_TARGET = 8;
/** The bays already holding somebody's set. */
const RACKED = [0, 2, 3, 6, 9, 11, 14];

function Step({
  index,
  title,
  body,
  children,
}: {
  index: string;
  title: string;
  body: string;
  children?: ReactNode;
}) {
  return (
    <li data-panel className="flex flex-col gap-s-3 lg:gap-s-4">
      <Kinetic mode="chars" as="p" text={`Step ${index}`} className="font-mono text-mono-label text-torch uppercase" />
      <Kinetic mode="words" as="h3" text={title} className="font-display text-heading text-chrome lg:text-display-l" />
      <p className="max-w-[44ch] text-body text-steel">{body}</p>
      {children ? <div className="mt-s-1 flex flex-wrap items-center gap-s-2">{children}</div> : null}
    </li>
  );
}

export function ChangeoverScene({ eyebrow, title, lede }: { eyebrow: string; title: readonly string[]; lede: string }) {
  const cells = Array.from({ length: RACK_ROWS * RACK_COLUMNS }, (_, index) => index);

  return (
    <section
      data-changeover
      data-rv-off
      aria-label="How a changeover works"
      className="pointer-events-none relative z-[31]"
    >
      <div className="co-stage mx-auto max-w-[1400px] px-s-4 py-s-9 md:px-s-7 [[data-live]_&]:py-s-3">
        <div className="co-rail" aria-hidden="true">
          {[0, 1, 2, 3, 4].map((tick) => (
            <span key={tick} data-tick className="co-tick" />
          ))}
        </div>

        <ol className="co-panels pointer-events-auto">
          <li data-panel className="flex flex-col gap-s-3 lg:gap-s-4">
            <Kinetic mode="chars" as="p" text={eyebrow} className="font-mono text-mono-label text-torch uppercase" />
            <Kinetic mode="lines" as="h2" lines={title} className="font-display text-heading text-chrome lg:text-display-l" />
            <p className="max-w-[54ch] text-body text-steel">{lede}</p>
          </li>

          <Step index="01" title="Book a changeover" body="Pick a slot online. Ten minutes, not a Saturday.">
            <Chip>08:30</Chip>
            <Chip active>10:15</Chip>
            <Chip>13:00</Chip>
            <Chip>15:45</Chip>
          </Step>

          <Step index="02" title="We swap the set" body="Off, on, balanced, torqued. Usually under an hour.">
            <SpecBadge label="Off" value="TORCH W-1" chamfered />
            <SpecBadge label="On" value="TORCH A-3" chamfered />
          </Step>

          <Step index="03" title="We rack the other set" body="Washed, bagged, logged to a bay code.">
            <SpecBadge label="Bay" value="R-14-08" chamfered />
          </Step>

          <Step index="04" title="Next season, repeat" body="We text you before the weather turns.">
            <div className="pointer-events-auto">
              <Button href="/storage" variant="secondary">
                What storage costs
              </Button>
            </div>
          </Step>
        </ol>

        <div className="co-bay" aria-hidden="true">
          <div className="co-bay-slot relative" data-tire-slot="bay">
            <div className="co-rack">
              {cells.map((cell) => (
                <div
                  key={cell}
                  className={cn("font-mono text-mono-label", cell === RACK_TARGET ? "text-chrome" : "text-edge")}
                >
                  <span className={cn(cell !== RACK_TARGET && "hidden md:inline")}>R-14-{String(cell).padStart(2, "0")}</span>
                  {cell === RACK_TARGET ? (
                    <div data-tire-slot="rack" className="absolute inset-x-[10%] bottom-[2%] aspect-square" />
                  ) : RACKED.includes(cell) ? (
                    <svg viewBox="0 0 40 40" fill="none" stroke="currentColor" strokeWidth="1" className="co-rack-set">
                      <ellipse cx="20" cy="20" rx="15" ry="19" />
                      <ellipse cx="22" cy="20" rx="8" ry="11" />
                    </svg>
                  ) : null}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
