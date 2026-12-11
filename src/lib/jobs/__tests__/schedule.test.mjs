/**
 * The schedule, three places that must agree (P-006, P-024).
 *
 *   node --test src/lib/jobs/__tests__/schedule.test.mjs
 *
 * Vercel reads vercel.json's "crons" and each route's `export const
 * maxDuration` statically, so both are literals and cannot import the JOBS
 * table. This test holds all three together: a job added to the table without
 * a cron line, a route whose time limit drifted from the table, or a route
 * that answers only POST (Vercel Cron sends GET — the original defect) fails
 * here, not silently in production.
 *
 * No database: the files are read as text.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import "../../../test/setup.mjs";

const { JOBS, JOB_NAMES, PRO_CADENCE, isJobName } = await import("@/lib/jobs/schedule");

const ROOT = new URL("../../../../", import.meta.url);
const routeFile = (name) => new URL(`src/app/api/cron/${name}/route.ts`, ROOT);

const vercel = JSON.parse(await readFile(new URL("vercel.json", ROOT), "utf8"));

/** Five fields, each `*`, `*\/n`, a number or a comma list of numbers. */
const CRON_FIELD = /^(\*|\*\/\d+|\d+(-\d+)?(,\d+(-\d+)?)*)$/;

test("every job has exactly one cron line, on its own path and schedule", () => {
  assert.ok(Array.isArray(vercel.crons), "vercel.json has a crons array");
  const byPath = new Map();
  for (const cron of vercel.crons) {
    assert.equal(byPath.has(cron.path), false, `${cron.path} is scheduled twice`);
    byPath.set(cron.path, cron.schedule);
  }
  for (const name of JOB_NAMES) {
    const job = JOBS[name];
    assert.equal(job.path, `/api/cron/${name}`);
    assert.equal(byPath.get(job.path), job.schedule, `${name}: vercel.json disagrees with JOBS`);
  }
  assert.equal(vercel.crons.length, JOB_NAMES.length, "vercel.json schedules a path that is not a job");
});

test("every schedule is a valid five-field cron line", () => {
  for (const name of JOB_NAMES) {
    const fields = JOBS[name].schedule.split(" ");
    assert.equal(fields.length, 5, `${name}: ${JOBS[name].schedule}`);
    for (const field of fields) assert.match(field, CRON_FIELD, `${name}: ${JOBS[name].schedule}`);
  }
});

test("today: every job fits Vercel Hobby, which refuses a cron line that runs more than once a day", () => {
  for (const name of JOB_NAMES) {
    assert.match(JOBS[name].schedule, /^\d+ \d+ \* \* \*$/, `${name} runs once a day`);
  }
});

test("the cadences the brief asks for are kept, ready for Vercel Pro", () => {
  assert.equal(PRO_CADENCE["kaissa-retry-orders"].schedule, "* * * * *");
  assert.equal(PRO_CADENCE["email-deliver"].schedule, "* * * * *");
  // Spec 6.5: every 10-15 minutes.
  assert.match(PRO_CADENCE["kaissa-refresh-status"].schedule, /^\*\/(10|11|12|13|14|15) \* \* \* \*$/);
  for (const [name, cadence] of Object.entries(PRO_CADENCE)) {
    for (const field of cadence.schedule.split(" ")) assert.match(field, CRON_FIELD, name);
    assert.ok(cadence.lateAfterMs <= 30 * 60_000, `${name} is reported late within half an hour on Pro`);
  }
});

test("each route answers GET (what Vercel Cron sends), and its maxDuration matches the table", async () => {
  for (const name of JOB_NAMES) {
    const source = await readFile(routeFile(name), "utf8");
    assert.match(source, /export const GET = /, `${name} must export GET`);
    assert.match(source, new RegExp(`cronHandler\\("${name}",`), `${name} must run under its own name`);
    const declared = /export const maxDuration = (\d+);/.exec(source);
    assert.ok(declared, `${name} must export a literal maxDuration`);
    assert.equal(Number(declared[1]), JOBS[name].maxDurationSeconds, `${name}: maxDuration drifted from JOBS`);
    assert.match(source, /export const dynamic = "force-dynamic";/);
    assert.match(source, /export const runtime = "nodejs";/);
  }
});

test("every job stops taking work well before the platform kills it", () => {
  for (const name of JOB_NAMES) {
    const job = JOBS[name];
    const limitMs = job.maxDurationSeconds * 1000;
    // Room for the unit of work in flight (one Kaissa timeout is 10 s) and the bookkeeping.
    assert.ok(job.budgetMs <= limitMs - 10_000, `${name}: budget ${job.budgetMs} vs limit ${limitMs}`);
    assert.ok(job.lateAfterMs > limitMs, `${name}: lateAfterMs must exceed one run`);
  }
  // P-024: the order jobs get 60 s, the catalogue sync 300 s.
  assert.equal(JOBS["kaissa-retry-orders"].maxDurationSeconds, 60);
  assert.equal(JOBS["kaissa-refresh-status"].maxDurationSeconds, 60);
  assert.equal(JOBS["kaissa-catalog-sync"].maxDurationSeconds, 300);
});

test("isJobName accepts the seven jobs and nothing else", () => {
  for (const name of JOB_NAMES) assert.equal(isJobName(name), true);
  for (const other of ["", "constructor", "toString", "kaissa", "sync-catalog", null, 3]) {
    assert.equal(isJobName(other), false, String(other));
  }
});

test("the old POST-only job routes and the long-running worker are gone", async () => {
  for (const gone of [
    "src/app/api/jobs/kaissa/job-auth.ts",
    "src/app/api/jobs/kaissa/retry-orders/route.ts",
    "src/app/api/jobs/kaissa/refresh-status/route.ts",
    "src/app/api/jobs/kaissa/sync-catalog/route.ts",
    "scripts/kaissa-worker.mjs",
  ]) {
    await assert.rejects(readFile(new URL(gone, ROOT)), { code: "ENOENT" }, gone);
  }
});
