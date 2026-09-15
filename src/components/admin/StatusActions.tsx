"use client";

import { useActionState } from "react";

import { Button } from "@/components/ui";
import { IDLE_ACTION_STATE, type ActionState } from "@/lib/admin/types";
import { cn } from "@/lib/cn";

import { FormNotice } from "./Field";

export type StatusAction = (
  state: ActionState,
  formData: FormData,
) => Promise<ActionState>;

/**
 * The transition buttons for an order, an appointment or a storage contract.
 *
 * One form, several submit buttons, each carrying `name="status"` and its own
 * value — the browser sends the one that was clicked, so no client state is
 * needed and the whole thing degrades to a plain POST. The options handed in
 * come from the transition maps in `lib/admin/status`, and the server action
 * re-checks them against the same maps before it writes anything.
 *
 * `disabledReason` is for a record this console does not own at all — a Kaissa
 * order, whose status only Kaissa can change. The buttons are not rendered and
 * the reason is shown in their place. The server action refuses the same
 * record independently; this is the explanation, not the lock.
 */
export function StatusActions({
  action,
  idName,
  id,
  options,
  primary,
  size = "sm",
  emptyMessage,
  disabledReason,
  className,
}: {
  action: StatusAction;
  idName: string;
  id: number;
  options: { value: string; label: string }[];
  /** At most one of the options may render as the page's primary button. */
  primary?: string;
  size?: "sm" | "md";
  emptyMessage?: string;
  /** Set when another system owns this record's status. Replaces the buttons. */
  disabledReason?: string;
  className?: string;
}) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);

  if (disabledReason != null) {
    return <p className={cn("text-small text-steel", className)}>{disabledReason}</p>;
  }

  if (options.length === 0) {
    return emptyMessage == null ? null : (
      <p className={cn("text-small text-steel", className)}>{emptyMessage}</p>
    );
  }

  return (
    <form action={formAction} className={cn("flex flex-col gap-s-3", className)}>
      <input type="hidden" name={idName} value={id} />
      <div className="flex flex-wrap items-center gap-s-2">
        {options.map((option) => (
          <Button
            key={option.value}
            type="submit"
            name="status"
            value={option.value}
            size={size}
            variant={primary === option.value ? "primary" : "secondary"}
            disabled={pending}
          >
            {option.label}
          </Button>
        ))}
      </div>
      <FormNotice ok={state.ok} message={state.error ?? state.message} />
    </form>
  );
}

/** A single-button form, for actions with no choice attached. */
export function SingleAction({
  action,
  idName,
  id,
  label,
  doneLabel,
  variant = "secondary",
  className,
}: {
  action: StatusAction;
  idName: string;
  id: number;
  label: string;
  doneLabel?: string;
  variant?: "primary" | "secondary" | "ghost";
  className?: string;
}) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);

  return (
    <form action={formAction} className={cn("flex flex-col gap-s-2", className)}>
      <input type="hidden" name={idName} value={id} />
      <Button type="submit" size="sm" variant={variant} disabled={pending || state.ok}>
        {state.ok && doneLabel != null ? doneLabel : label}
      </Button>
      <FormNotice ok={state.ok} message={state.error} />
    </form>
  );
}
