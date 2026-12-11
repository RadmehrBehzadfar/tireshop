"use client";

import { useActionState } from "react";

import { Button } from "@/components/ui";
import { IDLE_ACTION_STATE, type ActionState } from "@/lib/admin/types";

import { FormNotice, TextAreaInput } from "./Field";

/**
 * The shop's internal note on an order: what the tech found, what was agreed
 * on the phone. It is `orders.staff_note`, never the customer's own checkout
 * note (`orders.notes`), and it is not shown on the customer's pages (P-021).
 * It IS part of the customer's own data download (/account/data) — PIPEDA
 * gives them a right to it — and the placeholder says so, so nobody writes
 * here what they would not want the customer to read.
 * Audited like every other change, because "who wrote that" is the first
 * question asked when a note turns out to be wrong.
 */
export function NoteEditor({
  action,
  orderId,
  notes,
}: {
  action: (state: ActionState, formData: FormData) => Promise<ActionState>;
  orderId: number;
  notes: string | null;
}) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);

  return (
    <form action={formAction} className="flex flex-col gap-s-3">
      <input type="hidden" name="orderId" value={orderId} />
      <TextAreaInput
        name="notes"
        rows={3}
        maxLength={1000}
        defaultValue={notes ?? ""}
        placeholder="What the tech found, what was agreed. Internal: not shown on the customer's pages. A customer who downloads their data or asks for it will see it."
        aria-label="Internal note"
      />
      <div className="flex items-center gap-s-3">
        <Button type="submit" variant="secondary" size="sm" loading={pending}>
          Save note
        </Button>
        <FormNotice ok={state.ok} message={state.error ?? state.message} />
      </div>
    </form>
  );
}
