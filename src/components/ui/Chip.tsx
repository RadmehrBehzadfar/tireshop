import * as React from "react";

import { cn } from "@/lib/cn";

type ChipOwnProps = {
  /** Torch fill / Void text. On the button form this also drives aria-pressed. */
  active?: boolean;
};

/** Discriminated on `as`: a static chip is a <span>, a toggle is a real <button>. */
type ChipElementProps =
  | ({ as?: "span" } & React.HTMLAttributes<HTMLSpanElement>)
  | ({ as: "button" } & React.ButtonHTMLAttributes<HTMLButtonElement>);

export type ChipProps = ChipOwnProps & ChipElementProps;

/* 6px/10px is the locked chip inset from the hero footer, not a step on the
   4px scale — chips sit inside dense toolbars where s-2 reads too tall. */
const CHIP =
  "inline-flex items-center justify-center gap-s-2 whitespace-nowrap chamfer-8 border px-[10px] py-[6px] font-mono text-[12px] leading-[16px] tracking-[0.08em] uppercase";

export const Chip = React.forwardRef<
  HTMLSpanElement | HTMLButtonElement,
  ChipProps
>(function Chip(props, ref) {
  const { active = false, className, ...rest } = props;

  const chipClass = (interactive: boolean) =>
    cn(
      CHIP,
      active
        ? "border-torch bg-torch font-bold text-void"
        : "border-edge font-medium text-steel",
      interactive && !active && "group-hover:border-steel group-hover:text-chrome",
      !interactive && className,
    );

  if (rest.as === "button") {
    // Destructured as the element itself: it strips `as` from the DOM props and
    // resolves to <button> in one move.
    const { as: Component, ...buttonProps } = rest;

    /* clip-path clips an element's own outline, so the chamfer can never sit on
       the focusable element — the global :focus-visible Torch ring would be cut
       away. Same shell-and-inner split Button uses: an unclipped <button> that
       hugs a chamfered inner span, so the ring traces the real box. */
    return (
      <Component
        type="button"
        {...buttonProps}
        ref={ref as React.Ref<HTMLButtonElement>}
        className={cn(
          "group inline-flex cursor-pointer disabled:cursor-not-allowed",
          className,
        )}
        aria-pressed={active}
      >
        <span className={chipClass(true)}>{buttonProps.children}</span>
      </Component>
    );
  }

  const { as: Component = "span", ...spanProps } = rest;

  return (
    <Component
      {...spanProps}
      ref={ref as React.Ref<HTMLSpanElement>}
      className={chipClass(false)}
    />
  );
});
