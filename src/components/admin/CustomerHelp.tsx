"use client";

import { useActionState, useState } from "react";

import { Button } from "@/components/ui";
import { IDLE_ACTION_STATE, type ActionState } from "@/lib/admin/types";
import { STAFF_OPT_OUT_IDLE, type StaffOptOutState } from "@/lib/compliance/staff-opt-out-state";

import { AdminNotice } from "./AdminNotice";
import { FieldRow, SelectInput, TextAreaInput, TextInput } from "./Field";

/**
 * The customer page's help desk: what staff do for a customer on the phone or
 * at the counter. Each form is its own `useActionState`, so one slow email
 * send never greys out the rest.
 *
 * The actions are handed in by the server page. Each re-checks the caller on
 * the server (owner or staff; owner for the email change and the closure) and
 * refuses any account that is not an open customer account — this file only
 * decides which forms to show.
 */

type Action = (state: ActionState, formData: FormData) => Promise<ActionState>;

/** One button: a reset link to the address on file. The link itself is never shown. */
export function CustomerResetLinkForm({ userId, action }: { userId: number; action: Action }) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);
  return (
    <form action={formAction} className="flex flex-col gap-s-2">
      <input type="hidden" name="userId" value={userId} />
      <p className="text-small text-steel">
        Emails a one-hour reset link to the address above. The customer chooses the new password; nobody
        at the shop sees the link.
      </p>
      <div>
        <Button type="submit" variant="secondary" size="sm" disabled={pending} loading={pending}>
          Send reset link
        </Button>
      </div>
      <AdminNotice state={state} />
    </form>
  );
}

/** Phone number and the shop's note on the account. */
export function CustomerContactForm({
  userId,
  phone,
  notes,
  action,
}: {
  userId: number;
  phone: string | null;
  notes: string | null;
  action: Action;
}) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);
  return (
    <form action={formAction} className="flex flex-col gap-s-3">
      <input type="hidden" name="userId" value={userId} />
      <FieldRow label="Phone" htmlFor={`phone-${userId}`}>
        <TextInput
          id={`phone-${userId}`}
          name="phone"
          type="tel"
          mono
          maxLength={40}
          defaultValue={phone ?? ""}
          placeholder="905-555-0134"
          autoComplete="off"
        />
      </FieldRow>
      <FieldRow label="Shop note" htmlFor={`notes-${userId}`} hint="Internal: not shown on the customer's pages. A customer who downloads their data or asks for it will see it.">
        <TextAreaInput
          id={`notes-${userId}`}
          name="notes"
          rows={3}
          maxLength={1000}
          defaultValue={notes ?? ""}
          placeholder="Prefers a call to an email. Trade pricing agreed with the owner."
        />
      </FieldRow>
      <div className="flex items-center gap-s-3">
        <Button type="submit" variant="secondary" size="sm" loading={pending}>
          Save
        </Button>
      </div>
      <AdminNotice state={state} />
    </form>
  );
}

/** Owner only: a link to the NEW address; nothing changes until the customer confirms it there. */
export function CustomerEmailChangeForm({ userId, action }: { userId: number; action: Action }) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);
  return (
    <form action={formAction} className="flex flex-col gap-s-3">
      <input type="hidden" name="userId" value={userId} />
      <FieldRow
        label="New email address"
        htmlFor={`email-${userId}`}
        hint="A confirmation link goes there. The change happens only when the customer opens it and enters their password."
      >
        <TextInput
          id={`email-${userId}`}
          name="email"
          type="email"
          mono
          required
          maxLength={254}
          autoComplete="off"
          placeholder="new@address"
        />
      </FieldRow>
      <div>
        <Button type="submit" variant="secondary" size="sm" disabled={pending} loading={pending}>
          Send confirmation link
        </Button>
      </div>
      <AdminNotice state={state} />
    </form>
  );
}

const OPT_OUT_CHOICES = [
  { value: "marketing_email", label: "Offers and news" },
  { value: "service_reminders", label: "Swap-season reminders" },
  { value: "all", label: "Everything optional" },
] as const;

/**
 * "Stop sending me those", said on the phone or at the counter (CASL: it must
 * work as well as the link does). Withdrawals only — see
 * lib/compliance/staff-actions.ts for why staff never record a grant.
 */
export function CustomerOptOutForm({
  userId,
  action,
}: {
  userId: number;
  action: (state: StaffOptOutState, formData: FormData) => Promise<StaffOptOutState>;
}) {
  const [state, formAction, pending] = useActionState(action, STAFF_OPT_OUT_IDLE);
  return (
    <form action={formAction} className="flex flex-col gap-s-3">
      <input type="hidden" name="userId" value={userId} />
      <FieldRow label="The customer asked us to stop" htmlFor={`optout-${userId}`}>
        <SelectInput id={`optout-${userId}`} name="kind" defaultValue="marketing_email">
          {OPT_OUT_CHOICES.map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.label}
            </option>
          ))}
        </SelectInput>
      </FieldRow>
      <div>
        <Button type="submit" variant="secondary" size="sm" disabled={pending} loading={pending}>
          Record opt-out
        </Button>
      </div>
      <AdminNotice
        state={{
          ok: state.status === "done",
          message: state.status === "done" ? state.message : null,
          error: state.status === "error" ? state.message : null,
        }}
      />
    </form>
  );
}

/**
 * Owner only, and it cannot be undone: the account's email address is typed
 * to confirm. Behind a reveal so it is never one stray click away.
 */
export function CustomerCloseForm({ userId, email, action }: { userId: number; email: string; action: Action }) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);
  const [open, setOpen] = useState(false);

  if (!open && !state.ok) {
    return (
      <div className="flex flex-col gap-s-2">
        <p className="text-small text-steel">
          Erases their name, email, phone, addresses, vehicles and chats. Orders stay on the books under
          &ldquo;Closed account&rdquo;. Refused while tires are in the rack or work is in progress.
        </p>
        <div>
          <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(true)}>
            Close account…
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form action={formAction} className="flex flex-col gap-s-3">
      <input type="hidden" name="userId" value={userId} />
      {!state.ok && (
        <>
          <FieldRow
            label="Type the account’s email to confirm"
            htmlFor={`close-${userId}`}
            hint={<>This cannot be undone. A closing notice goes to <span className="font-mono">{email}</span>.</>}
          >
            <TextInput
              id={`close-${userId}`}
              name="confirm"
              type="email"
              mono
              required
              autoComplete="off"
              placeholder={email}
            />
          </FieldRow>
          <div className="flex items-center gap-s-2">
            <Button type="submit" variant="secondary" size="sm" disabled={pending} loading={pending}>
              Close this account
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
              Cancel
            </Button>
          </div>
        </>
      )}
      <AdminNotice state={state} />
    </form>
  );
}
