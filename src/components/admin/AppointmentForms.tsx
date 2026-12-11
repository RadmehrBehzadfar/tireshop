"use client";

import { useActionState } from "react";

import { Button } from "@/components/ui";
import type { SlotDay } from "@/components/shop/scheduling";
import { IDLE_ACTION_STATE, type ActionState } from "@/lib/admin/types";

import { FieldRow, FormNotice, SelectInput, TextAreaInput } from "./Field";

type Action = (state: ActionState, formData: FormData) => Promise<ActionState>;

/**
 * Move a booking to another slot the shop offers. The list is the same offer
 * list customers book from (open hours, the hourly grid, a bay free), grouped
 * by day; the server re-derives it and picks the bay, so a slot that filled
 * while this page was open is refused rather than double-booked.
 */
export function AppointmentRescheduleForm({
  action,
  appointmentId,
  slots,
}: {
  action: Action;
  appointmentId: number;
  slots: SlotDay[];
}) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);

  if (slots.length === 0) {
    return <p className="text-small text-steel">No open slot in the next three weeks. Every bay is booked.</p>;
  }

  return (
    <form action={formAction} className="flex flex-col gap-s-3">
      <input type="hidden" name="appointmentId" value={appointmentId} />
      <FieldRow label="New slot" htmlFor={`move-${appointmentId}`} hint="Toronto time. Bays with room are counted.">
        <SelectInput id={`move-${appointmentId}`} name="startsAt" defaultValue="" required>
          <option value="" disabled>
            Choose a slot…
          </option>
          {slots.map((day) => (
            <optgroup key={day.key} label={day.label}>
              {day.slots.map((slot) => (
                <option key={slot.startsAt} value={slot.startsAt}>
                  {slot.dayLabel} · {slot.timeLabel} · {slot.free} {slot.free === 1 ? "bay" : "bays"} free
                </option>
              ))}
            </optgroup>
          ))}
        </SelectInput>
      </FieldRow>
      <div>
        <Button type="submit" variant="secondary" size="sm" loading={pending}>
          Move the booking
        </Button>
      </div>
      <FormNotice ok={state.ok} message={state.error ?? state.message} />
    </form>
  );
}

/** The tech's note on a job. Audited. */
export function AppointmentNoteForm({
  action,
  appointmentId,
  note,
}: {
  action: Action;
  appointmentId: number;
  note: string | null;
}) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);

  return (
    <form action={formAction} className="flex flex-col gap-s-3">
      <input type="hidden" name="appointmentId" value={appointmentId} />
      <TextAreaInput
        name="techNote"
        rows={3}
        maxLength={1000}
        defaultValue={note ?? ""}
        placeholder="What was found, what was done, torque checked."
        aria-label="Tech note"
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
