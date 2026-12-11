"use client";

import { useActionState } from "react";

import { EMPTY_AUTH_STATE } from "@/components/auth/form-state";
import { FormAlert } from "@/components/auth/FormAlert";
import { Button } from "@/components/ui";
import { resendVerificationAction } from "@/lib/auth/account-actions";

/** "Not confirmed yet — send the link again." Shown on the details page until the address is proved. */
export function ResendVerificationForm() {
  const [state, formAction, pending] = useActionState(resendVerificationAction, EMPTY_AUTH_STATE);

  return (
    <form action={formAction} className="flex flex-col items-start gap-s-3">
      {state.formError && <FormAlert title="Not sent">{state.formError}</FormAlert>}
      {state.notice && (
        <FormAlert tone="notice" title="Sent">
          {state.notice}
        </FormAlert>
      )}
      <Button type="submit" loading={pending} variant="ghost" size="sm">
        Send the link again
      </Button>
    </form>
  );
}
