"use client";

import { useActionState } from "react";

import { addServiceToCart } from "@/app/(shop)/actions";
import { Button } from "@/components/ui";

import { IDLE } from "./form-state";

/**
 * The inline "add" on a service row. Secondary by design — the one primary on
 * a services page belongs to the thing most people came for, not to every
 * line in the price list.
 */
export function AddServiceButton({
  sku,
  qty = 1,
  label = "Add",
  srLabel,
}: {
  sku: string;
  qty?: number;
  label?: string;
  /** What the button adds, for a screen reader reading a list of them. */
  srLabel: string;
}) {
  const [state, formAction, pending] = useActionState(addServiceToCart, IDLE);

  return (
    <form action={formAction} className="flex flex-col items-end gap-s-1">
      <input type="hidden" name="sku" value={sku} />
      <input type="hidden" name="qty" value={qty} />
      <Button type="submit" variant="secondary" size="sm" loading={pending}>
        {label}
        <span className="sr-only"> {srLabel}</span>
      </Button>
      {state.message ? (
        <span
          aria-live="polite"
          className={`font-mono text-[11px] tracking-[0.18em] uppercase ${
            state.ok ? "text-confirm" : "text-torch"
          }`}
        >
          {state.ok ? "Added" : state.message}
        </span>
      ) : null}
    </form>
  );
}

export default AddServiceButton;
