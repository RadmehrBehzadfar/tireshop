"use client";

import Link from "next/link";
import { useActionState } from "react";

import { CheckField } from "@/components/auth/Field";
import { FormAlert } from "@/components/auth/FormAlert";
import { Button } from "@/components/ui";
import type { ContactKind } from "@/lib/compliance/consent";

import { unsubscribeAction } from "../actions";
import { UNSUBSCRIBE_IDLE } from "../state";

const LINK = "text-chrome underline decoration-edge underline-offset-4 hover:decoration-torch";

/**
 * One button, one optional box. The box widens the request to every optional
 * email (reminders and any offers): a person should be able to stop all of
 * them in one step, not only the kind in front of them.
 */
export function UnsubscribeForm({ token, kind }: { token: string; kind: ContactKind }) {
  const [state, formAction, pending] = useActionState(unsubscribeAction, UNSUBSCRIBE_IDLE);

  if (state.status === "done") {
    const changed = state.stopped.length > 0;
    return (
      <div className="flex flex-col gap-s-5">
        <FormAlert tone="notice" title={changed ? "Done" : "Already off"}>
          {changed
            ? "You will not get these emails from us again. There is nothing else to do."
            : "These emails were already turned off for this address. Nothing has changed."}
        </FormAlert>
        <p className="text-small text-steel">
          Changed your mind? Sign in and turn them back on from{" "}
          <Link href="/account/profile" className={LINK}>
            your profile
          </Link>
          .
        </p>
      </div>
    );
  }

  return (
    <form action={formAction} className="flex flex-col gap-s-5">
      {state.status === "invalid" ? (
        <FormAlert title="Link not recognised">
          This link could not be read. Call the shop and we will turn the emails off for you.
        </FormAlert>
      ) : null}
      {state.status === "error" ? (
        <FormAlert title="Not saved">Something went wrong on our side and nothing was changed. Try again.</FormAlert>
      ) : null}

      <input type="hidden" name="token" value={token} />
      <CheckField
        name="everything"
        label={
          kind === "service_reminders"
            ? "Also stop any offers or news from the shop."
            : "Also stop the swap-season reminders."
        }
      />

      <Button type="submit" loading={pending} className="w-full">
        Unsubscribe
      </Button>
    </form>
  );
}
