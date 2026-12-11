import * as React from "react";

import { cn } from "@/lib/cn";

export type ButtonVariant = "primary" | "secondary" | "ghost";
export type ButtonSize = "md" | "sm";

type ButtonOwnProps = {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** 20px slot before the label. */
  leadingIcon?: React.ReactNode;
  /** 20px slot after the label. */
  trailingIcon?: React.ReactNode;
  /** Keeps the label and appends an animated monospace ellipsis. Never a spinner. */
  loading?: boolean;
  /** Declared here rather than inherited so it applies to the anchor form too. */
  disabled?: boolean;
};

/**
 * Discriminated on `href`: without it the button renders a <button> and accepts
 * button attributes, with it an <a> that accepts anchor attributes.
 */
type ButtonElementProps =
  | ({ href?: never } & React.ButtonHTMLAttributes<HTMLButtonElement>)
  | ({ href: string } & React.AnchorHTMLAttributes<HTMLAnchorElement>);

export type ButtonProps = ButtonOwnProps & ButtonElementProps;

/* Locked geometry. The 46/36px inner heights and 23px inner padding are the
   48/38px and 24px values minus the 1px the secondary border wrapper occupies,
   so every variant measures identically from the outside. */
const SIZES = {
  md: {
    height: "h-[48px]",
    innerHeight: "h-[46px]",
    chamfer: "chamfer-9",
    borderChamfer: "chamfer-10",
    text: "text-[14px]",
  },
  sm: {
    height: "h-[38px]",
    innerHeight: "h-[36px]",
    chamfer: "chamfer-7",
    borderChamfer: "chamfer-8",
    text: "text-[12px]",
  },
} as const;

const ICON_SLOT =
  "inline-flex h-[20px] w-[20px] shrink-0 items-center justify-center [&_svg]:h-full [&_svg]:w-full";

/* Button type is its own locked spec (Archivo 800 / 14px / +0.06em), not a step
   on the type scale — the scale's tokens carry line-heights that would fight the
   fixed 48px height. */
const SHELL =
  "inline-flex grow items-center justify-center gap-s-3 whitespace-nowrap font-display font-extrabold uppercase leading-none tracking-[0.06em]";

const DOTS_CSS = `
@keyframes fh-btn-dots {
  0%, 80%, 100% { opacity: 0.25; }
  40% { opacity: 1; }
}
.fh-btn-dots {
  font-family: var(--font-mono);
  letter-spacing: 0.06em;
  margin-inline-start: 0.12em;
}
.fh-btn-dots > span { animation: fh-btn-dots 1.4s linear infinite; }
.fh-btn-dots > span:nth-child(2) { animation-delay: 0.18s; }
.fh-btn-dots > span:nth-child(3) { animation-delay: 0.36s; }
@media (prefers-reduced-motion: reduce) {
  .fh-btn-dots > span { animation: none; opacity: 1; }
}
`;

/* React hoists a <style> carrying href + precedence into <head> and dedupes it
   by href, so every loading button on the page shares one rule set. */
function LoadingDots() {
  return (
    <>
      <style href="fh-button-dots" precedence="medium">
        {DOTS_CSS}
      </style>
      <span className="fh-btn-dots" aria-hidden="true">
        <span>.</span>
        <span>.</span>
        <span>.</span>
      </span>
    </>
  );
}

/**
 * The label rolls up on hover and an identical copy rolls in beneath it. The copy
 * is hidden from assistive tech, so the button still has one name. Nothing here
 * changes the button's size: the clip is exactly the label's own box.
 */
function RollingLabel({ children }: { children: React.ReactNode }) {
  return (
    <span className="relative inline-flex overflow-clip">
      <span className="motion-safe:transition-transform motion-safe:duration-[320ms] motion-safe:ease-machined motion-safe:group-hover:-translate-y-full">
        {children}
      </span>
      <span
        aria-hidden="true"
        className="absolute inset-x-0 top-full motion-safe:transition-transform motion-safe:duration-[320ms] motion-safe:ease-machined motion-safe:group-hover:-translate-y-full"
      >
        {children}
      </span>
    </span>
  );
}

export const Button = React.forwardRef<
  HTMLButtonElement | HTMLAnchorElement,
  ButtonProps
>(function Button(props, ref) {
  const {
    variant = "primary",
    size = "md",
    leadingIcon,
    trailingIcon,
    loading = false,
    disabled = false,
    className,
    children,
    ...rest
  } = props;

  const geometry = SIZES[size];
  const inert = disabled || loading;

  const label = loading ? (
    <span>
      {children}
      <LoadingDots />
    </span>
  ) : inert ? (
    children
  ) : (
    <RollingLabel>{children}</RollingLabel>
  );

  const content = (
    <>
      {leadingIcon != null && (
        <span className={ICON_SLOT} aria-hidden="true">
          {leadingIcon}
        </span>
      )}
      {label}
      {trailingIcon != null && (
        <span className={ICON_SLOT} aria-hidden="true">
          {trailingIcon}
        </span>
      )}
    </>
  );

  /* The chamfer clips everything the element paints, the focus outline
     included, so the ring lives on this unclipped shell and the clip-path sits
     on the child. The shell hugs the child exactly, so the 2px ring at 2px
     offset still traces the button's own box. */
  const shellClass = cn(
    "group inline-flex max-w-full align-middle no-underline motion-safe:transition-transform motion-safe:duration-[120ms] motion-safe:active:translate-y-px",
    inert ? "pointer-events-none" : "cursor-pointer",
    className,
  );

  let body: React.ReactNode;

  if (variant === "secondary") {
    /* A CSS border cannot follow a clip-path — the corner cut would slice
       straight through it. The border is a 1px-padded outer element chamfered
       one step larger, carrying the border colour as its BACKGROUND; the 1px of
       it visible around the inner fill is the border. */
    body = (
      <span
        className={cn(
          "inline-flex grow p-px",
          geometry.borderChamfer,
          disabled ? "bg-panel-2" : "bg-edge group-hover:bg-steel motion-safe:transition-colors motion-safe:duration-[220ms]",
        )}
      >
        <span
          className={cn(
            SHELL,
            geometry.text,
            geometry.innerHeight,
            geometry.chamfer,
            "bg-void px-[23px]",
            disabled
              ? "text-disabled-text"
              : "text-chrome group-hover:bg-panel motion-safe:transition-colors motion-safe:duration-[220ms]",
          )}
        >
          {content}
        </span>
      </span>
    );
  } else if (variant === "ghost") {
    body = (
      <span
        className={cn(
          SHELL,
          geometry.text,
          geometry.height,
          geometry.chamfer,
          "px-s-4",
          disabled
            ? "text-disabled-ghost"
            : "text-steel group-hover:bg-panel group-hover:text-chrome motion-safe:transition-colors motion-safe:duration-[220ms]",
        )}
      >
        {content}
      </span>
    );
  } else {
    body = (
      <span
        className={cn(
          SHELL,
          geometry.text,
          geometry.height,
          geometry.chamfer,
          "px-s-5",
          disabled
            ? "bg-edge text-steel"
            : /* Torch at rest, a Torch Dark edge sweeping in along the chamfer's
                 own angle on hover, and resting on the locked hover value. */
              "bg-[linear-gradient(115deg,var(--color-torch-dark)_0_50%,var(--color-torch)_50%_100%)] bg-[length:240%_100%] bg-[position:100%_0] text-void group-hover:bg-[position:0_0] motion-safe:transition-[background-position] motion-safe:duration-[420ms] motion-safe:ease-machined",
        )}
      >
        {content}
      </span>
    );
  }

  if (typeof rest.href === "string") {
    const { href, ...anchorProps } = rest;

    return (
      <a
        {...anchorProps}
        /* An inert link is not navigable: dropping href removes it from the tab
           order and from keyboard activation, which pointer-events alone cannot do. */
        href={inert ? undefined : href}
        role={inert ? "link" : undefined}
        ref={ref as React.Ref<HTMLAnchorElement>}
        className={shellClass}
        aria-disabled={inert || undefined}
        aria-busy={loading || undefined}
      >
        {body}
      </a>
    );
  }

  return (
    <button
      type="button"
      {...rest}
      ref={ref as React.Ref<HTMLButtonElement>}
      className={shellClass}
      disabled={disabled}
      aria-disabled={inert || undefined}
      aria-busy={loading || undefined}
    >
      {body}
    </button>
  );
});
