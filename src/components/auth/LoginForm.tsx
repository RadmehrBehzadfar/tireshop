"use client";

import Link from "next/link";
import { useActionState, useRef, useState } from "react";

import { Button } from "@/components/ui";
import { loginAction } from "@/lib/auth/actions";
import { EMPTY_AUTH_STATE } from "./form-state";
import { DemoCredentials } from "./DemoCredentials";
import { Field } from "./Field";
import { FormAlert } from "./FormAlert";

/**
 * `showDemo` comes from the server page (isDemo()): a client component cannot
 * read the environment, and the demo panel must never render on a real shop.
 */
export function LoginForm({ next, showDemo = false }: { next?: string; showDemo?: boolean }) {
  const [state, formAction, pending] = useActionState(loginAction, EMPTY_AUTH_STATE);
  const formRef = useRef<HTMLFormElement>(null);

  // Controlled rather than uncontrolled: React resets an uncontrolled form
  // once its action resolves, which would wipe the email on a failed attempt,
  // and the demo-credentials panel needs to write into these fields.
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  const registerHref = next
    ? `/register?next=${encodeURIComponent(next)}`
    : "/register";

  return (
    <div className="flex flex-col gap-s-6">
      <form ref={formRef} action={formAction} className="flex flex-col gap-s-5" noValidate>
        {next && <input type="hidden" name="next" value={next} />}

        {state.formError && <FormAlert>{state.formError}</FormAlert>}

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
        />

        <Field
          label="Password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          errors={state.fieldErrors.password}
        />

        <Button type="submit" loading={pending} className="w-full">
          Sign in
        </Button>

        {/* Not carrying the typed address in the URL: a query string lands in
            browser history and access logs, and an address is personal data. */}
        <Link
          href="/forgot"
          className="self-start font-mono text-mono-label uppercase text-steel hover:text-chrome"
        >
          Forgotten your password?
        </Link>
      </form>

      <p className="text-small text-steel">
        No account yet?{" "}
        <Link
          href={registerHref}
          className="text-chrome underline decoration-edge underline-offset-4 hover:decoration-torch"
        >
          Create one
        </Link>
        . It takes a minute and it is how you keep your storage bay and your
        fitment on file.
      </p>

      {showDemo && (
        <DemoCredentials
          onUse={(demoEmail, demoPassword) => {
            setEmail(demoEmail);
            setPassword(demoPassword);
            // Move focus to the submit control so the next thing the presenter
            // does is press Enter, not hunt for the button.
            formRef.current?.querySelector<HTMLButtonElement>("button[type=submit]")?.focus();
          }}
        />
      )}
    </div>
  );
}
