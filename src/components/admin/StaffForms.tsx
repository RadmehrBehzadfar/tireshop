"use client";

import { useActionState, useState } from "react";

import { Button } from "@/components/ui";
import { IDLE_ACTION_STATE, type ActionState } from "@/lib/admin/types";

import { AdminNotice as Notice } from "./AdminNotice";
import { FieldRow, TextInput } from "./Field";

/**
 * The forms on /admin/staff.
 *
 * The actions are handed in by the server page rather than imported, so this
 * file stays free of anything server-side — and every one of them re-checks,
 * on the server, that the caller is a live owner before it reads a thing.
 * What this file decides is only which buttons to offer; the server decides
 * what is allowed (the last-owner guard, "not your own login", and so on) and
 * says so in the notice when it refuses.
 *
 * Every result line is an AdminNotice: a live region mounted from the first
 * render, so a screen reader announces it when it fills.
 */

export type StaffAction = (state: ActionState, formData: FormData) => Promise<ActionState>;

/** The page's one primary action. */
export function StaffInviteForm({ action }: { action: StaffAction }) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);

  return (
    <form action={formAction} className="flex flex-col gap-s-4">
      <div className="grid gap-s-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)_auto] md:items-end">
        <FieldRow label="Name" htmlFor="invite-name">
          <TextInput id="invite-name" name="name" required maxLength={120} autoComplete="off" placeholder="Their full name" />
        </FieldRow>
        <FieldRow label="Email" htmlFor="invite-email">
          <TextInput
            id="invite-email"
            name="email"
            type="email"
            required
            maxLength={254}
            autoComplete="off"
            mono
            placeholder="name@work-address"
          />
        </FieldRow>
        <Button type="submit" variant="primary" size="sm" loading={pending}>
          Send invitation
        </Button>
      </div>
      <Notice state={state} />
    </form>
  );
}

/**
 * The buttons on one live login. Each is its own form with its own state, so
 * a slow email send on one does not grey out the others.
 */
export function StaffMemberActions({
  userId,
  name,
  role,
  isSelf,
  enrolled,
  verified,
  otherUsableOwners,
  changeRole,
  resendLink,
  resetTwoFactor,
  remove,
}: {
  userId: number;
  name: string;
  role: string;
  isSelf: boolean;
  enrolled: boolean;
  /** Has taken up the invitation (chosen a password). Only then can they be made an owner. */
  verified: boolean;
  /** Owners other than this login who can sign in. Demoting or removing an owner needs at least one. */
  otherUsableOwners: number;
  changeRole: StaffAction;
  resendLink: StaffAction;
  resetTwoFactor: StaffAction;
  remove: StaffAction;
}) {
  const [roleState, roleAction, rolePending] = useActionState(changeRole, IDLE_ACTION_STATE);
  const [linkState, linkAction, linkPending] = useActionState(resendLink, IDLE_ACTION_STATE);
  const [factorState, factorAction, factorPending] = useActionState(resetTwoFactor, IDLE_ACTION_STATE);
  const [removeState, removeAction, removePending] = useActionState(remove, IDLE_ACTION_STATE);
  const [confirming, setConfirming] = useState(false);

  const nextRole = role === "owner" ? "staff" : "owner";
  /* Not offered where the server would only refuse: the last owner who can
     sign in, or a login whose invitation is still out. The server guards
     both regardless. */
  const lastOwner = role === "owner" && otherUsableOwners === 0;
  const canChangeRole = nextRole === "owner" ? verified : !lastOwner;
  const roleLabel = isSelf ? "Step down to staff" : nextRole === "owner" ? "Make owner" : "Make staff";

  return (
    <div className="flex flex-col gap-s-3">
      <div className="flex flex-wrap items-start gap-s-2">
        {canChangeRole && (!isSelf || role === "owner") && (
          <form action={roleAction}>
            <input type="hidden" name="userId" value={userId} />
            <input type="hidden" name="role" value={nextRole} />
            <Button type="submit" variant="secondary" size="sm" disabled={rolePending} loading={rolePending}>
              {roleLabel}
            </Button>
          </form>
        )}

        {!isSelf && (
          <form action={linkAction}>
            <input type="hidden" name="userId" value={userId} />
            <Button type="submit" variant="secondary" size="sm" disabled={linkPending} loading={linkPending}>
              Send set-password link
            </Button>
          </form>
        )}

        {!isSelf && enrolled && (
          <form action={factorAction}>
            <input type="hidden" name="userId" value={userId} />
            <Button type="submit" variant="ghost" size="sm" disabled={factorPending} loading={factorPending}>
              Reset authenticator
            </Button>
          </form>
        )}

        {!isSelf && !lastOwner && !confirming && (
          <Button type="button" variant="ghost" size="sm" onClick={() => setConfirming(true)}>
            Remove login
          </Button>
        )}
      </div>

      {!isSelf && confirming && (
        <form
          action={removeAction}
          className="flex flex-col gap-s-3 border-t border-edge pt-s-3 sm:flex-row sm:items-center"
        >
          <input type="hidden" name="userId" value={userId} />
          <p className="min-w-0 flex-1 text-small text-chrome">
            {name} will be signed out at once and will not be able to sign in again. Everything they
            did stays on the record. You can reinstate the login later with a fresh invite.
          </p>
          <div className="flex shrink-0 items-center gap-s-2">
            <Button type="submit" variant="secondary" size="sm" disabled={removePending} loading={removePending}>
              Remove {name.split(/\s+/)[0]}&rsquo;s login
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setConfirming(false)}>
              Keep
            </Button>
          </div>
        </form>
      )}

      {isSelf && (
        <p className="text-small text-steel">
          {lastOwner
            ? "You are the only owner who can sign in, so your login cannot be demoted or removed. Make someone else an owner first — someone who has accepted their invitation."
            : "Your own password and authenticator are managed from your account’s security page."}
        </p>
      )}
      {!isSelf && !verified && (
        <p className="text-small text-steel">
          Can be made an owner once they have accepted the invitation and chosen a password.
        </p>
      )}

      <Notice state={roleState} />
      <Notice state={linkState} />
      <Notice state={factorState} />
      <Notice state={removeState} />
    </div>
  );
}

/** One removed login: bring it back with a fresh invite. */
export function StaffReinstateForm({ userId, action }: { userId: number; action: StaffAction }) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);

  return (
    <form action={formAction} className="flex flex-col items-start gap-s-2">
      <input type="hidden" name="userId" value={userId} />
      <Button type="submit" variant="secondary" size="sm" disabled={pending || state.ok} loading={pending}>
        {state.ok ? "Reinstated" : "Reinstate"}
      </Button>
      <Notice state={state} />
    </form>
  );
}
