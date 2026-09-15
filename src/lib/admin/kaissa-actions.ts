"use server";

/**
 * The three Kaissa jobs, run by hand from /admin/integrations.
 *
 * These are the same functions the scheduled job endpoints call. Nothing here
 * is new behaviour — it is a button for the owner on the day something is
 * stuck, so diagnosing a stalled order does not require shell access.
 *
 * Three rules, all of them the reason this file exists separately from the
 * page:
 *
 *  1. **Owner only, re-checked here.** Every export of a "use server" module
 *     is a live endpoint that anyone can POST to. The integrations page is
 *     owner-only, but that guard protects the page, not the action.
 *
 *  2. **Nothing runs on a timer, and nothing runs as a side effect of a
 *     render.** Loading the page never syncs, never retries and never pings
 *     Kaissa for an order status. A page that quietly mutates state when you
 *     look at it is a page you cannot trust to diagnose anything.
 *
 *  3. **A Kaissa outage is a result, not a crash.** Every job is wrapped, and
 *     the failure comes back as a sentence the owner can act on. The details
 *     — code, HTTP status, requestId — are already on the order rows; they are
 *     not repeated into a toast.
 */

import { revalidatePath } from "next/cache";

import { syncCatalog } from "@/lib/kaissa/catalog-sync";
import { isKaissaEnabled } from "@/lib/kaissa/config";
import { refreshOrderStatuses, retryPendingOrders } from "@/lib/kaissa/order-sync";

import { ownerActor } from "./access";
import type { ActionState } from "./types";

function failure(error: string): ActionState {
  return { ok: false, message: null, error };
}

function success(message: string): ActionState {
  return { ok: true, message, error: null };
}

const OFF =
  "Kaissa is switched off. Set KAISSA_STOREFRONT_URL and KAISSA_STOREFRONT_KEY on the server first.";

/** One sentence for the owner. Never the key, never a stack trace. */
function describeThrow(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== "") {
    return error.message.slice(0, 200);
  }
  return "The job failed. Check the server log for the request id.";
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Read the whole catalogue from Kaissa into `kaissa_listings`. */
export async function syncCatalogueNow(): Promise<ActionState> {
  await ownerActor();
  if (!isKaissaEnabled()) return failure(OFF);

  let result: Awaited<ReturnType<typeof syncCatalog>>;
  try {
    // More attempts than a shopper-facing call: nobody is waiting on a render.
    result = await syncCatalog({ attempts: 4 });
  } catch (error) {
    console.error("[kaissa] manual catalogue sync threw", describeThrow(error));
    return failure(describeThrow(error));
  } finally {
    revalidatePath("/admin/integrations");
  }

  if (result.status === "failed") {
    return failure(
      `Catalogue sync failed: ${result.errorCode ?? "unknown error"}${
        result.requestId == null ? "" : ` · requestId ${result.requestId}`
      }`,
    );
  }

  return success(
    `Catalogue synced: ${plural(result.seen, "listing")} read, ${result.upserted} written, ${
      result.deactivated
    } no longer offered.`,
  );
}

/** Resend every order Kaissa has not confirmed. Never a new external_order_id. */
export async function retryPendingOrdersNow(): Promise<ActionState> {
  await ownerActor();
  if (!isKaissaEnabled()) return failure(OFF);

  try {
    const report = await retryPendingOrders();
    if (report.attempted === 0) return success("Nothing was waiting. No orders to resend.");

    const parts = [
      `${plural(report.attempted, "order")} resent`,
      `${report.confirmed} confirmed`,
      `${report.refused} refused`,
      `${report.failed} failed`,
      `${report.stillPending} still waiting`,
    ];
    if (report.escalated > 0) parts.push(`${report.escalated} escalated by email`);
    if (report.voidedForExpiry > 0) {
      parts.push(`${report.voidedForExpiry} voided before the authorisation lapsed`);
    }
    return success(`${parts.join(" · ")}.`);
  } catch (error) {
    console.error("[kaissa] manual order retry threw", describeThrow(error));
    return failure(describeThrow(error));
  } finally {
    revalidatePath("/admin/integrations");
    revalidatePath("/admin/orders");
  }
}

/** Read back the Kaissa status of every order still open. */
export async function refreshOrderStatusesNow(): Promise<ActionState> {
  await ownerActor();
  if (!isKaissaEnabled()) return failure(OFF);

  try {
    const report = await refreshOrderStatuses();
    if (report.checked === 0) return success("No open Kaissa orders to check.");
    return success(
      `${plural(report.checked, "order")} checked · ${
        report.changed === 0 ? "nothing changed" : `${report.changed} changed`
      }.`,
    );
  } catch (error) {
    console.error("[kaissa] manual status refresh threw", describeThrow(error));
    return failure(describeThrow(error));
  } finally {
    revalidatePath("/admin/integrations");
    revalidatePath("/admin/orders");
  }
}
