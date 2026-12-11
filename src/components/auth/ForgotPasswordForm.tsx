"use client";

import Link from "next/link";
import { useActionState, useState } from "react";

import { Button } from "@/components/ui";
import { requestPasswordResetAction } from "@/lib/auth/reset-actions";

import { EMPTY_AUTH_STATE } from "./form-state";
import { Field } from "./Field";
import { FormAlert } from "./FormAlert";

/**
 * The request half of the reset flow.
 *
 * The success wording is deliberately conditional — "if that address has an
 * account" — and it is the same whether or not it does. The form must not
 * become a way to ask the shop which of a list of email addresses are
 * customers, so the screen is as uninformative as the server is.
 */
export function ForgotPasswordForm({ email: initial = "" }: { email?: string }) {
  const [state, formAction, pending] = useActionState(
    requestPasswordResetAction,
    EMPTY_AUTH_STATE,
  );
  const [email, setEmail] = useState(initial);

  if (state.notice) {
    return (
      <div className="flex flex-col gap-s-5">
        <FormAlert tone="notice" title="Check your email">
          {state.notice}
        </FormAlert>
        <p className="text-small text-steel">
          Still nothing after a few minutes? The address may not have an account —{" "}
          <Link
            href="/register"
            className="text-chrome underline decoration-edge underline-offset-4 hover:decoration-torch"
          >
            create one
          </Link>
          , or call the shop and they will sort it out.
        </p>
      </div>
    );
  }

  return (
    <form action={formAction} className="flex flex-col gap-s-5" noValidate>
      {state.formError && <FormAlert title="Cannot do that">{state.formError}</FormAlert>}

      <Field
        label="Email"
        name="email"
        type="email"
        autoComplete="email"
        autoCapitalize="off"
        spellCheck={false}
        required
        value={email}
        onChange={(event) => setEmail(event.target.value)}
        errors={state.fieldErrors.email}
        hint="The address on your account. We will send a link that works once."
      />

      <Button type="submit" loading={pending} className="w-full">
        Send the link
      </Button>

      <p className="text-small text-steel">
        Remembered it?{" "}
        <Link
          href="/login"
          className="text-chrome underline decoration-edge underline-offset-4 hover:decoration-torch"
        >
          Sign in
        </Link>
        .
      </p>
    </form>
  );
}
