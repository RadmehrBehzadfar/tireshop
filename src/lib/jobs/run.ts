import "server-only";

import { and, desc, eq, lt, sql } from "drizzle-orm";

import { affected, db, jobRuns, type JobRunStatus } from "@/db";
import { log, safeError, type LogFields } from "@/lib/platform/log";

import { JOB_NAMES, JOBS, type JobName } from "./schedule";

/**
 * The job runner: one row in job_runs per run, and at most one run of a job
 * at a time.
 *
 * ── THE LEASE ───────────────────────────────────────────────────────────────
 * job_runs has a partial unique index, `(name) WHERE status = 'running'`. A run
 * starts by inserting its `running` row; a second invocation of the same job
 * (a cron that fired while the last one was still going, or the owner's "run
 * now" button during a scheduled run) hits the index, records a `skipped` row
 * and returns without doing anything. A table constraint rather than
 * pg_advisory_lock, because Supabase's transaction pooler gives each statement
 * whichever backend is free: a session lock taken by one statement is not held
 * for the next.
 *
 * A run killed by the platform never writes its ending, so its `running` row
 * would hold the lease forever. Before starting, the runner expires any
 * `running` row of the same job older than the job's time limit — the platform
 * has certainly killed that function by then — and marks it failed.
 * ────────────────────────────────────────────────────────────────────────────
 *
 * The row is the heartbeat: /api/health and the admin read the latest run of
 * each job (jobHealth below) to say "email last drained 40 s ago" — or "3 days
 * ago", which is the point. `detail` is a short PII-free summary built from
 * counts; errors are reduced by safeError first.
 */

/** Past the time limit, and this much more, a `running` row is certainly dead. */
const EXPIRY_GRACE_MS = 10_000;
const DETAIL_MAX = 300;

export type JobData = Record<string, string | number | boolean | null>;

export type JobContext = {
  name: string;
  runId: number;
  startedAt: number;
  /** Wall-clock ms after which the job must not start new work. */
  deadline: number;
  timeLeftMs(): number;
};

export type JobResult = {
  /** Defaults to "ok". "skipped" for a clean no-op (Kaissa not configured); "failed" for a run that did not do its job. */
  status?: Exclude<JobRunStatus, "running">;
  /** Short and PII-free: counts, codes, ids. Stored and logged. */
  detail: string;
  /** Counts for the route's JSON reply and the log line. No personal data. */
  data?: JobData;
};

export type JobRunReport = {
  name: string;
  /** Null only if the database refused even the bookkeeping. */
  runId: number | null;
  status: Exclude<JobRunStatus, "running">;
  durationMs: number;
  detail: string;
  data: JobData;
};

function clip(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= DETAIL_MAX ? line : `${line.slice(0, DETAIL_MAX - 1)}…`;
}

/** Marks this job's dead `running` rows failed, so the lease is free again. Returns how many. */
export async function expireStaleRuns(name: string, maxDurationMs: number, now = Date.now()): Promise<number> {
  const expired = await db
    .update(jobRuns)
    .set({
      status: "failed",
      finishedAt: now,
      durationMs: sql`least(${now} - ${jobRuns.startedAt}, 2147483647)::int`,
      detail: "expired: the run never finished (killed at its time limit, or the server stopped)",
      updatedAt: now,
    })
    .where(
      and(
        eq(jobRuns.name, name),
        eq(jobRuns.status, "running"),
        lt(jobRuns.startedAt, now - maxDurationMs - EXPIRY_GRACE_MS),
      ),
    )
    .returning({ id: jobRuns.id });
  if (affected(expired) > 0) log.warn("job.expired", { job: name, runs: affected(expired) });
  return affected(expired);
}

/**
 * Runs `fn` as one run of job `name`, under the lease.
 *
 *   maxDurationMs  the function's time limit. Dead runs older than this are
 *                  expired before this one starts.
 *   budgetMs       when `fn` should stop taking new work (ctx.deadline).
 *                  Defaults to three quarters of maxDurationMs.
 *
 * Never throws for a failure inside `fn`: that is recorded as a `failed` run
 * and returned. It throws only if the bookkeeping itself cannot be written
 * (the database is down), which the route answers with a bare 500.
 */
export async function runJob(
  name: string,
  maxDurationMs: number,
  fn: (context: JobContext) => Promise<JobResult>,
  options: { budgetMs?: number } = {},
): Promise<JobRunReport> {
  await expireStaleRuns(name, maxDurationMs);

  const startedAt = Date.now();
  const [lease] = await db
    .insert(jobRuns)
    .values({ name, status: "running", startedAt, createdAt: startedAt, updatedAt: startedAt })
    .onConflictDoNothing({ target: jobRuns.name, where: sql`status = 'running'` })
    .returning({ id: jobRuns.id });

  if (!lease) {
    const detail = "skipped: the previous run is still in progress";
    const [skipped] = await db
      .insert(jobRuns)
      .values({
        name,
        status: "skipped",
        startedAt,
        finishedAt: startedAt,
        durationMs: 0,
        detail,
        createdAt: startedAt,
        updatedAt: startedAt,
      })
      .returning({ id: jobRuns.id });
    log.info("job.skipped", { job: name, reason: "overlap" });
    return { name, runId: skipped?.id ?? null, status: "skipped", durationMs: 0, detail, data: {} };
  }

  const budgetMs = Math.max(1_000, options.budgetMs ?? Math.floor(maxDurationMs * 0.75));
  const deadline = startedAt + budgetMs;
  const context: JobContext = {
    name,
    runId: lease.id,
    startedAt,
    deadline,
    timeLeftMs: () => Math.max(0, deadline - Date.now()),
  };

  let status: Exclude<JobRunStatus, "running">;
  let detail: string;
  let data: JobData = {};
  try {
    const result = await fn(context);
    status = result.status ?? "ok";
    detail = clip(result.detail);
    data = result.data ?? {};
  } catch (error) {
    const safe = safeError(error);
    status = "failed";
    detail = clip(`error: ${safe.name}${safe.code ? ` ${safe.code}` : ""}: ${safe.message}`);
    log.error("job.failed", error, { job: name, runId: lease.id });
  }

  const finishedAt = Date.now();
  const durationMs = finishedAt - startedAt;
  await db
    .update(jobRuns)
    .set({ status, finishedAt, durationMs, detail, updatedAt: finishedAt })
    .where(and(eq(jobRuns.id, lease.id), eq(jobRuns.status, "running")));

  const fields: LogFields = { job: name, runId: lease.id, status, durationMs };
  for (const [key, value] of Object.entries(data)) fields[key] = value;
  if (status === "failed") log.error("job.finished", undefined, fields);
  else log.info("job.finished", fields);

  return { name, runId: lease.id, status, durationMs, detail, data };
}

/* ────────────────────────────────────────────────────────────────────────────
   Heartbeats
   ──────────────────────────────────────────────────────────────────────────*/

export type JobHealth = {
  name: JobName;
  description: string;
  /** Start of the most recent run of any outcome, or null if it has never run. */
  lastRunAt: number | null;
  lastStatus: JobRunStatus | null;
  /** Start of the most recent run that finished `ok`. */
  lastOkAt: number | null;
  /**
   * No run has SUCCEEDED within the job's lateAfterMs (P-006: alert on the
   * last successful run, not the last attempt). A `skipped` run counts as a
   * success: it is a healthy no-op (Kaissa not configured) or a call that
   * found the job already running. So this fires both when the scheduler
   * stops calling the job and when every call it makes fails.
   */
  late: boolean;
  /** The most recent finished run failed. */
  failing: boolean;
  /** The most recent run's summary. PII-free. */
  lastDetail: string | null;
};

/**
 * One line per scheduled job, for /api/health/deep and the admin. `late` is
 * the alarm an uptime monitor should page on: a job whose scheduler stopped
 * calling it (Vercel Pro lapsed, CRON_SECRET rotated in one place only) fails
 * silently otherwise. Reads only names, times, statuses and summaries.
 */
export async function jobHealth(now = Date.now()): Promise<JobHealth[]> {
  const out: JobHealth[] = [];
  for (const name of JOB_NAMES) {
    const definition = JOBS[name];
    const [latest] = await db
      .select({ startedAt: jobRuns.startedAt, status: jobRuns.status, detail: jobRuns.detail })
      .from(jobRuns)
      .where(eq(jobRuns.name, name))
      .orderBy(desc(jobRuns.startedAt), desc(jobRuns.id))
      .limit(1);
    const [latestOk] = await db
      .select({ startedAt: jobRuns.startedAt })
      .from(jobRuns)
      .where(and(eq(jobRuns.name, name), eq(jobRuns.status, "ok")))
      .orderBy(desc(jobRuns.startedAt), desc(jobRuns.id))
      .limit(1);
    const [latestHealthy] = await db
      .select({ startedAt: jobRuns.startedAt })
      .from(jobRuns)
      .where(and(eq(jobRuns.name, name), sql`${jobRuns.status} in ('ok', 'skipped')`))
      .orderBy(desc(jobRuns.startedAt), desc(jobRuns.id))
      .limit(1);
    const [latestFinished] = await db
      .select({ status: jobRuns.status })
      .from(jobRuns)
      .where(and(eq(jobRuns.name, name), sql`${jobRuns.status} in ('ok', 'failed')`))
      .orderBy(desc(jobRuns.startedAt), desc(jobRuns.id))
      .limit(1);

    out.push({
      name,
      description: definition.description,
      lastRunAt: latest?.startedAt ?? null,
      lastStatus: (latest?.status as JobRunStatus | undefined) ?? null,
      lastOkAt: latestOk?.startedAt ?? null,
      late: latestHealthy == null || now - latestHealthy.startedAt > definition.lateAfterMs,
      failing: latestFinished?.status === "failed",
      lastDetail: latest?.detail ?? null,
    });
  }
  return out;
}
