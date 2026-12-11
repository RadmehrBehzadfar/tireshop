"use server";

/**
 * The three Kaissa jobs, run by hand from /admin/integrations.
 *
 * These are the same jobs the scheduler runs (src/lib/jobs/kaissa.ts), under
 * the same lease and the same time budget. Nothing here is new behaviour — it
 * is a button for the owner on the day something is stuck, so diagnosing a
 * stalled order does not require shell access.
 *
 * Four rules, all of them the reason this file exists separately from the
 * page:
 *
 *  1. **Owner only, re-checked here.** Every export of a "use server" module
 *     is a live endpoint that anyone can POST to. The integrations page is
 *     owner-only, but that guard protects the page, not the action.
 *
 *  2. **Nothing runs as a side effect of a render.** Loading the page never
 *     syncs, never retries and never pings Kaissa for an order status. A page
 *     that quietly mutates state when you look at it is a page you cannot
 *     trust to diagnose anything.
 *
 *  3. **Never alongside the schedule.** A press during a scheduled run of the
 *     same job is refused, not raced: two catalogue passes at once used to
 *     take each other's products off sale (P-070). The run is recorded in
 *     job_runs like any other, so the heartbeat shows it.
 *
 *  4. **A Kaissa outage is a result, not a crash.** Every job is wrapped, and
 *     the failure comes back as a sentence the owner can act on. The details
 *     — code, HTTP status, requestId — are already on the order and sync rows;
 *     they are not repeated into a toast.
 */

import { revalidatePath } from "next/cache";

import { db } from "@/db";
import { runKaissaJobNow } from "@/lib/jobs/kaissa";
import type { JobRunReport } from "@/lib/jobs/run";
import { isKaissaEnabled } from "@/lib/kaissa/config";
import { log } from "@/lib/platform/log";

import { ownerActor, type AdminActor } from "./access";
import { recordAudit } from "./audit";
import type { ActionState } from "./types";

function failure(error: string): ActionState {
  return { ok: false, message: null, error };
}

function success(message: string): ActionState {
  return { ok: true, message, error: null };
}

const OFF =
  "Kaissa is switched off. Set KAISSA_STOREFRONT_URL and KAISSA_STOREFRONT_KEY on the server first.";

const BUSY = "That job is already running (probably the scheduled run). Try again in a minute.";

const THREW = "The job failed. Check the server log for the request id.";

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function num(report: JobRunReport, key: string): number {
  const value = report.data[key];
  return typeof value === "number" ? value : 0;
}

/**
 * Runs one job for the owner. Null means it ran; otherwise the ActionState to
 * return. A throw here is the bookkeeping failing (the database), never a
 * Kaissa result — those come back inside the report.
 */
async function runForOwner(
  name: Parameters<typeof runKaissaJobNow>[0],
): Promise<{ report: JobRunReport } | { refused: ActionState }> {
  const actor = await ownerActor();
  if (!isKaissaEnabled()) return { refused: failure(OFF) };
  try {
    const report = await runKaissaJobNow(name);
    await auditRun(actor, name, report.status);
    if (report.status === "skipped") return { refused: failure(BUSY) };
    return { report };
  } catch (error) {
    log.error("kaissa.manual_job_failed", error, { job: name });
    await auditRun(actor, name, "error");
    return { refused: failure(THREW) };
  }
}

/**
 * Who pressed the button, which job, and how it ended (P-090): a sync or a
 * resend can take products off sale or move orders, so it leaves a line like
 * every other privileged change. Written after the run — the job has its own
 * transactions — through the global handle; a failure to write it is logged,
 * because the run it describes has already happened and cannot be undone.
 */
async function auditRun(actor: AdminActor, name: string, status: string): Promise<void> {
  try {
    await recordAudit(
      db,
      actor,
      {
        action: "job",
        entity: "job",
        entityId: null,
        summary: `Ran ${name} by hand: ${status}`,
        after: { job: name, status },
      },
      Date.now(),
    );
  } catch (error) {
    log.error("kaissa.manual_job_audit_failed", error, { job: name });
  }
}

/** Read the whole catalogue from Kaissa into `kaissa_listings`. */
export async function syncCatalogueNow(): Promise<ActionState> {
  try {
    const outcome = await runForOwner("kaissa-catalog-sync");
    if ("refused" in outcome) return outcome.refused;
    const { report } = outcome;
    if (report.status === "failed") {
      const code = report.data.errorCode;
      return failure(
        `Catalogue sync failed: ${typeof code === "string" ? code : "unknown error"}. Nothing was taken off sale.`,
      );
    }
    return success(
      `Catalogue synced: ${plural(num(report, "seen"), "listing")} read, ${num(report, "upserted")} written, ${num(
        report,
        "deactivated",
      )} no longer offered.`,
    );
  } finally {
    revalidatePath("/admin/integrations");
  }
}

/** Resend every order Kaissa has not confirmed. Never a new external_order_id. */
export async function retryPendingOrdersNow(): Promise<ActionState> {
  try {
    const outcome = await runForOwner("kaissa-retry-orders");
    if ("refused" in outcome) return outcome.refused;
    const { report } = outcome;
    if (report.status === "failed") return failure(THREW);

    const attempted = num(report, "attempted");
    const parts: string[] = [];
    if (attempted === 0) {
      parts.push("Nothing was due to resend");
    } else {
      parts.push(
        `${plural(attempted, "order")} resent`,
        `${num(report, "confirmed")} confirmed`,
        `${num(report, "refused")} refused`,
        `${num(report, "failed")} failed`,
        `${num(report, "stillPending")} still waiting`,
      );
    }
    if (num(report, "held") > 0) parts.push(`${num(report, "held")} held back (pay in store, or no payment yet)`);
    if (num(report, "unconfirmed") > 0) parts.push(`${num(report, "unconfirmed")} need checking in Kaissa`);
    if (num(report, "escalated") > 0) parts.push(`${num(report, "escalated")} escalated by email`);
    if (num(report, "voidedForExpiry") > 0) {
      parts.push(`${num(report, "voidedForExpiry")} voided before the authorisation lapsed`);
    }
    if (num(report, "abandonedIncomplete") > 0) {
      parts.push(`${num(report, "abandonedIncomplete")} unfinished checkouts cancelled`);
    }
    if (report.data.stoppedEarly === true) parts.push("stopped early; the rest go on the next run");
    return success(`${parts.join(" · ")}.`);
  } finally {
    revalidatePath("/admin/integrations");
    revalidatePath("/admin/orders");
  }
}

/** Read back the Kaissa status of every order still open. */
export async function refreshOrderStatusesNow(): Promise<ActionState> {
  try {
    const outcome = await runForOwner("kaissa-refresh-status");
    if ("refused" in outcome) return outcome.refused;
    const { report } = outcome;
    const checked = num(report, "checked");
    if (report.status === "failed") {
      return failure(`Kaissa did not answer for ${plural(checked, "order")}. Nothing was changed.`);
    }
    if (checked === 0) return success("No open Kaissa orders to check.");
    const changed = num(report, "changed");
    return success(
      `${plural(checked, "order")} checked · ${changed === 0 ? "nothing changed" : `${changed} changed`}.`,
    );
  } finally {
    revalidatePath("/admin/integrations");
    revalidatePath("/admin/orders");
  }
}
