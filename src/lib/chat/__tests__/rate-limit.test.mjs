/**
 * The assistant's throttle, against a real (in-memory) Postgres.
 *
 *   node --test src/lib/chat/__tests__/rate-limit.test.mjs
 *
 * Ported from the in-memory limiter's tests in wording.test.mjs. The
 * behaviour asserted is the same — two windows, counted either way — and the
 * new property is that the count lives in rate_limits, so it holds across
 * every copy of the app rather than per process.
 */

import "../../../test/setup.mjs";

import assert from "node:assert/strict";
import { test } from "node:test";

import { rowsOf, setupTestDatabase } from "../../../test/index.mjs";

const { CHAT_RATE_LIMITS, checkChatClearRate, checkChatRate } = await import("../rate-limit.ts");
const { rateLimits } = await import("@/db");

setupTestDatabase();

test("the burst window lets a normal conversation through", async () => {
  const now = 1_000_000;
  for (let turn = 0; turn < CHAT_RATE_LIMITS.BURST_MAX; turn += 1) {
    assert.equal((await checkChatRate("ip:1.2.3.4", now)).allowed, true, `turn ${turn} should be allowed`);
  }
});

test("the burst window stops the turn after the limit", async () => {
  const now = 1_000_000;
  for (let turn = 0; turn < CHAT_RATE_LIMITS.BURST_MAX; turn += 1) await checkChatRate("ip:1.2.3.4", now);
  const verdict = await checkChatRate("ip:1.2.3.4", now);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.retryAfterSeconds, CHAT_RATE_LIMITS.BURST_WINDOW_MS / 1000);
});

test("callers are counted separately", async () => {
  const now = 1_000_000;
  for (let turn = 0; turn < CHAT_RATE_LIMITS.BURST_MAX + 2; turn += 1) await checkChatRate("ip:1.1.1.1", now);
  assert.equal((await checkChatRate("ip:2.2.2.2", now)).allowed, true);
  assert.equal((await checkChatRate("u:7", now)).allowed, true);
});

test("the window reopens once it has passed", async () => {
  const start = 1_000_000;
  for (let turn = 0; turn < CHAT_RATE_LIMITS.BURST_MAX + 3; turn += 1) await checkChatRate("ip:9.9.9.9", start);
  assert.equal((await checkChatRate("ip:9.9.9.9", start)).allowed, false);
  const later = start + CHAT_RATE_LIMITS.BURST_WINDOW_MS + 1;
  assert.equal((await checkChatRate("ip:9.9.9.9", later)).allowed, true);
});

test("hammering it does not buy a free retry", async () => {
  const start = 2_000_000;
  for (let turn = 0; turn < 50; turn += 1) await checkChatRate("ip:8.8.8.8", start);
  // Still inside the burst window, so still refused however many times it is tried.
  assert.equal((await checkChatRate("ip:8.8.8.8", start)).allowed, false);
});

test("the hourly window catches a caller who paces themselves under the burst limit", async () => {
  const start = 3_000_000;

  /* A third of the burst allowance, so that limiter never fires — but three
     times the hourly rate, so the hourly ceiling has to be what stops it.
     This is the shape of a patient script, and it is the case the burst
     window alone would miss entirely. */
  const spacing = Math.floor(CHAT_RATE_LIMITS.BURST_WINDOW_MS / 3);
  const perHour = CHAT_RATE_LIMITS.HOURLY_WINDOW_MS / spacing;
  assert.ok(perHour > CHAT_RATE_LIMITS.HOURLY_MAX, "test pacing must exceed the hourly ceiling");

  let refusedAt = null;
  for (let turn = 0; turn < CHAT_RATE_LIMITS.HOURLY_MAX + 5; turn += 1) {
    const at = start + turn * spacing;
    assert.ok(at - start < CHAT_RATE_LIMITS.HOURLY_WINDOW_MS, "stayed inside one hour");
    const verdict = await checkChatRate("ip:7.7.7.7", at);
    if (!verdict.allowed && refusedAt === null) refusedAt = turn;
  }

  assert.ok(refusedAt !== null, "the hourly ceiling should have stopped it");
  assert.equal(refusedAt, CHAT_RATE_LIMITS.HOURLY_MAX, "should refuse on the turn after the limit");
});

test("at exactly the hourly rate a caller is never refused, which is deliberate", async () => {
  const start = 4_000_000;
  /* HOURLY_MAX turns spread evenly across the hour is, by definition, the
     allowance. Asserted so that lowering HOURLY_MAX without thinking about
     the burst window shows up here rather than as refused real customers. */
  const spacing = CHAT_RATE_LIMITS.HOURLY_WINDOW_MS / CHAT_RATE_LIMITS.HOURLY_MAX;
  for (let turn = 0; turn < CHAT_RATE_LIMITS.HOURLY_MAX; turn += 1) {
    assert.equal((await checkChatRate("ip:6.6.6.6", start + turn * spacing)).allowed, true);
  }
});

test("the count is shared state in rate_limits, not process memory", async () => {
  const now = 5_000_000;
  await checkChatRate("u:42", now);
  await checkChatRate("u:42", now);

  const keys = new Map((await rowsOf(rateLimits)).map((row) => [row.key, row.count]));
  assert.equal(keys.get("chat:burst:u:42"), 2);
  assert.equal(keys.get("chat:hour:u:42"), 2);
  // Keys carry the caller tag only: never an email, never a name.
  for (const key of keys.keys()) assert.match(key, /^chat:(burst|hour):(u:\d+|ip:[\d.:a-f]+)$/);
});

test("simultaneous turns are all counted: a burst of parallel requests is still refused", async () => {
  const now = 6_000_000;
  const verdicts = await Promise.all(
    Array.from({ length: CHAT_RATE_LIMITS.BURST_MAX + 4 }, () => checkChatRate("ip:5.5.5.5", now)),
  );
  assert.equal(verdicts.filter((verdict) => verdict.allowed).length, CHAT_RATE_LIMITS.BURST_MAX);
});

test("clearing has its own allowance and does not spend the chat one", async () => {
  const now = 7_000_000;
  for (let n = 0; n < CHAT_RATE_LIMITS.CLEAR_MAX; n += 1) {
    assert.equal((await checkChatClearRate("ip:4.4.4.4", now)).allowed, true);
  }
  assert.equal((await checkChatClearRate("ip:4.4.4.4", now)).allowed, false);
  assert.equal((await checkChatRate("ip:4.4.4.4", now)).allowed, true);
});
