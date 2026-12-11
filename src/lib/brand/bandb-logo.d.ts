/** Types for ./bandb-logo.js, the <bandb-logo> custom element. */

export declare class BandBLogo extends HTMLElement {
  /** One half turn: the swap. 1 turns the front to the right, -1 to the left. */
  swap(direction?: 1 | -1): void;
  /** Throws the mark with an angular velocity in turns per second. */
  spin(turnsPerSecond?: number): void;
  /** Back to the logo, square to the viewer. */
  reset(): void;
}

/** Registers the element. Safe to call more than once, and on a server. */
export declare function defineBandBLogo(name?: string): void;
