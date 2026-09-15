import type { ReactNode, SelectHTMLAttributes, TextareaHTMLAttributes } from "react";
import type { InputHTMLAttributes } from "react";

import { cn } from "@/lib/cn";

/**
 * Form controls.
 *
 * The chamfer is a `clip-path`, and a clip-path clips the element's own
 * outline — so a chamfered input would silently lose the 2px Torch focus ring
 * the system mandates. Every control here is therefore a chamfered field
 * inside an unclipped shell, and the ring lives on the shell. Same split the
 * Button and Chip primitives use, same reason.
 *
 * No shadows, no glows: focus is the ring and nothing else.
 */

const RING =
  "block focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-torch";

const CONTROL =
  "w-full chamfer-8 border border-edge bg-panel-2 px-s-3 font-body text-small text-chrome placeholder:text-disabled-text disabled:text-disabled-text";

const LINE = "h-[38px]";

export function FieldRow({
  label,
  hint,
  error,
  htmlFor,
  children,
  className,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: string;
  htmlFor?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("min-w-0", className)}>
      <label
        htmlFor={htmlFor}
        className="mb-s-2 block font-mono text-mono-label uppercase text-steel"
      >
        {label}
      </label>
      {children}
      {error != null && error !== "" ? (
        <p className="mt-s-2 text-small text-torch">{error}</p>
      ) : (
        hint != null && <p className="mt-s-2 text-small text-steel">{hint}</p>
      )}
    </div>
  );
}

export function TextInput({
  className,
  mono = false,
  ...rest
}: InputHTMLAttributes<HTMLInputElement> & { mono?: boolean }) {
  return (
    <span className={RING}>
      <input
        {...rest}
        className={cn(CONTROL, LINE, mono && "font-mono tracking-[0.04em]", className)}
      />
    </span>
  );
}

export function TextAreaInput({
  className,
  ...rest
}: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <span className={RING}>
      <textarea {...rest} className={cn(CONTROL, "py-s-2 leading-[22px]", className)} />
    </span>
  );
}

export function SelectInput({
  className,
  children,
  ...rest
}: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className={RING}>
      <select {...rest} className={cn(CONTROL, LINE, "cursor-pointer", className)}>
        {children}
      </select>
    </span>
  );
}

/** A checkbox with its label, sized for a dense form. */
export function CheckboxRow({
  name,
  checked,
  onChange,
  label,
  hint,
  value = "1",
}: {
  name: string;
  checked: boolean;
  onChange?: (next: boolean) => void;
  label: ReactNode;
  hint?: ReactNode;
  value?: string;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-s-3">
      <input
        type="checkbox"
        name={name}
        value={value}
        checked={checked}
        onChange={onChange ? (event) => onChange(event.currentTarget.checked) : undefined}
        readOnly={onChange == null}
        className="mt-[3px] h-[16px] w-[16px] shrink-0 cursor-pointer accent-[color:var(--color-torch)]"
      />
      <span className="min-w-0">
        <span className="block text-small text-chrome">{label}</span>
        {hint != null && <span className="mt-s-1 block text-small text-steel">{hint}</span>}
      </span>
    </label>
  );
}

/** A dollars input. The `$` sits outside the field so the value stays selectable. */
export function MoneyInput({
  className,
  ...rest
}: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div className="flex items-center gap-s-2">
      <span className="font-mono text-mono-spec text-steel">$</span>
      <TextInput
        inputMode="decimal"
        step="0.01"
        min="0"
        type="number"
        mono
        {...rest}
        className={className}
      />
    </div>
  );
}

export function PercentInput({
  className,
  ...rest
}: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div className="flex items-center gap-s-2">
      <TextInput inputMode="decimal" step="0.5" min="0" type="number" mono {...rest} className={className} />
      <span className="font-mono text-mono-spec text-steel">%</span>
    </div>
  );
}

/** Feedback strip under a form. Success is Confirm, failure is Torch text. */
export function FormNotice({
  ok,
  message,
}: {
  ok: boolean;
  message: string | null | undefined;
}) {
  if (message == null || message === "") return null;
  return (
    <p
      role="status"
      className={cn("text-small", ok ? "text-confirm" : "text-torch")}
    >
      {message}
    </p>
  );
}
