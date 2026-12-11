import type { ContactKind } from "@/lib/compliance/consent";

/**
 * What the unsubscribe form and its server action exchange. Its own file
 * because a "use server" module may export only async functions.
 */
export type UnsubscribeFormState =
  | { status: "idle" }
  | { status: "done"; stopped: ContactKind[]; alreadyStopped: ContactKind[] }
  | { status: "invalid" }
  | { status: "error" };

export const UNSUBSCRIBE_IDLE: UnsubscribeFormState = { status: "idle" };
