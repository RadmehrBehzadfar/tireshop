/**
 * Types for ./mark.js, the BandB logo's geometry. That file is plain
 * JavaScript so it can ship unchanged to any website; this one describes it.
 * Keep the two in step.
 */

export type Point = readonly [number, number];
export type Ring = readonly Point[];

export interface MarkGeometry {
  readonly width: number;
  readonly height: number;
  /** x of the slot between the letters: the spin axis. */
  readonly centerX: number;
  /** y of the waist line, where the diamond sits. */
  readonly waistY: number;
  /** The B, then the B turned over. Each is an outline plus its two counters. */
  readonly letters: readonly { readonly outline: Ring; readonly holes: readonly Ring[] }[];
  readonly diamond: Ring;
}

export interface MarkUnits {
  height: number;
  stem: number;
  bowl: number;
  top: number;
  bottom: number;
  waistY: number;
  waist: number;
  diagonal: number;
  reach: number;
  chamferTop: number;
  chamferBottom: number;
  notch: number;
  slot: number;
  clearance: number;
  spineChamfer?: number;
}

export declare const UNITS: Readonly<MarkUnits>;
export declare function buildMark(units: MarkUnits): MarkGeometry;
export declare const MARK: MarkGeometry;
export declare const MARK_WIDTH: number;
export declare const MARK_HEIGHT: number;
export declare function markPaths(mark?: MarkGeometry): { letters: string; diamond: string };
export declare const LETTERS_PATH: string;
export declare const DIAMOND_PATH: string;

export declare const WORD: "BandB";
export declare const DESCRIPTOR: "TIRE";

export type LockupVariant = "primary" | "horizontal" | "stacked" | "icon" | "mono" | "tile";
export type PartRole = "ink" | "torch" | "steel" | "void";

export interface LockupPart {
  readonly d: string;
  /** ink takes currentColor; torch and steel are locked; void is the tile behind the favicon. */
  readonly role: PartRole;
  readonly transform?: string;
  readonly evenOdd?: boolean;
  /** "letters" and "diamond" mark the mark itself, which <bandb-logo> replaces with the solid one. */
  readonly part?: "letters" | "diamond" | "plate";
}

export interface Lockup {
  readonly variant: LockupVariant;
  /** [x, y, width, height], at the lockup's native size. */
  readonly viewBox: readonly [number, number, number, number];
  /** Where the mark sits inside the viewBox: [x, y, width, height]. */
  readonly markBox: readonly [number, number, number, number];
  readonly parts: readonly LockupPart[];
}

/** The mark's height in px at which each lockup is drawn natively. */
export declare const LOCKUP_SIZES: Readonly<Record<LockupVariant, number>>;
export declare function lockup(variant?: LockupVariant): Lockup;

export declare const COLORS: Readonly<{ void: string; chrome: string; steel: string; torch: string }>;

export interface SvgOptions {
  /** Colour of the letters and wordmark. Default currentColor. */
  ink?: string;
  /** Accessible name; null for a decorative logo. */
  title?: string | null;
  /** Rendered height in px; omitted, the SVG scales to its container. */
  height?: number;
  /** Read Torch and Steel from the site's CSS tokens, with the brand values behind them. */
  tokens?: boolean;
  /** On a light ground: TIRE takes the ink colour. */
  light?: boolean;
}

/** A complete, self-contained SVG document for a lockup. */
export declare function svgMarkup(variant?: LockupVariant, options?: SvgOptions): string;
