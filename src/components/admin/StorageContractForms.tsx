"use client";

import { startTransition, useActionState, useState, type FormEvent } from "react";

import { Button } from "@/components/ui";
import { IDLE_ACTION_STATE, type ActionState } from "@/lib/admin/types";
import { cn } from "@/lib/cn";

import { CheckboxRow, FieldRow, FormNotice, MoneyInput, SelectInput, TextAreaInput, TextInput } from "./Field";

type Action = (state: ActionState, formData: FormData) => Promise<ActionState>;

const FOCUS =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch";

/**
 * Submit by hand rather than through `action`, so a refused form keeps what
 * was typed: React resets an action form's fields when the action returns.
 */
function keepFieldsOnSubmit(dispatch: (formData: FormData) => void) {
  return (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    startTransition(() => dispatch(formData));
  };
}

/** The next free shelves, as chips that fill the rack field. */
function BayChips({ bays, value, onPick }: { bays: string[]; value: string; onPick: (bay: string) => void }) {
  if (bays.length === 0) return null;
  return (
    <span className="mt-s-2 flex flex-wrap gap-s-2">
      {bays.map((bay) => (
        <button
          key={bay}
          type="button"
          onClick={() => onPick(bay)}
          className={cn(
            "chamfer-8 border px-s-2 py-[2px] font-mono text-[11px]",
            value === bay ? "border-torch text-chrome" : "border-edge text-steel hover:border-steel",
            FOCUS,
          )}
        >
          {bay}
        </button>
      ))}
    </span>
  );
}

/* ─────────────────────────────────────────────────────── move a set ──*/

/** Record that a set moved to another shelf. The server refuses a shelf that is holding a set. */
export function StorageReassignForm({
  action,
  contractId,
  bay,
  freeBays,
}: {
  action: Action;
  contractId: number;
  bay: string;
  freeBays: string[];
}) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);
  const [value, setValue] = useState("");

  return (
    <form onSubmit={keepFieldsOnSubmit(formAction)} className="flex flex-col gap-s-3">
      <input type="hidden" name="contractId" value={contractId} />
      <FieldRow label={`From ${bay} to`} htmlFor={`reassign-${contractId}`}>
        <TextInput
          id={`reassign-${contractId}`}
          name="bay"
          maxLength={12}
          mono
          required
          value={value}
          onChange={(event) => setValue(event.currentTarget.value.toUpperCase())}
          placeholder="C-02-01"
        />
        <BayChips bays={freeBays} value={value} onPick={setValue} />
      </FieldRow>
      <div>
        <Button type="submit" variant="secondary" size="sm" loading={pending}>
          Move the set
        </Button>
      </div>
      <FormNotice ok={state.ok} message={state.error ?? state.message} />
    </form>
  );
}

/* ──────────────────────────────────────────────────── what is stored ──*/

export function StorageDetailsForm({
  action,
  contractId,
  initial,
  canEditPrice,
}: {
  action: Action;
  contractId: number;
  initial: {
    tireCount: number;
    sizeCode: string | null;
    tireDescription: string | null;
    treadDepths: number[];
    notes: string | null;
    autoRenew: boolean;
    priceDollars: string;
  };
  /** The season fee is the owner's to change. */
  canEditPrice: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);
  const [autoRenew, setAutoRenew] = useState(initial.autoRenew);

  return (
    <form onSubmit={keepFieldsOnSubmit(formAction)} className="flex flex-col gap-s-4">
      <input type="hidden" name="contractId" value={contractId} />
      <div className="grid gap-s-4 sm:grid-cols-[minmax(0,100px)_minmax(0,170px)_minmax(0,1fr)]">
        <FieldRow label="Tires" htmlFor={`details-count-${contractId}`}>
          <TextInput
            id={`details-count-${contractId}`}
            name="tireCount"
            type="number"
            min="1"
            max="8"
            mono
            defaultValue={String(initial.tireCount)}
          />
        </FieldRow>
        <FieldRow label="Size" htmlFor={`details-size-${contractId}`}>
          <TextInput
            id={`details-size-${contractId}`}
            name="sizeCode"
            maxLength={24}
            mono
            defaultValue={initial.sizeCode ?? ""}
            placeholder="225/65R17"
          />
        </FieldRow>
        <FieldRow label="Description" htmlFor={`details-description-${contractId}`}>
          <TextInput
            id={`details-description-${contractId}`}
            name="tireDescription"
            maxLength={160}
            defaultValue={initial.tireDescription ?? ""}
          />
        </FieldRow>
      </div>
      <div className="grid gap-s-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,160px)]">
        <FieldRow label="Tread depths (32nds)" htmlFor={`details-tread-${contractId}`} hint="One per tire, front left first.">
          <TextInput
            id={`details-tread-${contractId}`}
            name="treadDepths"
            maxLength={120}
            mono
            defaultValue={initial.treadDepths.join(", ")}
            placeholder="9, 9, 8.5, 8"
          />
        </FieldRow>
        {canEditPrice && (
          <FieldRow label="Season fee" htmlFor={`details-price-${contractId}`}>
            <MoneyInput id={`details-price-${contractId}`} name="price" defaultValue={initial.priceDollars} />
          </FieldRow>
        )}
      </div>
      <FieldRow label="Notes" htmlFor={`details-notes-${contractId}`} hint="Internal: not shown on the customer's pages. A customer who downloads their data or asks for it will see it.">
        <TextAreaInput
          id={`details-notes-${contractId}`}
          name="notes"
          rows={2}
          maxLength={500}
          defaultValue={initial.notes ?? ""}
        />
      </FieldRow>
      <CheckboxRow name="autoRenew" checked={autoRenew} onChange={setAutoRenew} label="Renews itself next season" />
      <div className="flex flex-wrap items-center gap-s-3">
        <Button type="submit" variant="secondary" size="sm" loading={pending}>
          Save changes
        </Button>
        <FormNotice ok={state.ok} message={state.error ?? state.message} />
      </div>
    </form>
  );
}

/* ───────────────────────────────────────────────────── swap and renew ──*/

export function StorageRenewForm({
  action,
  contractId,
  bay,
  freeBays,
  windowLabel,
  nextSetLabel,
  initial,
  canEditPrice,
}: {
  action: Action;
  contractId: number;
  bay: string;
  freeBays: string[];
  windowLabel: string;
  /** "Winter set" — the set coming off the car onto the rack. */
  nextSetLabel: string;
  initial: { tireCount: number; sizeCode: string | null; priceDollars: string };
  canEditPrice: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);
  const [shelf, setShelf] = useState("");

  return (
    <form onSubmit={keepFieldsOnSubmit(formAction)} className="flex flex-col gap-s-4">
      <input type="hidden" name="contractId" value={contractId} />
      <p className="text-small text-steel">
        The stored set goes back on the car and this contract is closed. The {nextSetLabel.toLowerCase()} coming off goes
        onto the rack under a new contract: <span className="text-chrome">{windowLabel}</span>.
      </p>
      <div className="grid gap-s-4 sm:grid-cols-[minmax(0,100px)_minmax(0,170px)_minmax(0,1fr)]">
        <FieldRow label="Tires" htmlFor={`renew-count-${contractId}`}>
          <TextInput
            id={`renew-count-${contractId}`}
            name="tireCount"
            type="number"
            min="1"
            max="8"
            mono
            defaultValue={String(initial.tireCount)}
          />
        </FieldRow>
        <FieldRow label="Size" htmlFor={`renew-size-${contractId}`}>
          <TextInput
            id={`renew-size-${contractId}`}
            name="sizeCode"
            maxLength={24}
            mono
            defaultValue={initial.sizeCode ?? ""}
          />
        </FieldRow>
        <FieldRow label="Description" htmlFor={`renew-description-${contractId}`}>
          <TextInput
            id={`renew-description-${contractId}`}
            name="tireDescription"
            maxLength={160}
            placeholder={`${nextSetLabel} on alloys`}
          />
        </FieldRow>
      </div>
      <div className="grid gap-s-4 sm:grid-cols-2">
        <FieldRow label="Tread depths (32nds)" htmlFor={`renew-tread-${contractId}`} hint="Of the set coming off.">
          <TextInput id={`renew-tread-${contractId}`} name="treadDepths" maxLength={120} mono placeholder="9, 9, 8.5, 8" />
        </FieldRow>
        <FieldRow
          label="Season fee"
          htmlFor={`renew-price-${contractId}`}
          hint={canEditPrice ? "Before HST." : "The owner sets the fee."}
        >
          <MoneyInput
            id={`renew-price-${contractId}`}
            name="price"
            defaultValue={initial.priceDollars}
            readOnly={!canEditPrice}
          />
        </FieldRow>
        <FieldRow label="Shelf" htmlFor={`renew-bay-${contractId}`} hint={`Blank keeps ${bay}.`}>
          <TextInput
            id={`renew-bay-${contractId}`}
            name="bay"
            maxLength={12}
            mono
            value={shelf}
            onChange={(event) => setShelf(event.currentTarget.value.toUpperCase())}
            placeholder={bay}
          />
          <BayChips bays={freeBays} value={shelf} onPick={setShelf} />
        </FieldRow>
        <FieldRow label="The set is" htmlFor={`renew-status-${contractId}`}>
          <SelectInput id={`renew-status-${contractId}`} name="status" defaultValue="active">
            <option value="active">Here now — racked today</option>
            <option value="awaiting_dropoff">Coming in later — hold the shelf</option>
          </SelectInput>
        </FieldRow>
      </div>
      <div className="flex flex-wrap items-center gap-s-3">
        <Button type="submit" variant="secondary" size="sm" loading={pending}>
          Swap and renew
        </Button>
        <FormNotice ok={state.ok} message={state.error ?? state.message} />
      </div>
    </form>
  );
}

/* ──────────────────────────────────────────── a counter account's email ──*/

/**
 * Give a walk-in's counter account its real address (owner only; the action
 * checks). A claim link goes to it; reminders wait until it is opened.
 */
export function StorageCustomerEmailForm({
  action,
  userId,
  contractId,
  reminderWording,
}: {
  action: Action;
  userId: number;
  contractId: number;
  reminderWording: string;
}) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);
  const [reminders, setReminders] = useState(true);

  return (
    <form onSubmit={keepFieldsOnSubmit(formAction)} className="flex flex-col gap-s-3">
      <input type="hidden" name="userId" value={userId} />
      <input type="hidden" name="contractId" value={contractId} />
      <FieldRow label="Their email" htmlFor={`counter-email-${userId}`} hint="Read it back to them: a claim link goes to it.">
        <TextInput id={`counter-email-${userId}`} name="email" type="email" maxLength={254} required autoComplete="off" />
      </FieldRow>
      <CheckboxRow
        name="reminders"
        checked={reminders}
        onChange={setReminders}
        label="They want the swap reminder by email"
        hint={`Read this to them: “${reminderWording}”`}
      />
      <div className="flex flex-wrap items-center gap-s-3">
        <Button type="submit" variant="secondary" size="sm" loading={pending} disabled={state.ok}>
          Add the address
        </Button>
        <FormNotice ok={state.ok} message={state.error ?? state.message} />
      </div>
    </form>
  );
}
