"use client";

import { useActionState } from "react";

import { Button } from "@/components/ui";
import { IDLE_ACTION_STATE, type ActionState } from "@/lib/admin/types";

import { FormNotice, TextAreaInput } from "./Field";

/**
 * The counter note on an order — what the customer asked for, what the tech
 * found. Audited like every other change, because "who wrote that" is the
 * first question asked when a note turns out to be wrong.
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
        maxLength={500}
        defaultValue={notes ?? ""}
        placeholder="What the customer asked for, what the tech found."
        aria-label="Counter note"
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
