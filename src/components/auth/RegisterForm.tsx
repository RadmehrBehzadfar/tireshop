"use client";

import Link from "next/link";
import { useActionState, useState, type ChangeEvent } from "react";

import { Button } from "@/components/ui";
import { registerAction } from "@/lib/auth/actions";
import { EMPTY_AUTH_STATE } from "./form-state";
import { CheckField, Field } from "./Field";
import { FormAlert } from "./FormAlert";

type Values = {
  name: string;
  email: string;
  phone: string;
  password: string;
  confirm: string;
};

const EMPTY: Values = { name: "", email: "", phone: "", password: "", confirm: "" };

export function RegisterForm({ next }: { next?: string }) {
  const [state, formAction, pending] = useActionState(registerAction, EMPTY_AUTH_STATE);

  // Controlled for the same reason as the sign-in form: React resets an
  // uncontrolled form once its action resolves.
  const [values, setValues] = useState<Values>(EMPTY);
  const [optIn, setOptIn] = useState(false);

  const set =
    (key: keyof Values) => (event: ChangeEvent<HTMLInputElement>) =>
      setValues((current) => ({ ...current, [key]: event.target.value }));

  const loginHref = next ? `/login?next=${encodeURIComponent(next)}` : "/login";

  return (
    <div className="flex flex-col gap-s-6">
      <form action={formAction} className="flex flex-col gap-s-5" noValidate>
        {next && <input type="hidden" name="next" value={next} />}

        {state.formError && (
          <FormAlert title="Cannot create account">{state.formError}</FormAlert>
        )}

        <Field
          label="Name"
          name="name"
          autoComplete="name"
          required
          value={values.name}
          onChange={set("name")}
          errors={state.fieldErrors.name}
        />

        <Field
          label="Email"
          name="email"
          type="email"
          autoComplete="email"
          autoCapitalize="off"
          spellCheck={false}
          required
          value={values.email}
          onChange={set("email")}
          errors={state.fieldErrors.email}
        />

        <Field
          label="Phone"
          name="phone"
          type="tel"
          autoComplete="tel"
          mono
          hint="Optional. We text you when your swap window opens."
          value={values.phone}
          onChange={set("phone")}
          errors={state.fieldErrors.phone}
        />

        <Field
          label="Password"
          name="password"
          type="password"
          autoComplete="new-password"
          required
          hint="At least 8 characters."
          value={values.password}
          onChange={set("password")}
          errors={state.fieldErrors.password}
        />

        <Field
          label="Confirm password"
          name="confirm"
          type="password"
          autoComplete="new-password"
          required
          value={values.confirm}
          onChange={set("confirm")}
          errors={state.fieldErrors.confirm}
        />

        <CheckField
          label="Email me when my seasonal swap window opens. Nothing else."
          name="marketingOptIn"
          checked={optIn}
          onChange={(event) => setOptIn(event.target.checked)}
        />

        <Button type="submit" loading={pending} className="w-full">
          Create account
        </Button>
      </form>

      <p className="text-small text-steel">
        Already have an account?{" "}
        <Link
          href={loginHref}
          className="text-chrome underline decoration-edge underline-offset-4 hover:decoration-torch"
        >
          Sign in
        </Link>
        .
      </p>
    </div>
  );
}
