/**
 * Every scheduled job, in one table: its route, its cron line, its time limit
 * and how long it may go without running before someone should be told.
 *
 * vercel.json's "crons" and each route's `export const maxDuration` must agree
 * with this table; both are literals (Vercel and Next read them statically),
 * so src/lib/jobs/__tests__/schedule.test.mjs checks them against it.
 *
 * ── TODAY'S CADENCE: VERCEL HOBBY ───────────────────────────────────────────
 * The hosted demo runs on Vercel's free Hobby plan, which refuses (fails the
 * deployment) any cron line that runs more than once a day. So every job here
 * is daily for now. Nothing is lost in a demo: Kaissa is off, and email goes
 * out from `after()` straight after the response, the cron being only a backup.
 *
 * The real shop runs on Vercel Pro and MUST restore PRO_CADENCE below (in this
 * table and vercel.json; docs/DEPLOYMENT.md Stage D): Kaissa retries every
 * minute because the customer was told "received, being confirmed".
 * ────────────────────────────────────────────────────────────────────────────
 *
 * Times are UTC, because Vercel Cron is. Toronto is UTC−4 in summer and UTC−5
 * in winter, so "07:00 UTC" is 03:00 or 02:00 at the shop — both overnight.
 *
 * Pure data, no imports: the health check, the admin and the tests read it
 * without opening a database.
 */

export type JobName =
  | "kaissa-retry-orders"
  | "kaissa-refresh-status"
  | "kaissa-catalog-sync"
  | "email-deliver"
  | "retention"
  | "storage-reminders"
  | "reservation-expiry";

export type JobDefinition = {
  /** The route Vercel Cron calls, GET, with `Authorization: Bearer ${CRON_SECRET}`. */
  path: `/api/cron/${JobName}`;
  /** Five-field cron, UTC. */
  schedule: string;
  /** The route's `maxDuration`, in seconds: where the platform kills the function. */
  maxDurationSeconds: number;
  /**
   * When the job stops taking new work, in ms from its start. Well inside
   * maxDuration, so the unit of work in flight (at most one Kaissa request
   * timeout, or one email send) finishes and the run is recorded.
   */
  budgetMs: number;
  /**
   * No run at all for this long means the scheduler has stopped calling it.
   * Health reports it as late; an uptime monitor should page on that.
   */
  lateAfterMs: number;
  /** Needs Kaissa configured; otherwise every run is recorded as skipped. */
  kaissa: boolean;
  /** One line for the admin and the health report. */
  description: string;
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const JOBS: Record<JobName, JobDefinition> = {
  /* Spec 6.4: resend what Kaissa has not confirmed, give up on holds about to
     lapse, and send the 15-minute "still not confirmed" notices. Every minute,
     because the customer was told "received, being confirmed". */
  "kaissa-retry-orders": {
    path: "/api/cron/kaissa-retry-orders",
    schedule: "0 8 * * *",
    maxDurationSeconds: 60,
    budgetMs: 40_000,
    lateAfterMs: 26 * HOUR,
    kaissa: true,
    description: "Resend web orders Kaissa has not confirmed; void holds about to lapse; 15-minute delay notices.",
  },
  /* Spec 6.5: "a scheduled job every 10–15 minutes for orders still received
     or accepted". Every 10: the spec's floor, and 30 reads at most a run. */
  "kaissa-refresh-status": {
    path: "/api/cron/kaissa-refresh-status",
    schedule: "15 8 * * *",
    maxDurationSeconds: 60,
    budgetMs: 40_000,
    lateAfterMs: 26 * HOUR,
    kaissa: true,
    description: "Read back the Kaissa status of web orders still received or accepted.",
  },
  /* Spec 8: a FULL resync at least nightly. */
  "kaissa-catalog-sync": {
    path: "/api/cron/kaissa-catalog-sync",
    schedule: "0 7 * * *",
    maxDurationSeconds: 300,
    budgetMs: 240_000,
    lateAfterMs: 26 * HOUR,
    kaissa: true,
    description: "Mirror Kaissa's whole catalogue; delist what it no longer offers.",
  },
  /* The outbox drain. deliverDue stops itself after 45 s (DELIVERY_POLICY). */
  "email-deliver": {
    path: "/api/cron/email-deliver",
    schedule: "45 8 * * *",
    maxDurationSeconds: 60,
    budgetMs: 45_000,
    lateAfterMs: 26 * HOUR,
    kaissa: false,
    description: "Deliver queued email, with backoff; give up and alert after six attempts.",
  },
  /* PIPEDA 4.5: keep personal information only as long as it is needed. */
  retention: {
    path: "/api/cron/retention",
    schedule: "30 7 * * *",
    maxDurationSeconds: 60,
    budgetMs: 45_000,
    lateAfterMs: 26 * HOUR,
    kaissa: false,
    description: "Delete or redact what the retention policy says is no longer needed.",
  },
  /* 14:00 UTC is 10:00 or 09:00 in Toronto: a reminder lands in the morning. */
  "storage-reminders": {
    path: "/api/cron/storage-reminders",
    schedule: "0 14 * * *",
    maxDurationSeconds: 60,
    budgetMs: 40_000,
    lateAfterMs: 26 * HOUR,
    kaissa: false,
    description: "Email storage customers whose swap window opens within 14 days.",
  },
  /* J: pay in store costs nothing until the customer turns up, so a no-show
     holds a bay and a set of tires until something lets them go. 11:00 UTC is
     07:00 or 06:00 in Toronto: before the shop opens. */
  "reservation-expiry": {
    path: "/api/cron/reservation-expiry",
    schedule: "0 11 * * *",
    maxDurationSeconds: 60,
    budgetMs: 40_000,
    lateAfterMs: 26 * HOUR,
    kaissa: false,
    description: "Release unpaid reservations whose appointment passed a day ago unseen, or a week-old pickup.",
  },
};

export const JOB_NAMES = Object.keys(JOBS) as JobName[];

/**
 * The cadence the brief asks for, which needs Vercel Pro. Restore these
 * schedules and late-after limits (here and in vercel.json) when the real shop
 * goes live; the jobs not listed are daily on both plans.
 */
export const PRO_CADENCE: Partial<Record<JobName, { schedule: string; lateAfterMs: number }>> = {
  "kaissa-retry-orders": { schedule: "* * * * *", lateAfterMs: 5 * MINUTE },
  "kaissa-refresh-status": { schedule: "*/10 * * * *", lateAfterMs: 30 * MINUTE },
  "email-deliver": { schedule: "* * * * *", lateAfterMs: 5 * MINUTE },
};

export function isJobName(value: unknown): value is JobName {
  return typeof value === "string" && Object.hasOwn(JOBS, value);
}
