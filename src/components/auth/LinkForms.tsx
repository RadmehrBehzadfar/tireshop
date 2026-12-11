"use client";

import { useActionState, useState } from "react";

import { Button } from "@/components/ui";
import { acceptInviteAction, confirmEmailAction, confirmEmailChangeAction } from "@/lib/auth/link-actions";
import { MIN_PASSWORD_LENGTH } from "@/lib/auth/password-rules";

import { EMPTY_AUTH_STATE } from "./form-state";
import { Field } from "./Field";
import { FormAlert } from "./FormAlert";

/**
 * Forms behind emailed links. The token rides in a hidden field: the server
 * checks exactly what the page already validated, and a link spent since the
 * page loaded fails in the action with a message rather than silently.
 */

/**
 * Finishing sign-up: the link AND the password chosen at sign-up. Opening the
 * link alone confirms nothing (see src/lib/auth/links.ts).
 */
export function VerifyEmailForm({ token }: { token: string }) {
  const [state, formAction, pending] = useActionState(confirmEmailAction, EMPTY_AUTH_STATE);
  const [password, setPassword] = useState("");

  return (
    <form action={formAction} className="flex flex-col gap-s-5" noValidate>
      <input type="hidden" name="token" value={token} />
      {state.formError && <FormAlert title="Not confirmed">{state.formError}</FormAlert>}
      <Field
        label="Your password"
        name="password"
        type="password"
        autoComplete="current-password"
        required
        value={password}
        onChange={(event) => setPassword(event.target.value)}
        errors={state.fieldErrors.password}
        hint="The one you chose when you signed up."
      />
      <Button type="submit" loading={pending} className="w-full">
        Confirm and sign in
      </Button>
      <p className="text-small text-steel">
        Did not sign up? Close this page; nothing happens without the password.
      </p>
    </form>
  );
}

export function InviteForm({ token }: { token: string }) {
  const [state, formAction, pending] = useActionState(acceptInviteAction, EMPTY_AUTH_STATE);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");

  return (
    <form action={formAction} className="flex flex-col gap-s-5" noValidate>
      <input type="hidden" name="token" value={token} />
      {state.formError && <FormAlert title="Cannot do that">{state.formError}</FormAlert>}
      <Field
        label="Choose a password"
        name="password"
        type="password"
        autoComplete="new-password"
        required
        value={password}
        onChange={(event) => setPassword(event.target.value)}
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
      <Button type="submit" loading={pending} className="w-full">
        Set password
      </Button>
      <p className="text-small text-steel">
        Next you will set up an authenticator app. Every staff sign-in asks for a code from it.
      </p>
    </form>
  );
}

export function EmailChangeForm({ token }: { token: string }) {
  const [state, formAction, pending] = useActionState(confirmEmailChangeAction, EMPTY_AUTH_STATE);
  const [password, setPassword] = useState("");

  return (
    <form action={formAction} className="flex flex-col gap-s-5" noValidate>
      <input type="hidden" name="token" value={token} />
      {state.formError && <FormAlert title="Nothing changed">{state.formError}</FormAlert>}
      <Field
        label="Your account password"
        name="password"
        type="password"
        autoComplete="current-password"
        required
        value={password}
        onChange={(event) => setPassword(event.target.value)}
        errors={state.fieldErrors.password}
      />
      <Button type="submit" loading={pending} className="w-full">
        Use this address
      </Button>
      <p className="text-small text-steel">
        Everything signed in to the account will be signed out. Sign in again with the new address.
      </p>
    </form>
  );
}
