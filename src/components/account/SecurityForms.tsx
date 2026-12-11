"use client";

import { useActionState, useState } from "react";

import { Field } from "@/components/auth/Field";
import { EMPTY_AUTH_STATE } from "@/components/auth/form-state";
import { FormAlert } from "@/components/auth/FormAlert";
import { Button } from "@/components/ui";
import { changePasswordAction, closeAccountAction } from "@/lib/auth/account-actions";
import { MIN_PASSWORD_LENGTH } from "@/lib/auth/password-rules";

/* ───────────────────────────────────────────────────────── change password ── */

export function ChangePasswordForm() {
  const [state, formAction, pending] = useActionState(changePasswordAction, EMPTY_AUTH_STATE);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");

  return (
    <form action={formAction} className="flex max-w-[520px] flex-col gap-s-4" noValidate>
      {state.formError && <FormAlert title="Cannot change it">{state.formError}</FormAlert>}
      {state.notice && (
        <FormAlert tone="notice" title="Done">
          {state.notice}
        </FormAlert>
      )}

      <Field
        label="Current password"
        name="current"
        type="password"
        autoComplete="current-password"
        required
        value={current}
        onChange={(event) => setCurrent(event.target.value)}
        errors={state.fieldErrors.current}
      />
      <Field
        label="New password"
        name="password"
        type="password"
        autoComplete="new-password"
        required
        value={next}
        onChange={(event) => setNext(event.target.value)}
        errors={state.fieldErrors.password}
        hint={`At least ${MIN_PASSWORD_LENGTH} characters. Longer beats complicated.`}
      />
      <Field
        label="Again"
        name="confirm"
        type="password"
        autoComplete="new-password"
        required
        value={confirm}
        onChange={(event) => setConfirm(event.target.value)}
        errors={state.fieldErrors.confirm}
      />

      <Button type="submit" loading={pending} variant="secondary" className="self-start">
        Change password
      </Button>
      <p className="text-[12px] leading-[16px] text-steel">
        Every other device signed in to this account gets signed out. You stay signed in
        here.
      </p>
    </form>
  );
}

/* ──────────────────────────────────────────────────────────── close account ── */

/**
 * Closing an account is irreversible, so the form is deliberately awkward: the
 * password AND a typed confirmation. Nobody does this by misclicking.
 */
export function CloseAccountForm() {
  const [state, formAction, pending] = useActionState(closeAccountAction, EMPTY_AUTH_STATE);
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");

  if (!open) {
    return (
      <div className="flex flex-col items-start gap-s-3">
        <p className="max-w-[60ch] text-small text-steel">
          Erases your saved addresses, saved vehicles and chat history, and takes your
          name, email and phone off your account, your past orders and appointments, and
          the emails and records about them. The notes you left with orders are deleted.
          The orders themselves — what was bought, when, and for how much — stay on file,
          because a business has to keep sales records for six years, as do the
          shop&rsquo;s own notes on the work, with your name, email and phone taken out.
          If an order went through the shop&rsquo;s till system, the shop removes your
          details there by hand.
        </p>
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="min-h-[44px] border border-edge px-s-4 font-mono text-mono-label uppercase text-steel chamfer-9 hover:border-torch hover:text-chrome focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch"
        >
          Close my account
        </button>
      </div>
    );
  }

  return (
    <form action={formAction} className="flex max-w-[520px] flex-col gap-s-4" noValidate>
      {state.formError && <FormAlert title="Cannot close it">{state.formError}</FormAlert>}

      <FormAlert tone="notice" title="This cannot be undone">
        Once it is done we cannot put your account back. If you only want to stop the
        emails, turn the reminder off under Your details instead.
      </FormAlert>

      <Field
        label="Your password"
        name="password"
        type="password"
        autoComplete="current-password"
        required
        value={password}
        onChange={(event) => setPassword(event.target.value)}
        errors={state.fieldErrors.password}
      />
      <Field
        label="Type CLOSE to confirm"
        name="confirm"
        mono
        required
        autoComplete="off"
        value={confirm}
        onChange={(event) => setConfirm(event.target.value)}
        errors={state.fieldErrors.confirm}
      />

      <div className="flex flex-wrap gap-s-3">
        <Button type="submit" loading={pending} variant="secondary">
          Close my account
        </Button>
        <button
          type="button"
          onClick={() => setOpen(false)}
          className="min-h-[44px] px-s-3 font-mono text-mono-label uppercase text-steel hover:text-chrome focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch"
        >
          Keep my account
        </button>
      </div>
    </form>
  );
}
