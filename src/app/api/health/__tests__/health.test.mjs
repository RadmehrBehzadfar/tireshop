/**
 * /api/health and /api/health/deep (P-025), against a real migrated Postgres.
 */

import "../../../../test/setup.mjs";

import assert from "node:assert/strict";
import { test } from "node:test";

import { setupTestDatabase, testDb, withEnv } from "../../../../test/index.mjs";

const { emailOutbox, jobRuns } = await import("@/db");
const shallow = await import("../route.ts");
const deep = await import("../deep/route.ts");
const { deepHealth } = await import("../checks.ts");
const { JOBS, JOB_NAMES } = await import("@/lib/jobs/schedule");

setupTestDatabase();

const TOKEN = "h".repeat(40);
const NOW = 1_800_000_000_000;

function deepRequest(authorization, ip = "203.0.113.9") {
  return new Request("https://shop.example/api/health/deep", {
    headers: { ...(authorization ? { authorization } : {}), "x-forwarded-for": ip },
  });
}

async function recordRuns(now, names = JOB_NAMES.filter((name) => !JOBS[name].kaissa)) {
  const db = testDb();
  for (const name of names) {
    await db.insert(jobRuns).values({ name, status: "ok", startedAt: now - 2_000, finishedAt: now - 1_000, durationMs: 1_000 });
  }
}

test("shallow: 200 {ok:true} when the database answers, and nothing else", async () => {
  const response = await shallow.GET();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("deep: does not exist until a token of at least 32 characters is configured", async () => {
  await withEnv({ HEALTH_TOKEN: undefined, CRON_SECRET: undefined }, async () => {
    assert.equal((await deep.GET(deepRequest(`Bearer ${TOKEN}`))).status, 404);
  });
  await withEnv({ HEALTH_TOKEN: "short" }, async () => {
    assert.equal((await deep.GET(deepRequest("Bearer short"))).status, 404);
  });
});

test("deep: a wrong or missing token is 401 with no body; repeated failures become 429", async () => {
  await withEnv({ HEALTH_TOKEN: TOKEN }, async () => {
    for (const auth of [null, "Bearer nope", `Basic ${TOKEN}`, `Bearer ${TOKEN}x`]) {
      const response = await deep.GET(deepRequest(auth));
      assert.equal(response.status, 401, String(auth));
      assert.equal(await response.text(), "");
    }
    let last;
    for (let i = 0; i < 20; i += 1) last = await deep.GET(deepRequest("Bearer nope"));
    assert.equal(last.status, 429);
    // Another caller is unaffected.
    assert.equal((await deep.GET(deepRequest("Bearer nope", "198.51.100.1"))).status, 401);
  });
});

test("deep: a caller over the failure limit is refused before its token is looked at, and writes nothing more", async () => {
  const { rateLimits } = await import("@/db");
  const ip = "192.0.2.77";
  const counter = async () => (await testDb().select({ count: rateLimits.count }).from(rateLimits)).map((row) => row.count);
  await withEnv({ HEALTH_TOKEN: TOKEN }, async () => {
    const statuses = [];
    for (let i = 0; i < 25; i += 1) statuses.push((await deep.GET(deepRequest("Bearer nope", ip))).status);
    assert.deepEqual(statuses, [...Array(20).fill(401), ...Array(5).fill(429)]);
    const before = await counter();

    // The right token from a cut-off caller gets no report: guessing has stopped, not just changed its status code.
    const right = await deep.GET(deepRequest(`Bearer ${TOKEN}`, ip));
    assert.equal(right.status, 429);
    assert.equal(await right.text(), "");
    assert.equal(right.headers.get("retry-after"), "900");

    for (let i = 0; i < 5; i += 1) await deep.GET(deepRequest("Bearer nope", ip));
    assert.deepEqual(await counter(), before, "a throttled caller adds no rate_limits writes");

    // The monitor, calling from elsewhere, still gets through.
    assert.notEqual((await deep.GET(deepRequest(`Bearer ${TOKEN}`, "198.51.100.200"))).status, 429);
  });
});

test("deep: HEALTH_TOKEN and CRON_SECRET both work", async () => {
  await recordRuns(Date.now());
  await withEnv({ HEALTH_TOKEN: TOKEN, CRON_SECRET: "c".repeat(32) }, async () => {
    for (const secret of [TOKEN, "c".repeat(32)]) {
      const response = await deep.GET(deepRequest(`Bearer ${secret}`));
      assert.ok([200, 503].includes(response.status));
      const body = await response.json();
      assert.equal(body.database.reachable, true);
    }
  });
});

test("deep: a healthy shop is ok, with migrations matched against this build's journal", async () => {
  await recordRuns(NOW);
  const health = await deepHealth({ now: NOW });
  assert.deepEqual(health.failures, []);
  assert.equal(health.ok, true);
  assert.equal(health.database.reachable, true);
  assert.equal(health.database.mode, "demo", "the test database is PGlite");
  assert.equal(health.migrations.upToDate, true);
  assert.ok(health.migrations.expected >= 1);
  assert.equal(health.migrations.applied, health.migrations.expected);
  assert.equal(health.email.waiting, 0);
  assert.equal(health.email.dead, 0);
  assert.equal(health.kaissa.checked, false, "not in Kaissa mode");
  assert.ok(health.jobs.every((job) => !job.late));
  assert.deepEqual(health.tablesWithoutRls, [], "every migrated table has row-level security on (P-049)");
});

test("deep: a public table without row-level security fails the check, by name", async () => {
  await recordRuns(NOW);
  const db = testDb();
  const { sql } = await import("drizzle-orm");
  await db.execute(sql`create table public.added_by_hand (id int)`);
  try {
    const health = await deepHealth({ now: NOW });
    assert.deepEqual(health.tablesWithoutRls, ["added_by_hand"]);
    assert.ok(health.failures.includes("security.rls"));
    assert.equal(health.ok, false);
  } finally {
    await db.execute(sql`drop table public.added_by_hand`);
  }
});

test("deep: a job that never ran, or last succeeded too long ago, is late", async () => {
  // Last seen five minutes past its own window, whatever the plan's cadence makes that.
  await recordRuns(NOW - JOBS["email-deliver"].lateAfterMs - 5 * 60_000, ["email-deliver"]);
  const health = await deepHealth({ now: NOW });
  const email = health.jobs.find((job) => job.name === "email-deliver");
  assert.equal(email.late, true, "last seen past its window");
  const retention = health.jobs.find((job) => job.name === "retention");
  assert.equal(retention.lastStatus, null);
  assert.equal(retention.late, true, "never ran");
  assert.ok(health.failures.includes("job.email-deliver"));
  assert.equal(health.ok, false);
  // Kaissa jobs are not expected outside Kaissa mode.
  assert.equal(health.jobs.some((job) => job.name.startsWith("kaissa-")), false);
});

test("deep: a failed latest run is shown, and only a success resets the clock", async () => {
  await recordRuns(NOW);
  const db = testDb();
  await db.insert(jobRuns).values({ name: "email-deliver", status: "failed", startedAt: NOW - 500, finishedAt: NOW - 100 });
  const health = await deepHealth({ now: NOW });
  const email = health.jobs.find((job) => job.name === "email-deliver");
  assert.equal(email.lastStatus, "failed");
  assert.equal(email.lastOkAt, NOW - 1_000);
  assert.equal(email.late, false, "still inside its window");
});

test("deep: dead mail, held mail and a stale queue each fail the check, with counts only", async () => {
  await recordRuns(NOW);
  const db = testDb();
  const base = { kind: "order_exception", toAddress: "amara.osei@example.ca", subject: "Order FT-7K2M9Q", bodyText: "Amara Osei" };
  await db.insert(emailOutbox).values([
    { ...base, status: "dead", createdAt: NOW - 60_000, updatedAt: NOW - 60_000 },
    { ...base, status: "queued", createdAt: NOW - 30 * 60_000, updatedAt: NOW - 30 * 60_000 },
  ]);
  const health = await deepHealth({ now: NOW });
  assert.equal(health.email.dead, 1);
  assert.equal(health.email.waiting, 1);
  assert.ok(health.failures.includes("email.dead"));
  assert.ok(health.failures.includes("email.backlog"));
  const text = JSON.stringify(health);
  for (const personal of ["amara", "Amara", "FT-7K2M9Q"]) assert.equal(text.includes(personal), false, personal);
});

test("deep: a database behind this build's migrations is reported", async () => {
  await recordRuns(NOW);
  const db = testDb();
  const { sql } = await import("drizzle-orm");
  const saved = await db.execute(sql`select id, hash, created_at from drizzle.__drizzle_migrations`);
  await db.execute(sql`delete from drizzle.__drizzle_migrations`);
  try {
    const health = await deepHealth({ now: NOW });
    assert.equal(health.migrations.upToDate, false);
    assert.equal(health.migrations.applied, 0);
    assert.ok(health.failures.includes("migrations"));
  } finally {
    const rows = saved.rows ?? saved;
    for (const row of rows) {
      await db.execute(sql`insert into drizzle.__drizzle_migrations (id, hash, created_at) values (${row.id}, ${row.hash}, ${row.created_at})`);
    }
  }
});

test("deep: production configuration problems fail the check and are listed by setting name", async () => {
  await recordRuns(NOW);
  await withEnv({ APP_ENV: "production" }, async () => {
    const health = await deepHealth({ now: NOW });
    assert.equal(health.config.enforced, true);
    assert.ok(health.config.problems.some((p) => /CRON_SECRET/.test(p)));
    assert.ok(health.failures.includes("config"));
  });
});

test("deep: in Kaissa mode the POS is probed (without the key), and a failing POS fails the check", async () => {
  const { setKaissaFetchForTests } = await import("@/lib/kaissa/client");
  await recordRuns(NOW, JOB_NAMES);
  const kaissaEnv = {
    SALES_MODE: "kaissa",
    KAISSA_STOREFRONT_URL: "https://kaissa.example/functions/v1/storefront-api",
    KAISSA_STOREFRONT_KEY: "sk_live_must_not_travel",
  };
  const seen = [];
  try {
    await withEnv(kaissaEnv, async () => {
      setKaissaFetchForTests(async (url, init) => {
        seen.push({ url: String(url), auth: new Headers(init.headers).get("authorization") });
        return Response.json({ success: true, ok: true, api_version: "1.0" });
      });
      const up = await deepHealth({ now: NOW });
      assert.equal(up.kaissa.checked, true);
      assert.equal(up.kaissa.ok, true);
      assert.ok(up.jobs.some((job) => job.name === "kaissa-retry-orders" && !job.late), "Kaissa jobs are expected now");
      assert.deepEqual(up.failures, []);

      setKaissaFetchForTests(async () => new Response("down", { status: 503 }));
      const down = await deepHealth({ now: NOW });
      assert.equal(down.kaissa.ok, false);
      assert.ok(down.failures.includes("kaissa"));
    });
  } finally {
    setKaissaFetchForTests(null);
  }
  assert.equal(seen[0].url, "https://kaissa.example/functions/v1/storefront-api/health");
  assert.equal(seen[0].auth, null, "the key is not sent to /health");
});
