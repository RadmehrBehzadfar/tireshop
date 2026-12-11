"use client";

import Link from "next/link";
import { useActionState, useState } from "react";

import { Button } from "@/components/ui";
import {
  cancelTwoFactorAction,
  confirmEnrolmentAction,
  replaceRecoveryCodesAction,
  verifyTwoFactorAction,
} from "@/lib/auth/mfa-actions";

import { EMPTY_AUTH_STATE } from "./form-state";
import { Field } from "./Field";
import { FormAlert } from "./FormAlert";
import { EMPTY_TWO_FACTOR_STATE } from "./two-factor-state";

/**
 * The second step of an owner or staff sign-in, and setting it up.
 *
 * Plain text, no QR library: the setup key and the otpauth:// line are what
 * every authenticator app's "enter a setup key" screen takes.
 */

function CodeField({
  errors,
  value,
  onChange,
}: {
  errors?: string[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <Field
      label="Code"
      name="code"
      inputMode="numeric"
      autoComplete="one-time-code"
      autoCapitalize="off"
      spellCheck={false}
      mono
      required
      value={value}
      onChange={(event) => onChange(event.target.value)}
      errors={errors}
      hint="Six digits from your authenticator app."
    />
  );
}

/** The ten recovery codes, shown the one time they exist. */
export function RecoveryCodes({ codes }: { codes: string[] }) {
  return (
    <div className="flex flex-col gap-s-3 border border-edge bg-panel p-s-5 chamfer-14">
      <span className="font-mono text-mono-label uppercase text-steel">Recovery codes</span>
      <ul className="grid grid-cols-2 gap-s-2">
        {codes.map((code) => (
          <li key={code} className="font-mono text-mono-spec text-chrome">
            {code}
          </li>
        ))}
      </ul>
      <p className="text-small text-steel">
        Each one signs you in once if your phone is lost. Write them down or print this page and
        keep them somewhere safe. They will not be shown again.
      </p>
    </div>
  );
}

export function VerifyTwoFactorForm({ next }: { next?: string }) {
  const [state, formAction, pending] = useActionState(verifyTwoFactorAction, EMPTY_AUTH_STATE);
  const [code, setCode] = useState("");

  return (
    <div className="flex flex-col gap-s-5">
      <form action={formAction} className="flex flex-col gap-s-5" noValidate>
        {next && <input type="hidden" name="next" value={next} />}
        {state.formError && <FormAlert>{state.formError}</FormAlert>}
        <CodeField value={code} onChange={setCode} errors={state.fieldErrors.code} />
        <Button type="submit" loading={pending} className="w-full">
          Continue
        </Button>
        <p className="text-small text-steel">Lost your phone? Type one of your recovery codes instead.</p>
      </form>
      <form action={cancelTwoFactorAction}>
        <button
          type="submit"
          className="font-mono text-mono-label uppercase text-steel hover:text-chrome focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch"
        >
          Start again
        </button>
      </form>
    </div>
  );
}

export function TwoFactorSetup({
  secret,
  uri,
  enrolled,
  problem,
  next,
}: {
  /** Grouped for typing. Null once enrolled, or when enrolment cannot start. */
  secret: string | null;
  uri: string | null;
  enrolled: boolean;
  problem: string | null;
  next?: string;
}) {
  const [state, formAction, pending] = useActionState(confirmEnrolmentAction, EMPTY_TWO_FACTOR_STATE);
  const [code, setCode] = useState("");
  const continueHref = next ?? "/admin";

  // Checked first: finishing enrolment re-renders this page as "enrolled",
  // and the codes must still be on screen when it does.
  if (state.recoveryCodes) {
    return (
      <div className="flex flex-col gap-s-5">
        <FormAlert tone="notice" title="Two-step sign-in is on">
          From now on, signing in asks for a code from your app after your password.
        </FormAlert>
        <RecoveryCodes codes={state.recoveryCodes} />
        <Link href={continueHref} className="font-mono text-mono-label uppercase text-torch hover:text-chrome">
          I have saved them. Continue &rarr;
        </Link>
      </div>
    );
  }

  if (enrolled) {
    return (
      <div className="flex flex-col gap-s-4">
        <FormAlert tone="notice" title="Already set up">
          Two-step sign-in is on for this account.
        </FormAlert>
        <Link href={continueHref} className="font-mono text-mono-label uppercase text-torch hover:text-chrome">
          Continue &rarr;
        </Link>
      </div>
    );
  }

  if (problem || !secret || !uri) {
    return <FormAlert title="Cannot set it up">{problem ?? "Reload this page to try again."}</FormAlert>;
  }

  return (
    <form action={formAction} className="flex flex-col gap-s-5" noValidate>
      {state.formError && <FormAlert title="Not yet">{state.formError}</FormAlert>}

      <ol className="flex list-decimal flex-col gap-s-3 pl-s-5 text-small text-steel">
        <li>Open an authenticator app on your phone and choose to add an account with a setup key.</li>
        <li>Type in this key, as a time-based code:</li>
      </ol>
      <p className="border border-edge bg-panel-2 px-s-4 py-s-3 font-mono text-mono-spec break-all text-chrome chamfer-8">
        {secret}
      </p>
      <details className="text-small text-steel">
        <summary className="cursor-pointer font-mono text-mono-label uppercase">Setup link instead</summary>
        <p className="mt-s-2 font-mono text-[12px] leading-[16px] break-all text-steel">{uri}</p>
      </details>
      <p className="text-small text-steel">Then type the six-digit code the app shows.</p>

      <CodeField value={code} onChange={setCode} errors={state.fieldErrors.code} />
      <Button type="submit" loading={pending} className="w-full">
        Turn it on
      </Button>
    </form>
  );
}

/** For a signed-in owner or staff member: a fresh set of recovery codes. */
export function ReplaceRecoveryCodesForm({ left }: { left: number }) {
  const [state, formAction, pending] = useActionState(replaceRecoveryCodesAction, EMPTY_TWO_FACTOR_STATE);
  const [code, setCode] = useState("");

  if (state.recoveryCodes) return <RecoveryCodes codes={state.recoveryCodes} />;

  return (
    <form action={formAction} className="flex max-w-[520px] flex-col gap-s-4" noValidate>
      <p className="text-small text-steel">
        <span className="font-mono text-chrome">{left}</span> recovery code{left === 1 ? "" : "s"} left. A new
        set replaces every old one.
      </p>
      {state.formError && <FormAlert title="Cannot do that">{state.formError}</FormAlert>}
      <CodeField value={code} onChange={setCode} errors={state.fieldErrors.code} />
      <Button type="submit" loading={pending} variant="secondary" className="self-start">
        New recovery codes
      </Button>
    </form>
  );
}
