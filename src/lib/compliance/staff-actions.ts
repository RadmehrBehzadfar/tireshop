"use server";

import { and, eq, isNull } from "drizzle-orm";
import { revalidatePath } from "next/cache";

import { db, users } from "@/db";
import { adminActor } from "@/lib/admin/access";
import { log } from "@/lib/platform/log";

import { CONTACT_KINDS, STAFF_OPT_OUT_WORDING, withdrawConsent, type ContactKind } from "./consent";
import type { StaffOptOutState } from "./staff-opt-out-state";

/**
 * A customer rings the shop, or says at the counter, "stop sending me those".
 * CASL expects that to work as well as the link does, so staff can record it.
 *
 * Withdrawals only. Staff cannot record a GRANT on a customer's behalf: the
 * shop would then have to prove a phone call happened, with the wording read
 * out, and a customer who wants the reminders back can tick the box in their
 * own account, which records the grant with the wording they saw. The event carries the staff
 * member's id (`recordedBy`), which is the audit trail for this action.
 *
 * Every export of a "use server" file is a public endpoint, so this one
 * authorises itself (adminActor) before it reads anything.
 */

function kindsFrom(value: FormDataEntryValue | null): ContactKind[] | null {
  if (value === "all") return [...CONTACT_KINDS];
  if (value === "service_reminders" || value === "marketing_email") return [value];
  return null;
}

/**
 * Form fields: `userId` (the customer), `kind` = service_reminders |
 * marketing_email | all. For useActionState.
 */
export async function recordStaffOptOutAction(
  _previous: StaffOptOutState,
  formData: FormData,
): Promise<StaffOptOutState> {
  const actor = await adminActor();

  const userId = Number(formData.get("userId"));
  const kinds = kindsFrom(formData.get("kind"));
  if (!Number.isInteger(userId) || userId <= 0 || !kinds) {
    return { status: "error", message: "Choose what the customer asked to stop." };
  }

  try {
    const [customer] = await db
      .select({ email: users.email })
      .from(users)
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .limit(1);
    if (!customer) return { status: "error", message: "That customer account no longer exists." };

    const stopped = await withdrawConsent({
      email: customer.email,
      kinds,
      source: "staff",
      wording: STAFF_OPT_OUT_WORDING,
      recordedBy: actor.user.id,
    });
    revalidatePath(`/admin/customers/${userId}`);
    return {
      status: "done",
      message:
        stopped.length === 0
          ? "Already off. Nothing to change."
          : "Recorded. The customer will not get these emails from now on.",
    };
  } catch (error) {
    log.error("compliance.staff_opt_out_failed", error, { userId, actorId: actor.user.id });
    return { status: "error", message: "Could not record that. Nothing was changed; try again." };
  }
}
