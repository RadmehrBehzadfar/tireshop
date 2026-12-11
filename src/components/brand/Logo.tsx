import type { SVGProps } from "react";
import { lockup, LOCKUP_SIZES } from "@/lib/brand/mark.js";

/**
 * BandB logo system: the static logo, for anywhere the logo is simply shown.
 *
 * The mark is a B and the same B turned over, facing each other across a slot,
 * with the Torch diamond between them for the "and". Geometry is built once,
 * in src/lib/brand/mark.js, and shared with the interactive <bandb-logo>, the
 * files in public/ and the portable kit in brand-kit/. The wordmark is Archivo
 * 900 converted to outlines, so a lockup renders identically whether or not
 * the webfonts have loaded.
 *
 * For the logo that turns when handled, use <InteractiveLogo>, which wraps
 * this one as its no-JavaScript and reduced-motion form.
 *
 * See ./README.md for clear space, minimum sizes and placement rules.
 */

export type LogoVariant = "primary" | "horizontal" | "stacked" | "icon" | "mono" | "tile";

export interface LogoProps extends Omit<SVGProps<SVGSVGElement>, "width" | "height"> {
  variant?: LogoVariant;
  /** Rendered height of the mark in px; the rest of the lockup scales from it. For `tile`, the tile's size. */
  size?: number;
  /** Accessible name. Pass null when the logo sits beside the same words in text. */
  title?: string | null;
  /** On a light ground: TIRE takes the ink colour instead of Steel, which is too faint there. */
  light?: boolean;
}

// Torch and Steel are locked. Every ink part takes currentColor, so one
// component serves Chrome on Void, Void on Chrome and an all-Torch treatment.
const FILL = {
  ink: "currentColor",
  torch: "var(--color-torch, #ff5b04)",
  steel: "var(--color-steel, #8a99a8)",
  void: "var(--color-void, #0c0f12)",
} as const;

const DEFAULT_SIZE: Record<LogoVariant, number> = {
  primary: 60,
  horizontal: 44,
  stacked: 72,
  icon: 64,
  mono: 64,
  tile: 64,
};

const round = (v: number) => Math.round(v * 1000) / 1000;

export function Logo({ variant = "primary", size, title = "BandB", light = false, ...props }: LogoProps) {
  const layout = lockup(variant);
  const [x, y, w, h] = layout.viewBox;
  const native = variant === "tile" ? 96 : variant === "icon" || variant === "mono" ? 96 : LOCKUP_SIZES[variant];
  const scale = (size ?? DEFAULT_SIZE[variant]) / native;
  const decorative = title === null;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={`${x} ${y} ${w} ${h}`}
      width={round(w * scale)}
      height={round(h * scale)}
      role={decorative ? undefined : "img"}
      aria-label={decorative ? undefined : title}
      aria-hidden={decorative || undefined}
      focusable={decorative ? false : undefined}
      {...props}
    >
      {decorative ? null : <title>{title}</title>}
      {layout.parts.map((part, i) => (
        <path
          key={i}
          data-part={part.part}
          d={part.d}
          fill={part.role === "steel" && light ? FILL.ink : FILL[part.role]}
          fillRule={part.evenOdd ? "evenodd" : undefined}
          transform={part.transform}
        />
      ))}
    </svg>
  );
}

export default Logo;
