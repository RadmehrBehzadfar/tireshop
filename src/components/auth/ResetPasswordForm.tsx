"use client";

import { useActionState, useState } from "react";

import { Button } from "@/components/ui";
import { MIN_PASSWORD_LENGTH } from "@/lib/auth/password-rules";
import { resetPasswordAction } from "@/lib/auth/reset-actions";

import { EMPTY_AUTH_STATE } from "./form-state";
import { Field } from "./Field";
import { FormAlert } from "./FormAlert";

/**
 * The consume half. The token rides in a hidden field rather than being read
 * from the URL by this component, so the server sees exactly what the page
 * already validated, and a token that was fine a minute ago but has since been
 * spent fails in the action with a message rather than silently.
 */
export function ResetPasswordForm({ token }: { token: string }) {
  const [state, formAction, pending] = useActionState(resetPasswordAction, EMPTY_AUTH_STATE);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");

  return (
    <form action={formAction} className="flex flex-col gap-s-5" noValidate>
      <input type="hidden" name="token" value={token} />

      {state.formError && <FormAlert title="Cannot reset">{state.formError}</FormAlert>}

      <Field
        label="New password"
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
        Set the password
      </Button>

      <p className="text-small text-steel">
        Setting a new password signs out every device that was signed in to this
        account, including any that should not have been.
      </p>
    </form>
  );
}
