"use client";

import { useActionState } from "react";

import { Button } from "@/components/ui";
import { IDLE_ACTION_STATE, type ActionState } from "@/lib/admin/types";
import { cn } from "@/lib/cn";

/**
 * The three Kaissa jobs, as buttons.
 *
 * Each is its own form with its own `useActionState`, so a slow catalogue sync
 * does not grey out the retry button and each job reports its own result in
 * its own place.
 *
 * Each result line is a live region that is mounted from the first render and
 * stays mounted, empty, until there is something to say. A region inserted at
 * the moment its text arrives is a region a screen reader may never announce.
 *
 * The actions are passed in rather than imported so this file stays free of
 * anything server-side; each one re-checks that the caller is the owner before
 * it does a thing.
 */

export type KaissaJobAction = () => Promise<ActionState>;

export function KaissaPanel({
  enabled,
  syncCatalogue,
  retryOrders,
  refreshStatuses,
  className,
}: {
  /** False in demo mode. The buttons render disabled rather than vanishing. */
  enabled: boolean;
  syncCatalogue: KaissaJobAction;
  retryOrders: KaissaJobAction;
  refreshStatuses: KaissaJobAction;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col gap-s-4", className)}>
      <div className="flex flex-wrap items-start gap-s-3">
        <Job
          action={syncCatalogue}
          label="Sync catalogue now"
          variant="primary"
          enabled={enabled}
        />
        <Job action={retryOrders} label="Retry pending orders" enabled={enabled} />
        <Job action={refreshStatuses} label="Refresh order statuses" enabled={enabled} />
      </div>
      <p className="max-w-[72ch] text-small text-steel">
        {enabled
          ? "Nothing on this page runs on a timer, and loading it changes nothing. These are the same three jobs the scheduler calls; running one by hand is what you do on the day something is stuck."
          : "Kaissa is switched off, so there is nothing to run. Set KAISSA_STOREFRONT_URL and KAISSA_STOREFRONT_KEY on the server and these become the same three jobs the scheduler calls."}
      </p>
    </div>
  );
}

function Job({
  action,
  label,
  enabled,
  variant = "secondary",
}: {
  action: KaissaJobAction;
  label: string;
  enabled: boolean;
  variant?: "primary" | "secondary";
}) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);
  const message = state.error ?? state.message;

  return (
    <form action={formAction} className="flex min-w-[220px] max-w-[320px] flex-col gap-s-2">
      <Button type="submit" variant={variant} disabled={!enabled || pending} loading={pending}>
        {label}
      </Button>
      <p
        role="status"
        aria-live="polite"
        className={cn("text-small", state.ok ? "text-confirm" : "text-torch")}
      >
        {message ?? ""}
      </p>
    </form>
  );
}
