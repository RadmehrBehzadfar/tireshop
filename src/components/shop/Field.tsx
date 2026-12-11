import * as React from "react";

import { cn } from "@/lib/cn";

/**
 * Form controls in the house edge treatment.
 *
 * Same shell-and-inner split the Button primitive uses, and for the same
 * reason: `clip-path` clips an element's own outline, so the chamfer can never
 * sit on the focusable element or the 2px Torch focus ring would be sliced off
 * at the corners. The outer wrapper is unclipped and carries the ring on
 * focus-within; the inner wrapper carries the chamfer, the hairline and the
 * Panel fill; the control itself is transparent with its own outline off.
 */

const SHELL =
  "block w-full focus-within:outline-2 focus-within:outline-torch focus-within:outline-offset-2";

const WELL =
  "flex w-full items-center chamfer-8 border border-edge bg-panel transition-colors duration-200 hover:border-steel focus-within:border-steel focus-within:bg-panel-2";

const CONTROL =
  "w-full bg-transparent px-s-3 font-body text-body text-chrome outline-none placeholder:text-steel disabled:text-disabled-text";

export type FieldProps = {
  label: React.ReactNode;
  htmlFor: string;
  /** Steel one-liner under the control. */
  hint?: React.ReactNode;
  /** Replaces the hint and turns the hairline Torch. */
  error?: string | null;
  required?: boolean;
  className?: string;
  children: React.ReactNode;
};

export function Field({ label, htmlFor, hint, error, required, className, children }: FieldProps) {
  return (
    <div className={cn("group/field flex flex-col gap-s-2", error && "knock", className)}>
      <label
        htmlFor={htmlFor}
        className="font-mono text-mono-label text-steel uppercase group-focus-within/field:text-chrome motion-safe:transition-colors"
      >
        {label}
        {required ? <span className="text-torch"> *</span> : null}
      </label>
      {children}
      {error ? (
        <p id={`${htmlFor}-error`} className="rise font-mono text-[11px] leading-[16px] tracking-[0.08em] text-torch uppercase">
          {error}
        </p>
      ) : hint ? (
        <p className="text-small text-steel">{hint}</p>
      ) : null}
    </div>
  );
}

export type TextInputProps = React.InputHTMLAttributes<HTMLInputElement> & {
  invalid?: boolean;
};

export const TextInput = React.forwardRef<HTMLInputElement, TextInputProps>(
  function TextInput({ className, invalid, ...rest }, ref) {
    return (
      <span className={SHELL}>
        <span className={cn(WELL, "h-[46px]", invalid && "border-torch")}>
          <input {...rest} ref={ref} className={cn(CONTROL, className)} />
        </span>
      </span>
    );
  },
);

export type TextAreaProps = React.TextareaHTMLAttributes<HTMLTextAreaElement> & {
  invalid?: boolean;
};

export const TextArea = React.forwardRef<HTMLTextAreaElement, TextAreaProps>(
  function TextArea({ className, invalid, rows = 3, ...rest }, ref) {
    return (
      <span className={SHELL}>
        <span className={cn(WELL, "items-stretch", invalid && "border-torch")}>
          <textarea
            {...rest}
            rows={rows}
            ref={ref}
            className={cn(CONTROL, "resize-y py-s-3 leading-[24px]", className)}
          />
        </span>
      </span>
    );
  },
);

export type SelectProps = React.SelectHTMLAttributes<HTMLSelectElement> & {
  invalid?: boolean;
};

/* A native select keeps the mobile picker, which is the right control on the
   phone the owner will open this on. The chevron is drawn rather than left to
   the platform so the two look the same next to each other. */
export const Select = React.forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { className, invalid, children, ...rest },
  ref,
) {
  return (
    <span className={SHELL}>
      <span className={cn(WELL, "relative h-[46px]", invalid && "border-torch")}>
        <select
          {...rest}
          ref={ref}
          className={cn(
            CONTROL,
            "h-full appearance-none pr-s-7 disabled:text-disabled-text",
            className,
          )}
        >
          {children}
        </select>
        <svg
          viewBox="0 0 12 8"
          aria-hidden="true"
          className="pointer-events-none absolute right-s-3 h-[8px] w-[12px] text-steel"
        >
          <path d="M1 1.5 6 6.5 11 1.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
        </svg>
      </span>
    </span>
  );
});

/** A checkbox in a chamfered well, used by the product-page add-ons. */
export function CheckRow({
  id,
  name,
  value,
  defaultChecked,
  title,
  detail,
  priceLabel,
}: {
  id: string;
  name: string;
  value?: string;
  defaultChecked?: boolean;
  title: React.ReactNode;
  detail?: React.ReactNode;
  priceLabel?: React.ReactNode;
}) {
  return (
    <label
      htmlFor={id}
      className="flex cursor-pointer items-start gap-s-3 border border-edge bg-panel px-s-4 py-s-3 transition-colors hover:bg-panel-2"
    >
      <input
        id={id}
        name={name}
        value={value}
        type="checkbox"
        defaultChecked={defaultChecked}
        className="mt-[3px] h-[16px] w-[16px] shrink-0 appearance-none border border-steel bg-void checked:border-torch checked:bg-torch focus-visible:outline-2 focus-visible:outline-torch focus-visible:outline-offset-2"
      />
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-baseline justify-between gap-x-s-3">
          <span className="text-body text-chrome">{title}</span>
          {priceLabel ? (
            <span className="font-mono text-mono-spec text-chrome">{priceLabel}</span>
          ) : null}
        </span>
        {detail ? <span className="mt-s-1 block text-small text-steel">{detail}</span> : null}
      </span>
    </label>
  );
}
