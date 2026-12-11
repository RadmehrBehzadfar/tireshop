/**
 * The job runner and the cron door, against a real (in-memory) Postgres.
 *
 *   node --test src/lib/jobs/__tests__/runner.test.mjs
 *
 * What is being guarded:
 *   - the lease: at most one run of a job at a time, enforced by the
 *     job_runs_one_running_unique partial index, with the loser recorded as
 *     `skipped` rather than silently dropped;
 *   - a run the platform killed does not hold the lease forever (P-024);
 *   - a failure inside a job is a `failed` row with a PII-free detail, never a
 *     crash and never a customer's email address in the heartbeat;
 *   - the door (P-083): no usable CRON_SECRET is 503 with nothing said,
 *     missing / wrong / empty bearer is the same bare 401, guesses are counted
 *     in rate_limits and a guesser is cut off — but the right secret always
 *     gets in, from anywhere;
 *   - the Kaissa jobs are clean `skipped` no-ops when Kaissa is not
 *     configured (P-006: a standalone shop still has them scheduled).
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import "../../../test/setup.mjs";
import { rowsOf, setupTestDatabase, withEnv } from "../../../test/index.mjs";

setupTestDatabase();

const { eq, sql } = await import("drizzle-orm");
const { db, jobRuns, rateLimits } = await import("@/db");
const { runJob, expireStaleRuns, jobHealth } = await import("@/lib/jobs/run");
const { authorizeCron, cronHandler } = await import("@/lib/jobs/cron");
const { JOBS, JOB_NAMES } = await import("@/lib/jobs/schedule");
const { CRON_SECRET_MIN_LENGTH, cronSecret, cronSecretProblems } = await import("@/lib/jobs/secret");
const { runKaissaJobNow } = await import("@/lib/jobs/kaissa");

const SECRET = "a".repeat(32) + "0123456789abcdef0123456789abcdef";
const BASE = "http://localhost/api/cron";

function request(name, { auth, ip = "203.0.113.7", method = "GET" } = {}) {
  const headers = new Headers({ "x-forwarded-for": ip });
  if (auth !== undefined) headers.set("authorization", auth);
  return new Request(`${BASE}/${name}`, { method, headers });
}

async function body(response) {
  return JSON.parse(await response.text());
}

/** A promise and the function that settles it: to hold a run open. */
function gate() {
  let open;
  const promise = new Promise((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/* ────────────────────────────────────────────────────────────────────────────
   The runner
   ──────────────────────────────────────────────────────────────────────────*/

test("a run records ok, its duration and its summary, and frees the lease", async () => {
  const report = await runJob("retention", 60_000, async (context) => {
    assert.ok(context.runId > 0);
    assert.ok(context.deadline > context.startedAt);
    assert.ok(context.timeLeftMs() > 0);
    return { detail: "deleted 3", data: { deleted: 3 } };
  });
  assert.equal(report.status, "ok");
  assert.deepEqual(report.data, { deleted: 3 });

  const [row] = await rowsOf(jobRuns);
  assert.equal(row.name, "retention");
  assert.equal(row.status, "ok");
  assert.equal(row.detail, "deleted 3");
  assert.equal(typeof row.durationMs, "number");
  assert.ok(row.finishedAt >= row.startedAt);

  // Nothing left `running`: the next run starts.
  const again = await runJob("retention", 60_000, async () => ({ detail: "again" }));
  assert.equal(again.status, "ok");
});

test("the budget defaults to three quarters of the limit and can be set", async () => {
  await runJob("retention", 60_000, async (context) => {
    assert.equal(context.deadline - context.startedAt, 45_000);
    return { detail: "x" };
  });
  await runJob("retention", 60_000, async (context) => {
    assert.equal(context.deadline - context.startedAt, 40_000);
    return { detail: "x" };
  }, { budgetMs: 40_000 });
});

test("a second run while the first is live is recorded skipped and does nothing", async () => {
  const held = gate();
  let ran = 0;
  const first = runJob("email-deliver", 60_000, async () => {
    ran += 1;
    await held.promise;
    return { detail: "first" };
  });
  // Let the first reach its lease.
  while ((await rowsOf(jobRuns)).length === 0) await new Promise((resolve) => setImmediate(resolve));

  const second = await runJob("email-deliver", 60_000, async () => {
    ran += 1;
    return { detail: "second" };
  });
  assert.equal(second.status, "skipped");
  assert.equal(ran, 1, "the overlapping run must not do the work");

  held.open();
  assert.equal((await first).status, "ok");

  const rows = await rowsOf(jobRuns);
  assert.deepEqual(
    rows.map((row) => row.status),
    ["ok", "skipped"],
  );
  assert.match(rows[1].detail, /previous run is still in progress/);
});

test("different jobs do not block each other", async () => {
  const held = gate();
  const first = runJob("retention", 60_000, async () => {
    await held.promise;
    return { detail: "slow" };
  });
  while ((await rowsOf(jobRuns)).length === 0) await new Promise((resolve) => setImmediate(resolve));
  const other = await runJob("email-deliver", 60_000, async () => ({ detail: "fast" }));
  assert.equal(other.status, "ok");
  held.open();
  await first;
});

test("a run the platform killed is expired as failed, and the next run takes the lease (P-024)", async () => {
  const now = Date.now();
  await db.insert(jobRuns).values({
    name: "kaissa-retry-orders",
    status: "running",
    startedAt: now - 5 * 60_000,
    createdAt: now - 5 * 60_000,
    updatedAt: now - 5 * 60_000,
  });

  const report = await runJob("kaissa-retry-orders", 60_000, async () => ({ detail: "fresh" }));
  assert.equal(report.status, "ok");

  const rows = await rowsOf(jobRuns);
  assert.equal(rows[0].status, "failed");
  assert.match(rows[0].detail, /^expired/);
  assert.ok(rows[0].durationMs >= 5 * 60_000 - 1000);
  assert.equal(rows[1].status, "ok");
});

test("a running row younger than the limit is not expired: it may still be working", async () => {
  const now = Date.now();
  await db.insert(jobRuns).values({
    name: "kaissa-retry-orders",
    status: "running",
    startedAt: now - 30_000,
    createdAt: now,
    updatedAt: now,
  });
  assert.equal(await expireStaleRuns("kaissa-retry-orders", 60_000, now), 0);
  const report = await runJob("kaissa-retry-orders", 60_000, async () => ({ detail: "never" }));
  assert.equal(report.status, "skipped");
});

test("a job that throws is recorded failed with a detail that carries no personal data", async () => {
  const report = await runJob("storage-reminders", 60_000, async () => {
    // What a failed query's message looks like: the SQL and its bound values.
    throw new Error("Failed query: insert into users (email) values ($1)\nparams: amara@example.ca,Amara Osei");
  });
  assert.equal(report.status, "failed");
  const [row] = await rowsOf(jobRuns);
  assert.equal(row.status, "failed");
  assert.doesNotMatch(row.detail, /amara|Osei|params/i);
  assert.match(row.detail, /query failed/);
});

test("a job can report itself failed or skipped without throwing", async () => {
  const failed = await runJob("retention", 60_000, async () => ({ status: "failed", detail: "step x failed" }));
  assert.equal(failed.status, "failed");
  const skipped = await runJob("retention", 60_000, async () => ({ status: "skipped", detail: "nothing to do" }));
  assert.equal(skipped.status, "skipped");
});

test("a long detail is clipped to one short line", async () => {
  await runJob("retention", 60_000, async () => ({ detail: `many\n\nlines ${"x".repeat(1000)}` }));
  const [row] = await rowsOf(jobRuns);
  assert.ok(row.detail.length <= 300);
  assert.doesNotMatch(row.detail, /\n/);
});

test("jobHealth: never run is late; a recent ok is not; the last finished failure is failing", async () => {
  const now = Date.now();
  let health = await jobHealth(now);
  assert.deepEqual(
    health.map((job) => job.name),
    JOB_NAMES,
  );
  assert.ok(health.every((job) => job.late && job.lastRunAt === null && !job.failing));

  await db.insert(jobRuns).values([
    { name: "email-deliver", status: "ok", startedAt: now - 60_000, finishedAt: now - 59_000, detail: "sent 1" },
    { name: "retention", status: "ok", startedAt: now - 3 * 3_600_000, finishedAt: now - 3 * 3_600_000 },
    { name: "retention", status: "failed", startedAt: now - 60_000, finishedAt: now - 50_000, detail: "failed: x" },
    // Stopped being called two days ago.
    { name: "storage-reminders", status: "ok", startedAt: now - 2 * 86_400_000, finishedAt: now - 2 * 86_400_000 },
  ].map((row) => ({ ...row, createdAt: row.startedAt, updatedAt: row.startedAt })));

  health = await jobHealth(now);
  const byName = Object.fromEntries(health.map((job) => [job.name, job]));
  assert.equal(byName["email-deliver"].late, false);
  assert.equal(byName["email-deliver"].lastDetail, "sent 1");
  assert.equal(byName.retention.late, false);
  assert.equal(byName.retention.failing, true);
  assert.equal(byName.retention.lastOkAt, now - 3 * 3_600_000);
  assert.equal(byName["storage-reminders"].late, true);
});

test("jobHealth: late is measured from the last SUCCESSFUL run, so a job that runs but always fails goes late (P-006)", async () => {
  const now = Date.now();
  const window = JOBS["email-deliver"].lateAfterMs;
  const rows = [
    // Called every minute, failing every time for ten minutes.
    ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((m) => ({
      name: "email-deliver",
      status: "failed",
      startedAt: now - m * 60_000,
      finishedAt: now - m * 60_000 + 1_000,
      detail: "failed",
    })),
    // The last success, a minute past the job's window (5 minutes on Pro, a day on Hobby).
    { name: "email-deliver", status: "ok", startedAt: now - window - 60_000, finishedAt: now - window - 59_000 },
    // A healthy no-op (Kaissa not configured) is a success for this purpose.
    { name: "kaissa-retry-orders", status: "skipped", startedAt: now - 60_000, finishedAt: now - 60_000 },
  ];
  await db.insert(jobRuns).values(rows.map((row) => ({ ...row, createdAt: row.startedAt, updatedAt: row.startedAt })));

  const byName = Object.fromEntries((await jobHealth(now)).map((job) => [job.name, job]));
  assert.equal(byName["email-deliver"].lastRunAt, now - 60_000, "it IS being called");
  assert.equal(byName["email-deliver"].failing, true);
  assert.equal(byName["email-deliver"].late, true, "no success for longer than its window");
  assert.equal(byName["kaissa-retry-orders"].late, false);
});

/* ────────────────────────────────────────────────────────────────────────────
   The secret
   ──────────────────────────────────────────────────────────────────────────*/

test("a CRON_SECRET shorter than 32 characters is treated as unset, and said so without the value", async () => {
  assert.equal(CRON_SECRET_MIN_LENGTH, 32);
  await withEnv({ CRON_SECRET: undefined }, () => {
    assert.equal(cronSecret(), null);
    assert.match(cronSecretProblems()[0], /not set/);
  });
  const short = "x".repeat(31);
  await withEnv({ CRON_SECRET: short }, () => {
    assert.equal(cronSecret(), null);
    assert.match(cronSecretProblems()[0], /shorter than 32/);
    assert.equal(cronSecretProblems()[0].includes(short), false);
  });
  await withEnv({ CRON_SECRET: `  ${SECRET}  ` }, () => {
    assert.equal(cronSecret(), SECRET);
    assert.deepEqual(cronSecretProblems(), []);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   The door (P-083)
   ──────────────────────────────────────────────────────────────────────────*/

test("the gate matrix: off, too short, missing, empty, wrong, wrong scheme, correct", async () => {
  // Off: unset and too short answer the same bare 503, and nothing is counted.
  for (const secret of [undefined, "", "short-secret"]) {
    await withEnv({ CRON_SECRET: secret }, async () => {
      const refused = await authorizeCron(request("retention", { auth: `Bearer ${secret ?? ""}` }));
      assert.equal(refused.status, 503);
      assert.deepEqual(await body(refused), { ok: false });
    });
  }
  assert.equal((await rowsOf(rateLimits)).length, 0);

  await withEnv({ CRON_SECRET: SECRET }, async () => {
    const cases = [
      ["missing", undefined],
      ["empty bearer", "Bearer "],
      ["bare word", "Bearer"],
      ["wrong", `Bearer ${"b".repeat(64)}`],
      ["prefix of the secret", `Bearer ${SECRET.slice(0, 40)}`],
      ["secret plus more", `Bearer ${SECRET}x`],
      ["wrong scheme", `Basic ${SECRET}`],
      ["two tokens", `Bearer ${SECRET} ${SECRET}`],
    ];
    for (const [label, auth] of cases) {
      const refused = await authorizeCron(request("retention", { auth, ip: `198.51.100.${cases.findIndex((c) => c[0] === label)}` }));
      assert.equal(refused?.status, 401, label);
      // Nothing that says why, names a variable or mentions Kaissa.
      assert.deepEqual(await body(refused), { ok: false }, label);
    }
    assert.equal(await authorizeCron(request("retention", { auth: `Bearer ${SECRET}` })), null);
    assert.equal(await authorizeCron(request("retention", { auth: `bearer   ${SECRET}` })), null, "scheme is case-insensitive");
  });
});

test("wrong guesses are counted in rate_limits, per caller and overall, without storing the address", async () => {
  await withEnv({ CRON_SECRET: SECRET }, async () => {
    for (let n = 0; n < 3; n += 1) await authorizeCron(request("retention", { auth: "Bearer nope", ip: "192.0.2.44" }));
  });
  const rows = await rowsOf(rateLimits);
  const all = rows.find((row) => row.key === "cron:auth:all");
  const mine = rows.find((row) => row.key.startsWith("cron:auth:caller:"));
  assert.equal(all?.count, 3);
  assert.equal(mine?.count, 3);
  assert.equal(
    rows.some((row) => row.key.includes("192.0.2.44")),
    false,
    "the caller is a digest, not the IP",
  );
});

test("a guesser is cut off with 429, but the right secret still gets in from the same address", async () => {
  await withEnv({ CRON_SECRET: SECRET }, async () => {
    const ip = "192.0.2.99";
    const statuses = [];
    for (let n = 0; n < 12; n += 1) {
      statuses.push((await authorizeCron(request("retention", { auth: "Bearer guess", ip }))).status);
    }
    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(401));
    assert.deepEqual(statuses.slice(10), [429, 429]);
    // Another caller is not affected by this one's guessing.
    assert.equal((await authorizeCron(request("retention", { auth: "Bearer guess", ip: "192.0.2.100" }))).status, 401);
    // The scheduler is never locked out by somebody else's guessing.
    assert.equal(await authorizeCron(request("retention", { auth: `Bearer ${SECRET}`, ip })), null);
  });
});

test("a route refuses before it touches the job: no job_runs row for a refused call", async () => {
  let ran = false;
  const handler = cronHandler("retention", async () => {
    ran = true;
    return { detail: "x" };
  });
  await withEnv({ CRON_SECRET: SECRET }, async () => {
    assert.equal((await handler(request("retention", { auth: "Bearer wrong" }))).status, 401);
  });
  await withEnv({ CRON_SECRET: undefined }, async () => {
    assert.equal((await handler(request("retention", { auth: `Bearer ${SECRET}` }))).status, 503);
  });
  assert.equal(ran, false);
  assert.equal((await rowsOf(jobRuns)).length, 0);
});

test("an authorised GET runs the job under its lease and replies with counts only", async () => {
  const handler = cronHandler("retention", async () => ({ detail: "deleted 2", data: { deleted: 2, status: 99 } }));
  await withEnv({ CRON_SECRET: SECRET }, async () => {
    const response = await handler(request("retention", { auth: `Bearer ${SECRET}` }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const reply = await body(response);
    assert.equal(reply.ok, true);
    assert.equal(reply.job, "retention");
    assert.equal(reply.status, "ok", "a job's counts never overwrite the run's own status");
    assert.equal(reply.deleted, 2);
  });
  const [row] = await rowsOf(jobRuns);
  assert.equal(row.status, "ok");
});

test("a failed run answers 500, so the scheduler's log shows it", async () => {
  const handler = cronHandler("retention", async () => {
    throw new Error("boom");
  });
  await withEnv({ CRON_SECRET: SECRET }, async () => {
    const response = await handler(request("retention", { auth: `Bearer ${SECRET}` }));
    assert.equal(response.status, 500);
    assert.equal((await body(response)).ok, false);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   The real routes
   ──────────────────────────────────────────────────────────────────────────*/

test("every Kaissa route is a clean skipped no-op when Kaissa is not configured (P-006)", async () => {
  await withEnv(
    { CRON_SECRET: SECRET, KAISSA_STOREFRONT_URL: undefined, KAISSA_STOREFRONT_KEY: undefined },
    async () => {
      for (const name of ["kaissa-retry-orders", "kaissa-refresh-status", "kaissa-catalog-sync"]) {
        const route = await import(`@/app/api/cron/${name}/route`);
        const response = await route.GET(request(name, { auth: `Bearer ${SECRET}` }));
        assert.equal(response.status, 200, name);
        const reply = await body(response);
        assert.equal(reply.status, "skipped", name);
        assert.equal(reply.kaissa, false, name);
      }
    },
  );
  const rows = await rowsOf(jobRuns);
  assert.deepEqual(
    rows.map((row) => [row.name, row.status]),
    [
      ["kaissa-retry-orders", "skipped"],
      ["kaissa-refresh-status", "skipped"],
      ["kaissa-catalog-sync", "skipped"],
    ],
  );
  assert.ok(rows.every((row) => row.detail === "skipped: Kaissa is not configured"));
});

test("every route module exports GET and POST as the same handler", async () => {
  for (const name of JOB_NAMES) {
    const route = await import(`@/app/api/cron/${name}/route`);
    assert.equal(typeof route.GET, "function", name);
    assert.equal(route.POST, route.GET, name);
    assert.equal(route.maxDuration, JOBS[name].maxDurationSeconds, name);
  }
});

test("the owner's 'run now' during a scheduled run of the same job is refused, not raced", async () => {
  const now = Date.now();
  await db.insert(jobRuns).values({
    name: "kaissa-catalog-sync",
    status: "running",
    startedAt: now,
    createdAt: now,
    updatedAt: now,
  });
  const report = await withEnv(
    { KAISSA_STOREFRONT_URL: "http://127.0.0.1:1/functions/v1/storefront-api", KAISSA_STOREFRONT_KEY: "k" },
    () => runKaissaJobNow("kaissa-catalog-sync"),
  );
  assert.equal(report.status, "skipped");
  const running = await db.select().from(jobRuns).where(eq(jobRuns.status, "running"));
  assert.equal(running.length, 1, "the scheduled run keeps its lease");
  // And nothing reached the catalogue tables.
  const syncRuns = await db.execute(sql`select count(*)::int as n from kaissa_sync_runs`);
  assert.equal((syncRuns.rows ?? syncRuns)[0].n, 0);
});
