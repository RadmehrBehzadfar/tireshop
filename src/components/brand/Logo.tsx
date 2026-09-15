import type { ReactElement, ReactNode, SVGProps } from "react";

/**
 * Fahrenheit Tire logo system.
 *
 * The mark is the chamfered plate from section 07 of the brand board, reproduced
 * verbatim. The wordmark is Archivo 900 and JetBrains Mono 500 converted to path
 * outlines, so the lockups render identically whether or not the webfonts have
 * loaded — no FOUT, no fallback-metric reflow, and the same geometry the
 * public/logo-*.svg files ship to print and cut vendors.
 *
 * See ./README.md for clear space, minimum sizes and placement rules.
 */

export type LogoVariant = "primary" | "horizontal" | "stacked" | "icon" | "mono";

export interface LogoProps extends Omit<SVGProps<SVGSVGElement>, "width" | "height"> {
  variant?: LogoVariant;
  /** Rendered height of the mark in px. Everything in the lockup scales from it. */
  size?: number;
  /** Accessible name. Pass null when the logo sits beside the same words in text. */
  title?: string | null;
}

/* ------------------------------------------------------------------ colour */

// Torch is locked: the degree mark and the F terminal are never another colour.
// The Chrome-valued parts take currentColor so one component serves Chrome on
// Void, Void on Chrome and an all-Torch treatment.
const TORCH = "var(--color-torch, #ff5b04)";
const STEEL = "var(--color-steel, #8a99a8)";

/* -------------------------------------------------------------------- mark */

// Verbatim board geometry, 96-unit square. The plate is an octagon with all four
// corners chamfered 11 units — the mark's own construction, distinct from the
// two-corner chamfer used on UI surfaces.
const PLATE = "M14 3 H82 L93 14 V82 L82 93 H14 L3 82 V14 Z";
// At 24px and below the plate is pulled in a unit and thickened and the F
// fattened, otherwise the counters close up. Also the board's own geometry.
const PLATE_SMALL = "M14 4 H82 L92 14 V82 L82 92 H14 L4 82 V14 Z";

type Bar = { x: number; y: number; w: number; h: number };

const F_BARS = {
  stem: { x: 30, y: 24, w: 13, h: 48 },
  arm: { x: 30, y: 24, w: 27, h: 12 },
  terminal: { x: 57, y: 24, w: 9, h: 12 },
  bar: { x: 30, y: 43, w: 26, h: 11 },
  // Single colour: arm and terminal merge into one bar.
  armFull: { x: 30, y: 24, w: 36, h: 12 },
};

const F_BARS_SMALL = {
  stem: { x: 32, y: 26, w: 15, h: 44 },
  arm: { x: 32, y: 26, w: 25, h: 14 },
  terminal: { x: 57, y: 26, w: 11, h: 14 },
  bar: { x: 32, y: 46, w: 24, h: 13 },
  armFull: { x: 32, y: 26, w: 36, h: 14 },
};

type Weight = { stroke: number; small: boolean; terminal: boolean };

/**
 * Plate stroke thickens as the mark shrinks, per the board's own samples
 * (60/72px lockup mark → 4.5, 64px icon → 5, 44px → 5.5, 40px → 7, 24px → 10 on
 * the pulled-in plate). A mark standing alone is drawn a half unit heavier than
 * the same mark inside a lockup, where the wordmark carries some of the weight.
 * Below 24px the F drops its orange terminal: at that size the 9-unit block is
 * under a pixel wide and reads as noise rather than as an accent.
 */
function weightFor(size: number, alone: boolean): Weight {
  if (size >= 56) return { stroke: alone ? 5 : 4.5, small: false, terminal: true };
  if (size >= 44) return { stroke: 5.5, small: false, terminal: true };
  if (size >= 30) return { stroke: 7, small: false, terminal: true };
  if (size >= 24) return { stroke: 10, small: true, terminal: true };
  return { stroke: 10, small: true, terminal: false };
}

/** Outer edge of the plate stroke, in the mark's own 96-unit space. */
function plateExtent({ stroke, small }: Weight) {
  return { lo: (small ? 4 : 3) - stroke / 2, hi: (small ? 92 : 93) + stroke / 2 };
}

function bar({ x, y, w, h }: Bar, fill: string, key: string) {
  return <rect key={key} x={x} y={y} width={w} height={h} fill={fill} />;
}

function markChildren(weight: Weight, single: boolean) {
  const bars = weight.small ? F_BARS_SMALL : F_BARS;
  const terminal = weight.terminal && !single;
  return [
    <path
      key="plate"
      d={weight.small ? PLATE_SMALL : PLATE}
      fill="none"
      stroke="currentColor"
      strokeWidth={weight.stroke}
    />,
    bar(bars.stem, "currentColor", "stem"),
    bar(terminal ? bars.arm : bars.armFull, "currentColor", "arm"),
    terminal ? bar(bars.terminal, TORCH, "terminal") : null,
    bar(bars.bar, "currentColor", "bar"),
  ];
}

/* ---------------------------------------------------------------- wordmark */

type Glyph = { a: number; d: string };

// Outlines lifted from the shipped font binaries at wght=900 / wght=500 and
// flipped to SVG's y-down space. `a` is the advance in 1000ths of an em at that
// weight. Space has no outline, so its advance comes from HVAR rather than from
// the glyph's own phantom points.
const ARCHIVO_900: Record<string, Glyph> = {
  F: { a: 667, d: "M74 0L74 -688L630 -688L630 -523L295 -523L295 -405L583 -405L583 -247L295 -247L295 0L74 0Z" },
  A: { a: 778, d: "M10 0L261 -688L518 -688L769 0L535 0L506 -97L265 -97L236 0L10 0ZM311 -251L461 -251L428 -361Q424 -373 419 -390Q414 -407 409 -426Q404 -445 399 -463.5Q394 -482 390 -496L382 -496Q378 -478 371.5 -455Q365 -432 358 -407.5Q351 -383 344 -361L311 -251Z" },
  H: { a: 833, d: "M74 0L74 -688L295 -688L295 -437L538 -437L538 -688L759 -688L759 0L538 0L538 -261L295 -261L295 0L74 0Z" },
  R: { a: 778, d: "M74 0L74 -688L505 -688Q582 -688 633.5 -657Q685 -626 711 -576Q737 -526 737 -468Q737 -402 706 -350.5Q675 -299 622 -268L757 0L509 0L404 -231L295 -231L295 0L74 0ZM295 -384L450 -384Q476 -384 494 -404.5Q512 -425 512 -459Q512 -480 504 -496Q496 -512 482 -521.5Q468 -531 450 -531L295 -531L295 -384Z" },
  E: { a: 722, d: "M77 0L77 -688L672 -688L672 -523L298 -523L298 -428L618 -428L618 -270L298 -270L298 -165L679 -165L679 0L77 0Z" },
  N: { a: 833, d: "M74 0L74 -688L262 -688L476 -441Q485 -431 500 -412Q515 -393 530.5 -373.5Q546 -354 554 -342L559 -344Q558 -372 558 -399.5Q558 -427 558 -441L558 -688L759 -688L759 0L572 0L331 -275Q314 -295 302 -311.5Q290 -328 279 -343L274 -341Q275 -322 275 -303Q275 -284 275 -275L275 0L74 0Z" },
  I: { a: 369, d: "M74 0L74 -688L295 -688L295 0L74 0Z" },
  T: { a: 722, d: "M249 0L249 -512L23 -512L23 -688L695 -688L695 -512L470 -512L470 0L249 0Z" },
  "°": { a: 400, d: "M199.5 -400Q158.7 -400 124.8 -420Q91 -440 71 -474.5Q51 -509 50 -550Q50 -591 70 -625Q90 -659 124.5 -679.5Q159 -700 199.7 -700Q241.5 -700 275.2 -679.5Q309 -659 329.5 -625.2Q350 -591.5 350 -549.7Q350 -509 329.5 -474.5Q309 -440 275.2 -420Q241.3 -400 199.5 -400ZM198.9 -487Q225 -487 243 -505.3Q261 -523.7 261 -548.9Q261 -575 242.5 -593Q224 -611 198 -611Q174 -611 155.5 -593.1Q137 -575.2 137 -549.2Q137 -524 155.3 -505.5Q173.7 -487 198.9 -487Z" },
  " ": { a: 180, d: "" },
};

const MONO_500: Record<string, Glyph> = {
  T: { a: 600, d: "M246 0L246 -631.3L50.5 -631.3L50.5 -730.7L549.5 -730.7L549.5 -631.3L354 -631.3L354 0L246 0Z" },
  I: { a: 600, d: "M97.5 0L97.5 -96.4L245.3 -96.4L245.3 -633.6L97.5 -633.6L97.5 -730L502.5 -730L502.5 -633.6L354.7 -633.6L354.7 -96.4L502.5 -96.4L502.5 0L97.5 0Z" },
  R: { a: 600, d: "M83.9 0L83.9 -730L312.6 -730Q381.5 -730 432.9 -703.4Q484.3 -676.7 512.6 -628.8Q541 -580.9 541 -516.4Q541 -443.3 503.7 -389.4Q466.4 -335.5 402.5 -314L551 0L427.9 0L294.5 -299.8L191.6 -299.8L191.6 0L83.9 0ZM191.6 -395.5L312.6 -395.5Q366.8 -395.5 398.9 -427.8Q430.9 -460.2 430.9 -514.3Q430.9 -569.7 398.9 -602Q366.8 -634.3 312.6 -634.3L191.6 -634.3L191.6 -395.5Z" },
  E: { a: 600, d: "M94 0L94 -730L523 -730L523 -634.2L200.4 -634.2L200.4 -426.8L488 -426.8L488 -331.7L200.4 -331.7L200.4 -95.8L523 -95.8L523 0L94 0Z" },
};

// The one GPOS pair that fires anywhere in the wordmark.
const KERN: Record<string, number> = { FA: -55 };

const TRACK = -0.035; // locked display tracking

const round = (v: number) => Math.round(v * 1000) / 1000;

/** Sets a run of outlined glyphs on a baseline and reports where the pen stopped. */
function setRun(
  font: Record<string, Glyph>,
  text: string,
  fontSize: number,
  trackingEm: number,
  startX: number,
  baseline: number,
  fill: string,
  key: string,
) {
  const scale = fontSize / 1000;
  const tracking = trackingEm * fontSize;
  const nodes: ReactElement[] = [];
  let pen = startX;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const glyph = font[ch];
    if (glyph.d) {
      nodes.push(
        <path
          key={`${key}${i}`}
          d={glyph.d}
          fill={fill}
          transform={`translate(${round(pen)} ${baseline}) scale(${scale})`}
        />,
      );
    }
    pen += (glyph.a + (KERN[ch + (text[i + 1] ?? "")] ?? 0)) * scale + tracking;
  }
  // `next` still carries the tracking after the final glyph, because the board
  // sets the degree and " TIRE" as sibling spans in the same line box.
  return { nodes, next: pen };
}

/* ----------------------------------------------------------------- lockups */

type Box = { x0: number; y0: number; x1: number; y1: number };

/**
 * Native geometry per lockup: the board's flex layout resolved to absolute
 * coordinates. `wordInk` is the outlined wordmark's true bounding box, which
 * never changes; the mark's box does change with the plate stroke, so the
 * viewBox is the union of the two, computed at render.
 */
const LOCKUPS = {
  primary: { mark: 60, markX: 0, wordInk: { x0: 80.606, y0: 6.212, x1: 317.666, y1: 51.688 } },
  horizontal: { mark: 44, markX: 0, wordInk: { x0: 59.924, y0: 12.8, x1: 312.93, y1: 31 } },
  stacked: { mark: 72, markX: 65.864, wordInk: { x0: 2.072, y0: 90.4, x1: 201.656, y1: 133.188 } },
} as const;

const INK = "currentColor";

function lockupChildren(variant: "primary" | "horizontal" | "stacked") {
  if (variant === "primary") {
    const word = setRun(ARCHIVO_900, "FAHRENHEIT", 33, TRACK, 80, 29.3125, INK, "w");
    const degree = setRun(ARCHIVO_900, "°", 33, TRACK, word.next, 29.3125, TORCH, "d");
    const tire = setRun(MONO_500, "TIRE", 12, 0.42, 80, 51.6875, STEEL, "t");
    return [...word.nodes, ...degree.nodes, ...tire.nodes];
  }
  if (variant === "horizontal") {
    const word = setRun(ARCHIVO_900, "FAHRENHEIT", 26, TRACK, 58, 31, INK, "w");
    const degree = setRun(ARCHIVO_900, "°", 26, TRACK, word.next, 31, TORCH, "d");
    const tire = setRun(ARCHIVO_900, " TIRE", 26, TRACK, degree.next, 31, INK, "t");
    return [...word.nodes, ...degree.nodes, ...tire.nodes];
  }
  const word = setRun(ARCHIVO_900, "FAHRENHEIT", 28, TRACK, 0, 110, INK, "w");
  const degree = setRun(ARCHIVO_900, "°", 28, TRACK, word.next, 110, TORCH, "d");
  // Centred on TIRE's ink, not its advance box: the trailing 0.44em of tracking
  // would otherwise push the word visibly left of the mark.
  const tire = setRun(MONO_500, "TIRE", 12, 0.44, 79.703, 133.1875, STEEL, "t");
  return [...word.nodes, ...degree.nodes, ...tire.nodes];
}

const DEFAULT_SIZE: Record<LogoVariant, number> = {
  primary: 60,
  horizontal: 44,
  stacked: 72,
  icon: 64,
  mono: 46,
};

export function Logo({
  variant = "primary",
  size,
  title = variant === "icon" || variant === "mono" ? "Fahrenheit Tire" : "Fahrenheit° Tire",
  ...props
}: LogoProps) {
  const markSize = size ?? DEFAULT_SIZE[variant];
  const single = variant === "mono";
  // Single colour is locked at a 6px plate stroke — it has to survive a needle
  // or a blade, not a screen — so it opts out of the size banding.
  const weight: Weight = single
    ? { stroke: 6, small: false, terminal: false }
    : weightFor(markSize, variant === "icon");

  const decorative = title === null;

  let viewBox: Box;
  let children: ReactNode;
  let width: number;
  let height: number;

  if (variant === "icon" || variant === "mono") {
    viewBox = { x0: 0, y0: 0, x1: 96, y1: 96 };
    children = markChildren(weight, single);
    width = markSize;
    height = markSize;
  } else {
    const lockup = LOCKUPS[variant];
    const extent = plateExtent(weight);
    const unit = lockup.mark / 96;
    const box: Box = {
      x0: Math.min(lockup.markX + extent.lo * unit, lockup.wordInk.x0),
      y0: Math.min(extent.lo * unit, lockup.wordInk.y0),
      x1: Math.max(lockup.markX + extent.hi * unit, lockup.wordInk.x1),
      y1: Math.max(extent.hi * unit, lockup.wordInk.y1),
    };
    viewBox = box;
    const scale = markSize / lockup.mark;
    width = round((box.x1 - box.x0) * scale);
    height = round((box.y1 - box.y0) * scale);
    children = (
      <>
        <g transform={`translate(${lockup.markX} 0) scale(${round(unit)})`}>
          {markChildren(weight, false)}
        </g>
        {lockupChildren(variant)}
      </>
    );
  }

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={`${round(viewBox.x0)} ${round(viewBox.y0)} ${round(viewBox.x1 - viewBox.x0)} ${round(viewBox.y1 - viewBox.y0)}`}
      width={width}
      height={height}
      role={decorative ? undefined : "img"}
      aria-label={decorative ? undefined : title}
      aria-hidden={decorative || undefined}
      focusable={decorative ? false : undefined}
      {...props}
    >
      {decorative ? null : <title>{title}</title>}
      {children}
    </svg>
  );
}

export default Logo;
