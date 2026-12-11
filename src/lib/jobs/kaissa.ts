import "server-only";

import { syncCatalog } from "@/lib/kaissa/catalog-sync";
import { isKaissaEnabled } from "@/lib/kaissa/config";
import { refreshOrderStatuses, retryPendingOrders } from "@/lib/kaissa/order-sync";

import { runJob, type JobContext, type JobResult, type JobRunReport } from "./run";
import { JOBS } from "./schedule";

/**
 * The three Kaissa jobs, as the scheduler and the owner's "run now" buttons
 * both call them. Each is a clean no-op, recorded `skipped`, when Kaissa is not
 * configured: a standalone shop still has the routes scheduled, and a skipped
 * heartbeat says "nothing to do" rather than "broken".
 */

function notConfigured(): JobResult {
  return { status: "skipped", detail: "skipped: Kaissa is not configured", data: { kaissa: false } };
}

/** Spec 6.4. Holds, sweeps and 15-minute notices first; resends inside the budget. */
export async function kaissaRetryJob(context: JobContext): Promise<JobResult> {
  if (!isKaissaEnabled()) return notConfigured();
  const report = await retryPendingOrders({ deadline: context.deadline });
  return {
    detail:
      `attempted ${report.attempted}, confirmed ${report.confirmed}, refused ${report.refused}, ` +
      `failed ${report.failed}, waiting ${report.stillPending}, held ${report.held}, ` +
      `unconfirmed ${report.unconfirmed}, escalated ${report.escalated}, ` +
      `voided for expiry ${report.voidedForExpiry}, incomplete ${report.abandonedIncomplete}` +
      (report.stoppedEarly ? ", stopped early" : ""),
    data: { ...report },
  };
}

/** Spec 6.5. One attempt per read: the next run is ten minutes away. */
export async function kaissaRefreshJob(context: JobContext): Promise<JobResult> {
  if (!isKaissaEnabled()) return notConfigured();
  const report = await refreshOrderStatuses({ deadline: context.deadline, attempts: 1 });
  return {
    // Every read failing is Kaissa being down, which the run should show.
    status: report.checked > 0 && report.unreachable === report.checked ? "failed" : "ok",
    detail:
      `checked ${report.checked}, changed ${report.changed}, unreachable ${report.unreachable}` +
      (report.stoppedEarly ? ", stopped early" : ""),
    data: { ...report },
  };
}

/** Spec 8. A full pass or nothing: a partial pass delists nothing and fails. */
export async function kaissaCatalogJob(context: JobContext): Promise<JobResult> {
  if (!isKaissaEnabled()) return notConfigured();
  const result = await syncCatalog({ deadline: context.deadline });
  const data = {
    syncRunId: result.runId,
    seen: result.seen,
    upserted: result.upserted,
    deactivated: result.deactivated,
    errorCode: result.errorCode,
  };
  if (result.errorCode === "ALREADY_RUNNING") {
    return { status: "skipped", detail: "skipped: another catalogue sync is running", data };
  }
  return {
    status: result.status === "ok" ? "ok" : "failed",
    detail:
      result.status === "ok"
        ? `seen ${result.seen}, written ${result.upserted}, delisted ${result.deactivated}`
        : `failed ${result.errorCode ?? "UNKNOWN"}${result.requestId ? ` requestId ${result.requestId}` : ""}; nothing delisted`,
    data,
  };
}

const KAISSA_JOBS = {
  "kaissa-retry-orders": kaissaRetryJob,
  "kaissa-refresh-status": kaissaRefreshJob,
  "kaissa-catalog-sync": kaissaCatalogJob,
} as const;

/**
 * Runs a Kaissa job now, under the same lease and budget as the schedule — so
 * the owner's button during a scheduled run is refused (`skipped`) instead of
 * racing it, and a manual run shows up in the heartbeat like any other.
 */
export async function runKaissaJobNow(name: keyof typeof KAISSA_JOBS): Promise<JobRunReport> {
  const definition = JOBS[name];
  return runJob(name, definition.maxDurationSeconds * 1000, KAISSA_JOBS[name], { budgetMs: definition.budgetMs });
}
