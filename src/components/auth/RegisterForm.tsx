"use client";

import Link from "next/link";
import { useActionState, useState, type ChangeEvent } from "react";

import { SHOP_IDENTITY_LINE } from "@/components/shop/shop-info";
import { Button } from "@/components/ui";
import { registerAction } from "@/lib/auth/actions";
import { MIN_PASSWORD_LENGTH } from "@/lib/auth/password-rules";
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

/**
 * The words beside the reminder box. They ARE the consent on record: the
 * action stores SERVICE_REMINDER_WORDING_V1 (src/lib/compliance/consent.ts),
 * which is exactly this sentence, then the identity line shown under the box
 * (SHOP_IDENTITY_LINE = CONSENT_IDENTITY), then its version tag. Change one,
 * change the other and bump the tag — a test holds them together. Promotions
 * wording is never offered here: none has been approved.
 */
const REMINDER_CONSENT_WORDING =
  "Email me the changeover reminder for tires I store with the shop: one message before winter and one in spring. " +
  "Nothing else. I can turn it off at any time from the link in the email or from my account.";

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

  /* The same answer whether or not the address already had an account: only
     the mailbox learns which (see src/lib/auth/register.ts). */
  if (state.notice) {
    return (
      <div className="flex flex-col gap-s-5">
        <FormAlert tone="notice" title="Check your email">
          {state.notice}
        </FormAlert>
        <Link href={loginHref} className="font-mono text-mono-label uppercase text-torch hover:text-chrome">
          Sign in &rarr;
        </Link>
      </div>
    );
  }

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
          hint="Optional. How the shop reaches you when your tires are ready."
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
          hint={`At least ${MIN_PASSWORD_LENGTH} characters.`}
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

        {/* Who is asking, and where the privacy policy is, at the point of
            collection (CASL s.10, PIPEDA openness). Ticked or not, the answer
            is recorded with these words. */}
        <div className="flex flex-col gap-s-2">
          <CheckField
            label={REMINDER_CONSENT_WORDING}
            name="marketingOptIn"
            checked={optIn}
            onChange={(event) => setOptIn(event.target.checked)}
            aria-describedby="register-consent-identity"
          />
          {/* Lined up under the label's text, so it reads as the box's own small
              print: a spacer the box's width (s-4) and the same gap (s-3) as
              CheckField puts between the box and its words. */}
          <div className="flex gap-s-3">
            <span aria-hidden="true" className="w-s-4 shrink-0" />
            <p id="register-consent-identity" className="text-[12px] leading-[16px] text-steel">
              Asked by {SHOP_IDENTITY_LINE} What we keep and why:{" "}
              <Link
                href="/privacy"
                className="text-chrome underline decoration-edge underline-offset-4 hover:decoration-torch"
              >
                privacy policy
              </Link>
              .
            </p>
          </div>
        </div>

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
