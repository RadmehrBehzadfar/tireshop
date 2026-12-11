import "server-only";

import { and, count, desc, eq, isNull, notLike, or, sql } from "drizzle-orm";

import journal from "../../../../drizzle/meta/_journal.json" with { type: "json" };

import { databaseMode, db, emailOutbox, firstRow, jobRuns, rateLimits, rows } from "@/db";
import { emailBacklog } from "@/lib/email/outbox";
import { JOBS, JOB_NAMES } from "@/lib/jobs/schedule";
import { kaissaHealth } from "@/lib/kaissa/client";
import { checkBoot } from "@/lib/platform/boot";
import { log } from "@/lib/platform/log";
import { hit } from "@/lib/platform/rate-limit";
import { appEnvironment, salesMode } from "@/lib/platform/settings";
import { digestsEqual, hashToken } from "@/lib/platform/tokens";

/**
 * What /api/health and /api/health/deep report.
 *
 * ── WHAT IS NEVER IN HERE ───────────────────────────────────────────────────
 * No row values: no email address, no name, no order reference, no error
 * message from the database (those quote values). Counts, times, names of
 * jobs and of settings, and yes/no. The deep report is behind a bearer token,
 * but a monitoring service stores every response it receives, so it is written
 * as if it were public.
 * ────────────────────────────────────────────────────────────────────────────
 */

/* ───────────────────────────────────────────────────────────── shallow ── */

/**
 * Is this instance up and can it reach its database? For an uptime monitor
 * polling every minute: one round trip, no auth, no detail.
 */
export async function shallowHealth(): Promise<{ ok: boolean }> {
  try {
    await db.execute(sql`select 1`);
    return { ok: true };
  } catch (error) {
    log.error("health.database_unreachable", error);
    return { ok: false };
  }
}

/* ──────────────────────────────────────────────────────────────── auth ── */

/** Tokens shorter than this are treated as unset: a short secret is a guessable one. */
const MIN_TOKEN_LENGTH = 32;
/** Failed attempts per caller per window before the endpoint stops answering them. */
const FAILURE_LIMIT = 20;
const FAILURE_WINDOW_MS = 15 * 60_000;

function configuredTokens(): string[] {
  return [process.env.HEALTH_TOKEN, process.env.CRON_SECRET]
    .map((value) => (value ?? "").trim())
    .filter((value) => value.length >= MIN_TOKEN_LENGTH);
}

/** The caller's address as the platform reports it. Vercel overwrites x-forwarded-for; it cannot be spoofed there. */
function callerAddress(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || request.headers.get("x-real-ip")?.trim() || "unknown";
}

export type HealthAuth = "ok" | "unconfigured" | "denied" | "throttled";

/** The failure counter's key for this caller: a hash of the address, never the address. */
function failureKey(request: Request): string {
  return `health:caller:${hashToken(callerAddress(request)).slice(0, 32)}`;
}

/**
 * Is this caller already over the failure limit? A read only: a caller that is
 * cut off writes nothing more. When the counter cannot be read (the database
 * is down) the answer is "no" — the token is still required, and a monitor
 * holding it must be able to reach the one report that says the database is
 * down.
 */
async function overFailureLimit(key: string, now: number): Promise<boolean> {
  try {
    const [row] = await db
      .select({ count: rateLimits.count, resetAt: rateLimits.resetAt })
      .from(rateLimits)
      .where(eq(rateLimits.key, key))
      .limit(1);
    return Boolean(row && row.resetAt > now && row.count >= FAILURE_LIMIT);
  } catch {
    return false;
  }
}

/**
 * Bearer HEALTH_TOKEN or CRON_SECRET, compared as SHA-256 digests in constant
 * time so the comparison leaks neither the length nor a matching prefix.
 *
 * Failures are counted per caller in rate_limits (keyed by a hash of the
 * address, not the address), across every instance. The count is consulted
 * BEFORE the token is compared: once a caller has used up its failures, its
 * guesses are not evaluated at all — the right token included — until the
 * window ends. (Checking afterwards only changed the status of a wrong guess
 * from 401 to 429, and still handed the full report to whichever guess was
 * right.) A burst of simultaneous guesses can each read the count before any
 * of them adds to it, so the cut-off is exact only to within the caller's
 * concurrency; the tokens are 32+ characters, so that slack buys nothing.
 */
export async function authorizeHealth(request: Request, now = Date.now()): Promise<HealthAuth> {
  const tokens = configuredTokens();
  if (tokens.length === 0) return "unconfigured";

  const key = failureKey(request);
  if (await overFailureLimit(key, now)) return "throttled";

  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  const presented = match ? hashToken(match[1]) : null;
  if (presented && tokens.some((token) => digestsEqual(presented, hashToken(token)))) return "ok";

  try {
    const verdict = await hit(key, FAILURE_LIMIT, FAILURE_WINDOW_MS, now);
    return verdict.allowed ? "denied" : "throttled";
  } catch {
    // The counter lives in the database; if that is down, refusing is still right.
    return "denied";
  }
}

/* ──────────────────────────────────────────────────────────────── deep ── */

export type JobHealth = {
  name: string;
  /** The most recent run's status: running | ok | failed | skipped. Null if it has never run. */
  lastStatus: string | null;
  lastStartedAt: number | null;
  /** When it last finished successfully. */
  lastOkAt: number | null;
  /**
   * Expected here and without a successful run inside its window
   * (src/lib/jobs/schedule.ts lateAfterMs). A job that runs but fails every
   * time is as late as one that never runs.
   */
  late: boolean;
};

export type DeepHealth = {
  ok: boolean;
  checkedAt: number;
  environment: string;
  database: {
    reachable: boolean;
    mode: "postgres" | "demo" | null;
    latencyMs: number | null;
  };
  migrations: {
    /** Migrations in this build's drizzle/ journal. */
    expected: number;
    applied: number | null;
    upToDate: boolean;
  };
  config: { enforced: boolean; problems: string[]; warnings: string[] };
  /**
   * Tables in the `public` schema without row-level security. Supabase serves
   * that schema over its Data API to anyone holding the project's public anon
   * key; RLS on with no policies is what makes those tables unreachable there
   * (P-049). Every app table is created with it on; a table added by hand in
   * the dashboard would not be. Null when it could not be read.
   */
  tablesWithoutRls: string[] | null;
  salesMode: string | null;
  kaissa: { checked: boolean; ok: boolean | null; errorCode: string | null };
  email: {
    waiting: number | null;
    oldestWaitingSince: number | null;
    dead: number | null;
    /** The provider refused the shop's own sender setup; mail is held until it is fixed. */
    setupRejected: boolean;
  };
  jobs: JobHealth[];
  /** One line per thing that makes `ok` false. Names only, never values. */
  failures: string[];
};

type JournalEntry = { idx: number; when: number; tag: string };
const JOURNAL = (journal as { entries: JournalEntry[] }).entries;

async function migrationState(): Promise<{ applied: number; latest: number | null } | null> {
  try {
    const row = firstRow<{ applied: number; latest: number | null }>(
      await db.execute(
        sql`select count(*)::int as "applied", max(created_at)::bigint as "latest" from drizzle.__drizzle_migrations`,
      ),
    );
    return row ? { applied: Number(row.applied), latest: row.latest == null ? null : Number(row.latest) } : null;
  } catch {
    return null;
  }
}

/** Names of ordinary tables in `public` with row-level security off. Names only, never rows. */
async function tablesWithoutRls(): Promise<string[] | null> {
  try {
    const result = await db.execute(sql`
      select c.relname as "name"
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public'
         and c.relkind in ('r', 'p')
         and not c.relrowsecurity
       order by c.relname
    `);
    return rows<{ name: string }>(result).map((row) => row.name);
  } catch {
    return null;
  }
}

async function jobHealth(now: number, kaissa: boolean): Promise<JobHealth[]> {
  /* The latest run of each job, and its latest success. DISTINCT ON keeps it
     to one row per name however long the table grows. */
  const latest = await db
    .selectDistinctOn([jobRuns.name], {
      name: jobRuns.name,
      status: jobRuns.status,
      startedAt: jobRuns.startedAt,
    })
    .from(jobRuns)
    .orderBy(jobRuns.name, desc(jobRuns.startedAt));
  const succeeded = await db
    .selectDistinctOn([jobRuns.name], { name: jobRuns.name, finishedAt: jobRuns.finishedAt })
    .from(jobRuns)
    .where(eq(jobRuns.status, "ok"))
    .orderBy(jobRuns.name, sql`${jobRuns.finishedAt} desc nulls last`);

  const lastRun = new Map(latest.map((row) => [row.name, row]));
  const lastOk = new Map(succeeded.map((row) => [row.name, row.finishedAt]));
  // Kaissa's jobs only run (rather than record themselves skipped) in Kaissa mode.
  const expected = JOB_NAMES.filter((name) => kaissa || !JOBS[name].kaissa);
  const names = [...new Set<string>([...expected, ...lastRun.keys()])].sort();

  return names.map((name) => {
    const run = lastRun.get(name);
    const okAt = lastOk.get(name) ?? null;
    const rule = (expected as string[]).includes(name) ? JOBS[name as keyof typeof JOBS] : null;
    return {
      name,
      lastStatus: run?.status ?? null,
      lastStartedAt: run?.startedAt ?? null,
      lastOkAt: okAt,
      late: rule ? okAt == null || now - okAt > rule.lateAfterMs : false,
    };
  });
}

/**
 * The full picture, for the operator and for a monitor that alerts on `ok`.
 * Each part is measured independently: a failure in one is reported as that
 * part being unknown, never as the whole check crashing.
 */
export async function deepHealth(options: { now?: number; checkKaissa?: boolean } = {}): Promise<DeepHealth> {
  const now = options.now ?? Date.now();
  const failures: string[] = [];
  const mode = salesMode();

  const config = checkBoot();
  if (config.enforced && config.problems.length > 0) failures.push("config");

  // Database
  let reachable = false;
  let latencyMs: number | null = null;
  let dbMode: DeepHealth["database"]["mode"] = null;
  try {
    const started = performance.now();
    await db.execute(sql`select 1`);
    latencyMs = Math.round(performance.now() - started);
    reachable = true;
    dbMode = databaseMode();
  } catch (error) {
    log.error("health.database_unreachable", error);
    failures.push("database");
  }

  // Migrations: every migration in this build applied, and nothing newer than it.
  const expected = JOURNAL.length;
  const latestExpected = JOURNAL.at(-1)?.when ?? null;
  const state = reachable ? await migrationState() : null;
  const upToDate = state != null && state.applied === expected && state.latest === latestExpected;
  if (reachable && !upToDate) failures.push("migrations");

  // Row-level security on every public table (Supabase's Data API).
  const unprotected = reachable ? await tablesWithoutRls() : null;
  if (unprotected && unprotected.length > 0) failures.push("security.rls");

  // Email
  const email: DeepHealth["email"] = { waiting: null, oldestWaitingSince: null, dead: null, setupRejected: false };
  if (reachable) {
    try {
      const backlog = await emailBacklog();
      /* Given-up mail only. A row CANCELLED on purpose — the customer
         unsubscribed or closed their account before it went — is also
         `dead`, with lastError "cancelled: …"; it is the system doing the
         right thing and must not hold the check red forever. */
      const [dead] = await db
        .select({ value: count() })
        .from(emailOutbox)
        .where(
          and(
            eq(emailOutbox.status, "dead"),
            or(isNull(emailOutbox.lastError), notLike(emailOutbox.lastError, "cancelled:%")),
          ),
        );
      email.waiting = backlog.waiting;
      email.oldestWaitingSince = backlog.oldestWaitingSince;
      email.setupRejected = backlog.setupRejectedAt != null;
      email.dead = Number(dead?.value ?? 0);
      if (email.setupRejected) failures.push("email.setup_rejected");
      if (email.dead > 0) failures.push("email.dead");
      // Mail older than 15 minutes means the drain is not keeping up, or not running.
      if (email.oldestWaitingSince != null && now - email.oldestWaitingSince > 15 * 60_000) failures.push("email.backlog");
    } catch (error) {
      log.error("health.email_check_failed", error);
      failures.push("email.unknown");
    }
  }

  // Jobs
  let jobs: JobHealth[] = [];
  if (reachable) {
    try {
      jobs = await jobHealth(now, mode === "kaissa");
      for (const job of jobs) if (job.late) failures.push(`job.${job.name}`);
    } catch (error) {
      log.error("health.jobs_check_failed", error);
      failures.push("jobs.unknown");
    }
  }

  // Kaissa: is the POS's storefront function answering? No key is sent to /health.
  const kaissa: DeepHealth["kaissa"] = { checked: false, ok: null, errorCode: null };
  if (mode === "kaissa" && options.checkKaissa !== false) {
    const result = await kaissaHealth();
    kaissa.checked = true;
    kaissa.ok = result.ok;
    kaissa.errorCode = result.errorCode;
    if (!result.ok) failures.push("kaissa");
  }

  return {
    ok: failures.length === 0,
    checkedAt: now,
    environment: appEnvironment(),
    database: { reachable, mode: dbMode, latencyMs },
    migrations: { expected, applied: state?.applied ?? null, upToDate },
    config: { enforced: config.enforced, problems: config.problems, warnings: config.warnings },
    tablesWithoutRls: unprotected,
    salesMode: mode,
    kaissa,
    email,
    jobs,
    failures,
  };
}
