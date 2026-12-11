import type { ActionState } from "@/lib/admin/types";
import { cn } from "@/lib/cn";

/**
 * The result line under a back-office form: Confirm green for done, Torch for
 * a refusal, nothing at all while idle.
 *
 * Unlike FormNotice, the element is always mounted (empty and visually hidden
 * until there is something to say). A live region inserted at the moment its
 * text arrives is one a screen reader may never announce; one that is already
 * there and changes is announced every time.
 */
export function AdminNotice({ state, className }: { state: ActionState; className?: string }) {
  const message = state.error ?? state.message ?? "";
  return (
    <p
      role="status"
      aria-live="polite"
      className={cn(
        "text-small",
        state.ok ? "text-confirm" : "text-torch",
        message === "" && "sr-only",
        className,
      )}
    >
      {message}
    </p>
  );
}
