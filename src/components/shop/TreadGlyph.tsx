import type { CSSProperties, ReactElement } from "react";

import { cn } from "@/lib/cn";

/**
 * A flat tread band for the catalogue card.
 *
 * There is no photography in this kit and the real 3D tire is ~100k triangles
 * a copy, which is not something to put twenty-four of on one page. This is
 * the same three tread programmes read as a plan view: the winter V, the five
 * touring ribs, the staggered all-terrain rows. Procedural, no asset weight,
 * and it gives a card an identity without pretending to be a product photo.
 */

export type TreadPattern = "winter" | "touring" | "allterrain";

function Winter() {
  const pitches = Array.from({ length: 16 }, (_, i) => i - 4);
  return (
    <>
      {pitches.map((i) => {
        const y = i * 20 - 8;
        return (
          <g key={i}>
            <path d={`M6 ${y} L44 ${y + 12} L44 ${y + 25} L6 ${y + 13} Z`} fill="currentColor" />
            <path d={`M52 ${y + 14} L90 ${y + 2} L90 ${y + 15} L52 ${y + 27} Z`} fill="currentColor" />
            <path d={`M98 ${y} L136 ${y + 12} L136 ${y + 25} L98 ${y + 13} Z`} fill="currentColor" />
          </g>
        );
      })}
    </>
  );
}

function Touring() {
  const ribs = [4, 30, 56, 82, 108];
  return (
    <>
      {ribs.map((x) => (
        <rect key={x} x={x} y={-64} width={22} height={276} fill="currentColor" />
      ))}
      {Array.from({ length: 19 }, (_, i) => (
        <rect key={`s${i}`} x={30} y={(i - 4) * 15} width={22} height={4} fill="var(--color-panel-2)" />
      ))}
      {Array.from({ length: 19 }, (_, i) => (
        <rect key={`t${i}`} x={82} y={(i - 4) * 15 + 7} width={22} height={4} fill="var(--color-panel-2)" />
      ))}
    </>
  );
}

function AllTerrain() {
  const rows = Array.from({ length: 11 }, (_, i) => i - 4);
  return (
    <>
      {rows.map((i) => {
        const y = i * 30;
        return (
          <g key={i}>
            <rect x={2} y={y} width={38} height={22} fill="currentColor" />
            <rect x={48} y={y + 15} width={38} height={22} fill="currentColor" />
            <rect x={94} y={y} width={38} height={22} fill="currentColor" />
          </g>
        );
      })}
    </>
  );
}

/* How far each pattern moves before it repeats, in viewBox units. */
const PITCH: Record<TreadPattern, number> = { winter: 20, touring: 15, allterrain: 30 };

const RENDERERS: Record<TreadPattern, () => ReactElement> = {
  winter: Winter,
  touring: Touring,
  allterrain: AllTerrain,
};

export function TreadGlyph({
  pattern,
  className,
}: {
  pattern: TreadPattern;
  className?: string;
}) {
  const Pattern = RENDERERS[pattern] ?? Touring;
  return (
    <div className={cn("overflow-hidden bg-panel-2", className)} aria-hidden="true">
      <svg
        viewBox="0 0 136 200"
        preserveAspectRatio="xMidYMid slice"
        className="h-full w-full text-edge"
      >
        <g className="tread-belt" style={{ "--pitch": PITCH[pattern] ?? 15 } as CSSProperties}>
          <Pattern />
        </g>
      </svg>
    </div>
  );
}
