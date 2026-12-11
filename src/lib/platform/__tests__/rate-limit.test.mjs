/**
 * The shared rate limiter, against a real (in-memory) Postgres.
 *
 * The property that matters is atomicity: the count lives in one row and every
 * attempt is a single upsert, so concurrent attempts cannot each read the same
 * count. PGlite runs statements one at a time, so "concurrent" here means many
 * attempts issued together with Promise.all; the statement itself is what
 * makes it safe on a multi-connection Supabase as well.
 */

import "../../../test/setup.mjs";

import assert from "node:assert/strict";
import { test } from "node:test";

import { setupTestDatabase } from "../../../test/index.mjs";

const { clear, hit, purgeExpired, retryWording } = await import("../rate-limit.ts");

/* A migrated in-memory Postgres for this file, emptied before every test. */
setupTestDatabase();

test("allows up to the limit, then refuses with a retry time", async () => {
  const now = 1_000_000;
  for (let n = 1; n <= 3; n += 1) {
    const verdict = await hit("login:ip:1", 3, 60_000, now);
    assert.equal(verdict.allowed, true, `attempt ${n}`);
    assert.equal(verdict.count, n);
  }
  const fourth = await hit("login:ip:1", 3, 60_000, now);
  assert.equal(fourth.allowed, false);
  assert.equal(fourth.retryAfterSeconds, 60);
});

test("keys are independent", async () => {
  const now = 2_000_000;
  for (let n = 0; n < 5; n += 1) await hit("a", 2, 60_000, now);
  assert.equal((await hit("b", 2, 60_000, now)).allowed, true);
});

test("the window reopens after it expires, and the count restarts at 1", async () => {
  const start = 3_000_000;
  for (let n = 0; n < 4; n += 1) await hit("k", 2, 60_000, start);
  assert.equal((await hit("k", 2, 60_000, start)).allowed, false);
  const later = await hit("k", 2, 60_000, start + 60_001);
  assert.equal(later.allowed, true);
  assert.equal(later.count, 1);
  assert.equal(later.resetAt, start + 60_001 + 60_000);
});

test("hammering does not buy a fresh allowance", async () => {
  const now = 4_000_000;
  for (let n = 0; n < 50; n += 1) await hit("k", 5, 60_000, now);
  const verdict = await hit("k", 5, 60_000, now);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.count, 51);
});

test("fifty simultaneous attempts are all counted: none lost to a race", async () => {
  const now = 5_000_000;
  const verdicts = await Promise.all(Array.from({ length: 50 }, () => hit("race", 10, 60_000, now)));
  const counts = verdicts.map((v) => v.count).sort((a, b) => a - b);
  assert.deepEqual(counts, Array.from({ length: 50 }, (_, i) => i + 1), "every attempt got a distinct count");
  assert.equal(verdicts.filter((v) => v.allowed).length, 10, "exactly the limit were allowed");
});

test("clear forgives a caller", async () => {
  const now = 6_000_000;
  for (let n = 0; n < 3; n += 1) await hit("k", 2, 60_000, now);
  await clear("k");
  assert.equal((await hit("k", 2, 60_000, now)).allowed, true);
});

test("purgeExpired removes only ended windows", async () => {
  await hit("old", 5, 1_000, 7_000_000);
  await hit("live", 5, 1_000_000, 7_000_000);
  assert.equal(await purgeExpired(7_500_000), 1);
  assert.equal((await hit("live", 5, 1_000_000, 7_000_000)).count, 2, "the live window kept its count");
});

test("retry wording", () => {
  assert.equal(retryWording(30), "in a minute");
  assert.match(retryWording(600), /^in 10 minutes$/);
  assert.match(retryWording(7200), /^in 2 hours$/);
});
