"use client";

import { useActionState, useState } from "react";

import { Field } from "@/components/auth/Field";
import { FormAlert } from "@/components/auth/FormAlert";
import { Button } from "@/components/ui";
import {
  deleteAddressAction,
  saveAddressAction,
  setDefaultAddressAction,
} from "@/lib/account/garage-actions";

import { EMPTY_GARAGE_STATE } from "./garage-form-state";

export type AddressRow = {
  id: number;
  label: string | null;
  line1: string;
  line2: string | null;
  city: string;
  province: string;
  postalCode: string;
  phone: string | null;
  isDefault: boolean;
};

const BLANK = {
  label: "",
  line1: "",
  line2: "",
  city: "",
  province: "ON",
  postalCode: "",
  phone: "",
};

/**
 * The customer's address book.
 *
 * One form, reused for adding and for editing: the difference is a hidden id,
 * which the server treats as "update the row that is both this id AND mine".
 * A separate edit screen would mean two code paths validating the same thing.
 */
export function AddressManager({ addresses }: { addresses: AddressRow[] }) {
  const [state, formAction, pending] = useActionState(saveAddressAction, EMPTY_GARAGE_STATE);
  const [editing, setEditing] = useState<AddressRow | null>(null);
  const [open, setOpen] = useState(false);

  const start = (row: AddressRow | null) => {
    setEditing(row);
    setOpen(true);
  };

  const values = editing
    ? {
        label: editing.label ?? "",
        line1: editing.line1,
        line2: editing.line2 ?? "",
        city: editing.city,
        province: editing.province,
        postalCode: editing.postalCode,
        phone: editing.phone ?? "",
      }
    : BLANK;

  return (
    <div className="flex flex-col gap-s-5">
      {state.notice && (
        <FormAlert tone="notice" title="Saved">
          {state.notice}
        </FormAlert>
      )}

      {addresses.length === 0 && !open && (
        <p className="text-small text-steel">
          Nothing saved yet. The shop does not ship tires, so an address is only used to
          reach you — but it saves typing at checkout.
        </p>
      )}

      <ul className="flex flex-col">
        {addresses.map((address) => (
          <li
            key={address.id}
            className="flex flex-wrap items-start justify-between gap-s-4 border-t border-edge py-s-4"
          >
            <div className="flex min-w-0 flex-col gap-s-1">
              <span className="flex flex-wrap items-center gap-s-2 text-small text-chrome">
                {address.label || address.line1}
                {address.isDefault && (
                  <span className="border border-edge px-s-2 py-[1px] font-mono text-[10px] uppercase leading-[16px] tracking-[0.12em] text-confirm">
                    Default
                  </span>
                )}
              </span>
              <span className="text-[13px] leading-[18px] text-steel">
                {address.line1}
                {address.line2 ? `, ${address.line2}` : ""}
                {", "}
                {address.city} {address.province}{" "}
                <span className="font-mono">{address.postalCode}</span>
              </span>
              {address.phone && (
                <span className="font-mono text-[12px] leading-[16px] text-steel">
                  {address.phone}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-s-2">
              {!address.isDefault && (
                <form action={setDefaultAddressAction}>
                  <input type="hidden" name="addressId" value={address.id} />
                  <button
                    type="submit"
                    className="min-h-[44px] px-s-2 font-mono text-mono-label uppercase text-steel hover:text-chrome focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch"
                  >
                    Make default
                  </button>
                </form>
              )}
              <button
                type="button"
                onClick={() => start(address)}
                className="min-h-[44px] px-s-2 font-mono text-mono-label uppercase text-steel hover:text-chrome focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch"
              >
                Edit
              </button>
              <form action={deleteAddressAction}>
                <input type="hidden" name="addressId" value={address.id} />
                <button
                  type="submit"
                  className="min-h-[44px] px-s-2 font-mono text-mono-label uppercase text-steel hover:text-torch focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch"
                >
                  Remove
                </button>
              </form>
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
          {editing && <input type="hidden" name="addressId" value={editing.id} />}

          <h3 className="text-subhead text-chrome">
            {editing ? "Edit address" : "Add an address"}
          </h3>

          {state.formError && <FormAlert title="Cannot save">{state.formError}</FormAlert>}

          <Field
            label="Label"
            name="label"
            defaultValue={values.label}
            errors={state.fieldErrors.label}
            hint="Home, work, the shop — whatever you call it."
          />
          <Field
            label="Street address"
            name="line1"
            autoComplete="address-line1"
            required
            defaultValue={values.line1}
            errors={state.fieldErrors.line1}
          />
          <Field
            label="Unit, buzzer, anything else"
            name="line2"
            autoComplete="address-line2"
            defaultValue={values.line2}
            errors={state.fieldErrors.line2}
          />
          <Field
            label="City"
            name="city"
            autoComplete="address-level2"
            required
            defaultValue={values.city}
            errors={state.fieldErrors.city}
          />
          <Field
            label="Province"
            name="province"
            autoComplete="address-level1"
            required
            defaultValue={values.province}
            errors={state.fieldErrors.province}
          />
          <Field
            label="Postal code"
            name="postalCode"
            autoComplete="postal-code"
            mono
            required
            defaultValue={values.postalCode}
            errors={state.fieldErrors.postalCode}
          />
          <Field
            label="Phone"
            name="phone"
            type="tel"
            autoComplete="tel"
            defaultValue={values.phone}
            errors={state.fieldErrors.phone}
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
          Add an address
        </Button>
      )}
    </div>
  );
}
