import "server-only";

import { createHash, timingSafeEqual } from "node:crypto";

import { log } from "@/lib/platform/log";
import { hit } from "@/lib/platform/rate-limit";

import { runJob, type JobContext, type JobResult } from "./run";
import { JOBS, type JobName } from "./schedule";
import { cronSecret } from "./secret";

/**
 * The door every /api/cron/* route goes through.
 *
 * These routes resend orders to Kaissa, capture and void card holds, rewrite
 * the catalogue, send mail and delete data, so the gate is deliberately
 * boring and deliberately quiet (P-083):
 *
 *   no usable CRON_SECRET    503, empty body. Unset and too short (< 32
 *                            characters) are the same: off.
 *   missing or wrong bearer  401, empty body — the same for both, after the
 *                            same constant-time comparison. Every failure is
 *                            counted in the shared rate_limits table, per
 *                            caller and overall, and a burst is logged.
 *   too many failures        429 to that caller's wrong guesses until the
 *                            window ends. The right secret always works: the
 *                            scheduler's address is not fixed, and it must
 *                            never be locked out by somebody else's guessing.
 *                            The protection is the secret's length; the
 *                            counter is what makes guessing visible.
 *
 * No reply says why, names a variable, or says whether Kaissa is configured.
 * Vercel Cron sends GET; the routes accept POST as well, for a manual curl.
 */

/** Failed attempts allowed per caller, and in total, per window. */
const FAILURES_PER_CALLER = 10;
const FAILURES_OVERALL = 100;
const FAILURE_WINDOW_MS = 15 * 60_000;

function bare(status: number, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ ok: false }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extraHeaders },
  });
}

function json(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/** Constant time, and over digests so the secret's length does not leak either. */
function secretsMatch(presented: string, expected: string): boolean {
  const a = createHash("sha256").update(presented, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

/**
 * Who is calling, as a digest. On Vercel the platform sets x-forwarded-for
 * and drops any value the client sent; elsewhere this is only as good as the
 * proxy in front. Hashed: the limiter needs identity, not the address.
 */
function callerKey(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const ip = forwarded || request.headers.get("x-real-ip")?.trim() || "unknown";
  return createHash("sha256").update(ip, "utf8").digest("hex").slice(0, 32);
}

/** Null when the request may run the job; otherwise the response to send. */
export async function authorizeCron(request: Request): Promise<Response | null> {
  const secret = cronSecret();
  if (!secret) return bare(503);

  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header.trim());
  // The comparison runs even with no header, so a missing token and a wrong
  // one take the same time and get the same answer.
  const presented = match ? match[1] : "";
  if (secretsMatch(presented, secret) && presented !== "") return null;

  const caller = callerKey(request);
  try {
    const mine = await hit(`cron:auth:caller:${caller}`, FAILURES_PER_CALLER, FAILURE_WINDOW_MS);
    const all = await hit("cron:auth:all", FAILURES_OVERALL, FAILURE_WINDOW_MS);
    if (mine.count === FAILURES_PER_CALLER + 1 || all.count === FAILURES_OVERALL + 1) {
      // Once per window, when a line is crossed: somebody is guessing.
      log.warn("cron.auth_failures", { caller, callerFailures: mine.count, allFailures: all.count });
    }
    if (!mine.allowed) return bare(429, { "retry-after": String(mine.retryAfterSeconds) });
  } catch (error) {
    // A counter that cannot be written does not open the door; it only stops counting.
    log.error("cron.auth_counter_failed", error, {});
  }
  return bare(401);
}

/**
 * A complete route handler for one job: the gate, the lease, the time budget
 * and a reply that carries counts and nothing personal.
 *
 *   export const GET = cronHandler("email-deliver", emailDeliverJob);
 *
 * 200 for `ok` and `skipped` (a clean no-op is success to the scheduler), 500
 * for a failed run, so Vercel's cron log shows the failure.
 */
export function cronHandler(
  name: JobName,
  work: (context: JobContext) => Promise<JobResult>,
): (request: Request) => Promise<Response> {
  const definition = JOBS[name];
  return async (request: Request): Promise<Response> => {
    const refused = await authorizeCron(request);
    if (refused) return refused;

    try {
      const report = await runJob(name, definition.maxDurationSeconds * 1000, work, {
        budgetMs: definition.budgetMs,
      });
      // The counts first, so none of them can overwrite the four fields a
      // monitor reads (a job's report could one day carry a `status` count).
      return json(
        { ...report.data, ok: report.status !== "failed", job: name, status: report.status, durationMs: report.durationMs },
        report.status === "failed" ? 500 : 200,
      );
    } catch (error) {
      // The bookkeeping itself failed: the database is unreachable.
      log.error("job.runner_failed", error, { job: name });
      return bare(500);
    }
  };
}
