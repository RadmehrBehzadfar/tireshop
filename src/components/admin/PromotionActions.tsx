"use client";

import { useActionState } from "react";

import { Button } from "@/components/ui";
import { IDLE_ACTION_STATE, type ActionState } from "@/lib/admin/types";

import { FormNotice } from "./Field";

type Action = (state: ActionState, formData: FormData) => Promise<ActionState>;

/**
 * Pause, resume, archive and delete.
 *
 * All secondary — the primary button on this page belongs to Save. Delete is
 * refused server-side once a promotion has been redeemed, and says so rather
 * than disappearing, because "why can't I delete this" is a better question to
 * answer out loud than to hide.
 */
export function PromotionActions({
  setStatus,
  remove,
  promotionId,
  status,
  redemptions,
}: {
  setStatus: Action;
  remove: Action;
  promotionId: number;
  status: string;
  redemptions: number;
}) {
  const [statusState, statusAction, statusPending] = useActionState(
    setStatus,
    IDLE_ACTION_STATE,
  );
  const [deleteState, deleteAction, deletePending] = useActionState(remove, IDLE_ACTION_STATE);

  return (
    <div className="flex flex-col gap-s-3">
      <div className="flex flex-wrap items-center gap-s-3">
        <form action={statusAction} className="flex flex-wrap items-center gap-s-2">
          <input type="hidden" name="promotionId" value={promotionId} />
          {status !== "active" && (
            <Button type="submit" name="status" value="active" variant="secondary" size="sm" disabled={statusPending}>
              Turn on
            </Button>
          )}
          {status === "active" && (
            <Button type="submit" name="status" value="paused" variant="secondary" size="sm" disabled={statusPending}>
              Pause
            </Button>
          )}
          {status !== "archived" && (
            <Button type="submit" name="status" value="archived" variant="ghost" size="sm" disabled={statusPending}>
              Archive
            </Button>
          )}
        </form>

        <form action={deleteAction}>
          <input type="hidden" name="promotionId" value={promotionId} />
          <Button
            type="submit"
            variant="ghost"
            size="sm"
            disabled={deletePending || redemptions > 0}
          >
            Delete
          </Button>
        </form>
      </div>

      {redemptions > 0 && (
        <p className="text-small text-steel">
          Redeemed {redemptions} {redemptions === 1 ? "time" : "times"}, so it cannot be deleted —
          the discount report points at it. Archive it instead.
        </p>
      )}

      <FormNotice ok={statusState.ok} message={statusState.error ?? statusState.message} />
      <FormNotice ok={deleteState.ok} message={deleteState.error} />
    </div>
  );
}
