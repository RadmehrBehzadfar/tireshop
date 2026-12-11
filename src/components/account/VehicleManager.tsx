"use client";

import { useActionState, useState } from "react";

import { Field } from "@/components/auth/Field";
import { FormAlert } from "@/components/auth/FormAlert";
import { Button } from "@/components/ui";
import {
  deleteVehicleAction,
  saveVehicleAction,
} from "@/lib/account/garage-actions";

import { EMPTY_GARAGE_STATE } from "./garage-form-state";

export type EditableVehicle = {
  id: number;
  year: number;
  make: string;
  model: string;
  trim: string | null;
  nickname: string | null;
  plate: string | null;
  sizeCode: string | null;
  /** True while the shop is holding this car's tires — it cannot be removed. */
  inStorage: boolean;
};

/**
 * Add, edit and remove saved vehicles.
 *
 * A car the shop is currently storing tires for cannot be removed here: the
 * storage contract points at it, and deleting it would leave a rack nobody can
 * match to an owner. The button is replaced by the reason rather than being
 * disabled with no explanation.
 */
export function VehicleManager({ vehicles }: { vehicles: EditableVehicle[] }) {
  const [state, formAction, pending] = useActionState(saveVehicleAction, EMPTY_GARAGE_STATE);
  const [editing, setEditing] = useState<EditableVehicle | null>(null);
  const [open, setOpen] = useState(false);

  const start = (row: EditableVehicle | null) => {
    setEditing(row);
    setOpen(true);
  };

  const values = editing
    ? {
        year: String(editing.year),
        make: editing.make,
        model: editing.model,
        trim: editing.trim ?? "",
        nickname: editing.nickname ?? "",
        plate: editing.plate ?? "",
        sizeCode: editing.sizeCode ?? "",
      }
    : { year: "", make: "", model: "", trim: "", nickname: "", plate: "", sizeCode: "" };

  return (
    <div className="flex flex-col gap-s-5">
      {state.notice && (
        <FormAlert tone="notice" title="Saved">
          {state.notice}
        </FormAlert>
      )}

      <ul className="flex flex-col">
        {vehicles.map((vehicle) => (
          <li
            key={vehicle.id}
            className="flex flex-wrap items-start justify-between gap-s-4 border-t border-edge py-s-4"
          >
            <div className="flex min-w-0 flex-col gap-s-1">
              <span className="text-small text-chrome">
                {vehicle.nickname
                  ? `${vehicle.nickname} — ${vehicle.year} ${vehicle.make} ${vehicle.model}`
                  : `${vehicle.year} ${vehicle.make} ${vehicle.model}`}
                {vehicle.trim ? ` ${vehicle.trim}` : ""}
              </span>
              <span className="font-mono text-[12px] leading-[16px] text-steel">
                {vehicle.sizeCode ?? "size not on file"}
                {vehicle.plate ? ` · ${vehicle.plate}` : ""}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-s-2">
              <button
                type="button"
                onClick={() => start(vehicle)}
                className="min-h-[44px] px-s-2 font-mono text-mono-label uppercase text-steel hover:text-chrome focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch"
              >
                Edit
              </button>
              {vehicle.inStorage ? (
                <span className="max-w-[22ch] font-mono text-[11px] uppercase leading-[15px] tracking-[0.06em] text-steel">
                  We have its tires
                </span>
              ) : (
                <form action={deleteVehicleAction}>
                  <input type="hidden" name="vehicleId" value={vehicle.id} />
                  <button
                    type="submit"
                    className="min-h-[44px] px-s-2 font-mono text-mono-label uppercase text-steel hover:text-torch focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch"
                  >
                    Remove
                  </button>
                </form>
              )}
            </div>
          </li>
        ))}
      </ul>

      {open ? (
        <form
          key={editing?.id ?? "new"}
          action={formAction}
          className="flex max-w-[520px] flex-col gap-s-4 border-t border-edge pt-s-5"
          noValidate
        >
          {editing && <input type="hidden" name="vehicleId" value={editing.id} />}

          <h3 className="text-subhead text-chrome">
            {editing ? "Edit vehicle" : "Add a vehicle"}
          </h3>

          {state.formError && <FormAlert title="Cannot save">{state.formError}</FormAlert>}

          <Field
            label="Year"
            name="year"
            inputMode="numeric"
            mono
            required
            defaultValue={values.year}
            errors={state.fieldErrors.year}
          />
          <Field
            label="Make"
            name="make"
            required
            defaultValue={values.make}
            errors={state.fieldErrors.make}
          />
          <Field
            label="Model"
            name="model"
            required
            defaultValue={values.model}
            errors={state.fieldErrors.model}
          />
          <Field
            label="Trim"
            name="trim"
            defaultValue={values.trim}
            errors={state.fieldErrors.trim}
          />
          <Field
            label="What you call it"
            name="nickname"
            defaultValue={values.nickname}
            errors={state.fieldErrors.nickname}
            hint='"The wagon". Shows up on your storage card.'
          />
          <Field
            label="Plate"
            name="plate"
            mono
            defaultValue={values.plate}
            errors={state.fieldErrors.plate}
          />
          <Field
            label="Tire size"
            name="sizeCode"
            mono
            defaultValue={values.sizeCode}
            errors={state.fieldErrors.sizeCode}
            hint="Off the sidewall, like 225/65R17. Leave it blank if you are not sure."
          />

          <div className="flex flex-wrap gap-s-3">
            <Button type="submit" loading={pending}>
              {editing ? "Save" : "Add"}
            </Button>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                setEditing(null);
              }}
              className="min-h-[44px] px-s-3 font-mono text-mono-label uppercase text-steel hover:text-chrome focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch"
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <Button variant="secondary" className="self-start" onClick={() => start(null)}>
          Add a vehicle
        </Button>
      )}
    </div>
  );
}
