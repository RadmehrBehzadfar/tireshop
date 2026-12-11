"use client";

import { useEffect, type HTMLAttributes } from "react";
import { Logo, type LogoProps } from "./Logo";

type Behavior = "play" | "hover" | "none";

declare module "react" {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      "bandb-logo": HTMLAttributes<HTMLElement> & {
        variant?: string;
        behavior?: Behavior;
        label?: string;
        intro?: "" | undefined;
      };
    }
  }
}

export interface InteractiveLogoProps {
  variant?: "mark" | "primary" | "horizontal" | "stacked";
  /** Mark height in px, as for <Logo>. */
  size?: number;
  /**
   * play: drag to spin, flick, tap to turn it over, keyboard. The brand page.
   * hover: one half turn when the pointer arrives. For a logo inside a link,
   * where a tap has to navigate.
   */
  behavior?: Behavior;
  /** One half turn when it first comes into view. */
  intro?: boolean;
  /** Accessible name. null when the logo sits beside the same words, e.g. inside a labelled link. */
  title?: string | null;
  className?: string;
}

/**
 * The BandB logo as a solid object: the <bandb-logo> element from
 * src/lib/brand/bandb-logo.js around the static <Logo>. The server renders the
 * static logo, which is also what a reader without JavaScript, or who has
 * asked for reduced motion, keeps. The element is loaded after hydration and
 * replaces only the mark, never the wordmark.
 */
export function InteractiveLogo({
  variant = "mark",
  size,
  behavior = "play",
  intro = false,
  title = "BandB",
  className,
}: InteractiveLogoProps) {
  useEffect(() => {
    void import("@/lib/brand/bandb-logo.js");
  }, []);

  const logoVariant: LogoProps["variant"] = variant === "mark" ? "icon" : variant;

  return (
    <bandb-logo
      variant={variant}
      behavior={behavior}
      label={title ?? "BandB"}
      intro={intro ? "" : undefined}
      className={className}
    >
      <Logo variant={logoVariant} size={size} title={title} />
    </bandb-logo>
  );
}

export default InteractiveLogo;
