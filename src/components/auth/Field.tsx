import * as React from "react";

import { cn } from "@/lib/cn";

export type FieldProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, "id"> & {
  label: string;
  name: string;
  /** Quiet line under the field. Not an error. */
  hint?: string;
  /** Messages from `AuthFormState.fieldErrors[name]`. */
  errors?: string[];
  /** Renders the value in JetBrains Mono — for anything spec-shaped. */
  mono?: boolean;
};

/**
 * A text input in the brand's edge treatment.
 *
 * The chamfer cannot sit on the input itself: `clip-path` clips an element's
 * own outline, so the 2px Torch focus ring would have its corners sliced off.
 * Same shell-and-inner split Button uses — an unclipped wrapper carries the
 * ring on :focus-within, a 1px-padded layer one chamfer step larger supplies
 * the border as its background (a CSS border cannot follow a clip-path), and
 * the input inside is chamfered and outline-free.
 */
export function Field({
  label,
  name,
  hint,
  errors,
  mono = false,
  className,
  ...rest
}: FieldProps) {
  const invalid = Boolean(errors?.length);
  const hintId = hint ? `${name}-hint` : undefined;
  const errorId = invalid ? `${name}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(" ") || undefined;

  return (
    <div className="flex flex-col gap-s-2">
      <label
        htmlFor={name}
        className="font-mono text-mono-label uppercase text-steel"
      >
        {label}
      </label>

      <div className="group flex focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-torch">
        <div
          className={cn(
            "flex grow p-px chamfer-9",
            invalid ? "bg-torch" : "bg-edge group-hover:bg-steel",
          )}
        >
          <input
            {...rest}
            id={name}
            name={name}
            aria-invalid={invalid || undefined}
            aria-describedby={describedBy}
            className={cn(
              "h-[46px] w-full min-w-0 chamfer-8 bg-panel px-[15px] text-chrome outline-none placeholder:text-steel",
              mono ? "font-mono text-mono-spec" : "font-body text-body",
              className,
            )}
          />
        </div>
      </div>

      {hint && (
        <p id={hintId} className="text-small text-steel">
          {hint}
        </p>
      )}

      {invalid && (
        <p id={errorId} className="font-mono text-[12px] leading-[16px] text-torch">
          {errors!.join(" ")}
        </p>
      )}
    </div>
  );
}

/** A checkbox row. Square by design — a 16px box gets no chamfer. */
export function CheckField({
  label,
  name,
  ...rest
}: Omit<React.InputHTMLAttributes<HTMLInputElement>, "id" | "type"> & {
  label: React.ReactNode;
  name: string;
}) {
  return (
    <label htmlFor={name} className="flex cursor-pointer items-start gap-s-3">
      <input
        {...rest}
        id={name}
        name={name}
        type="checkbox"
        className="mt-[5px] h-[16px] w-[16px] shrink-0 appearance-none border border-edge bg-panel checked:border-torch checked:bg-torch"
      />
      <span className="text-small text-steel">{label}</span>
    </label>
  );
}
