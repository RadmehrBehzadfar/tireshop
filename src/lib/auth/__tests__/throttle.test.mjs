/**
 * The named auth throttles (src/lib/auth/throttle.ts) on top of the shared,
 * database-backed counter (src/lib/platform/rate-limit.ts).
 *
 * P-043: the counts live in rate_limits, so they hold across every copy of
 * the app, and a burst of parallel attempts cannot overshoot a limit.
 * Every window is driven with an explicit clock rather than by waiting.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import "../../../test/setup.mjs";
import { createUser, runAs, setupTestDatabase, withEnv } from "../../../test/index.mjs";
import { EMPTY, form, TEST_ENCRYPTION_KEY } from "./helpers.mjs";

setupTestDatabase();

const { db, rateLimits } = await import("@/db");
const { THROTTLES, account, attempt, attemptFromIp, attemptSecondFactor, ip, retryWording, throttleKey, unknownAccount } =
  await import("@/lib/auth/throttle");
const { hashToken } = await import("@/lib/platform/tokens");
const { loginAction } = await import("@/lib/auth/actions");

test("allows attempts up to the limit, then refuses with a retry time", async () => {
  const rule = THROTTLES.register;
  const at = 1_000_000;
  for (let n = 0; n < rule.limit; n += 1) {
    assert.equal((await attempt("register", ip("192.0.2.1"), at)).allowed, true, `attempt ${n + 1}`);
  }
  const refused = await attempt("register", ip("192.0.2.1"), at);
  assert.equal(refused.allowed, false);
  assert.equal(refused.retryAfterSeconds, Math.ceil(rule.windowMs / 1000));
});

test("hammering it does not buy a free retry", async () => {
  const at = 2_000_000;
  for (let n = 0; n < 20; n += 1) await attempt("register", ip("192.0.2.2"), at);
  assert.equal((await attempt("register", ip("192.0.2.2"), at + 1_000)).allowed, false);
});

test("thirty simultaneous attempts: exactly the limit get through (one atomic upsert each)", async () => {
  const rule = THROTTLES["login-account"];
  const at = 3_000_000;
  const verdicts = await Promise.all(
    Array.from({ length: 30 }, () => attempt("login-account", account(42), at)),
  );
  assert.equal(verdicts.filter((verdict) => verdict.allowed).length, rule.limit);
  const [row] = await db.select().from(rateLimits);
  assert.equal(row.count, 30, "every attempt counted, none lost");
});

test("buckets and callers count separately", async () => {
  /* The property that stops somebody locking a victim out of the reset form
     by hammering the sign-in form. */
  for (let n = 0; n < THROTTLES.register.limit + 3; n += 1) await attempt("register", ip("192.0.2.3"));
  assert.equal((await attempt("reset-request", ip("192.0.2.3"))).allowed, true);
  assert.equal((await attempt("register", ip("192.0.2.4"))).allowed, true);
  assert.equal((await attempt("register", account(7))).allowed, true);
});

test("the window reopens once it has passed, starting a fresh count", async () => {
  const start = 4_000_000;
  const rule = THROTTLES["reset-request"];
  for (let n = 0; n < rule.limit + 2; n += 1) await attempt("reset-request", ip("192.0.2.5"), start);
  assert.equal((await attempt("reset-request", ip("192.0.2.5"), start)).allowed, false);
  const reopened = await attempt("reset-request", ip("192.0.2.5"), start + rule.windowMs + 1);
  assert.equal(reopened.allowed, true);
  assert.equal(reopened.count, 1);
});

test("keys name ids and hashes, never an email address", async () => {
  const customer = await createUser();
  await runAs(null, () => loginAction(EMPTY, form({ email: customer.email, password: "wrong-password" })), {
    headers: { "x-real-ip": "198.51.100.77" },
  });
  await runAs(null, () => loginAction(EMPTY, form({ email: "nobody@example.test", password: "wrong-password" })), {
    headers: { "x-real-ip": "198.51.100.77" },
  });

  const keys = (await db.select({ key: rateLimits.key }).from(rateLimits)).map((row) => row.key).sort();
  assert.ok(keys.includes(throttleKey("login-account", account(customer.id))));
  assert.ok(keys.includes(throttleKey("login-ip", ip("198.51.100.77"))));
  assert.ok(keys.some((key) => key.startsWith("login-account:acct:none:")));
  for (const key of keys) assert.doesNotMatch(key, /@|example\.test/, `no address in ${key}`);
  assert.match(unknownAccount("ab".repeat(32)), /^acct:none:[0-9a-f]{32}$/);
});

test("every declared bucket has a sane rule", () => {
  for (const [name, rule] of Object.entries(THROTTLES)) {
    assert.ok(Number.isInteger(rule.limit) && rule.limit >= 1, `${name} limit`);
    assert.ok(rule.windowMs >= 60_000, `${name} window is at least a minute`);
  }
});

test("retry wording is something a person can read", () => {
  assert.equal(retryWording(30), "in a minute");
  assert.equal(retryWording(90), "in a minute");
  assert.match(retryWording(600), /^in \d+ minutes$/);
  assert.match(retryWording(7200), /^in \d+ hours?$/);
});

test("an address with no account is keyed by a KEYED digest: not testable by hashing a guessed address", async () => {
  await withEnv({ APP_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY }, async () => {
    const key = unknownAccount("Someone@Example.test");
    assert.equal(key, unknownAccount("someone@example.test"), "the same row for the same address");
    assert.notEqual(key, `acct:none:${hashToken("someone@example.test").slice(0, 32)}`, "not a plain SHA-256 anyone can recompute");
    await withEnv({ APP_ENCRYPTION_KEY: "a1".repeat(32) }, async () => {
      assert.notEqual(unknownAccount("someone@example.test"), key, "a different deployment key, a different digest");
    });
  });
});

test("an unknown client IP is not one shared bucket: the per-IP limit is skipped, nothing is counted", async () => {
  for (let n = 0; n < THROTTLES["login-ip"].limit + 5; n += 1) {
    assert.equal((await attemptFromIp("login-ip", null)).allowed, true);
  }
  assert.equal((await db.select().from(rateLimits)).length, 0, "no ip:local row, no row at all");
  await attemptFromIp("login-ip", "192.0.2.44");
  assert.deepEqual((await db.select({ key: rateLimits.key }).from(rateLimits)).map((row) => row.key), [throttleKey("login-ip", ip("192.0.2.44"))]);
});

test("a sign-in with no trusted IP header still meets the per-account limit", async () => {
  const customer = await createUser({ emailVerifiedAt: Date.now() });
  let last;
  for (let n = 0; n < THROTTLES["login-account"].limit + 1; n += 1) {
    last = await runAs(null, () => loginAction(EMPTY, form({ email: customer.email, password: "wrong-password" })));
  }
  assert.match(last.formError, /Too many sign-in attempts/);
  const keys = (await db.select({ key: rateLimits.key }).from(rateLimits)).map((row) => row.key);
  assert.ok(!keys.some((key) => key.includes("local")), "nobody else is locked out with them");
});

test("second-factor codes: ten per fifteen minutes, and thirty a day however they are spread", async () => {
  const start = 50_000_000;
  const fifteen = 15 * 60_000 + 1;
  // Every attempt counts against both budgets, refused ones included, so a
  // script gains nothing by pressing on. Here: exactly ten in each of three windows.
  for (let window = 0; window < 3; window += 1) {
    for (let n = 0; n < 10; n += 1) {
      assert.equal((await attemptSecondFactor(7, start + window * fifteen)).allowed, true, `window ${window} attempt ${n + 1}`);
    }
  }
  assert.equal((await attemptSecondFactor(8, start)).allowed, true, "budgets are per account");
  const nextWindow = await attemptSecondFactor(7, start + 3 * fifteen);
  assert.equal(nextWindow.allowed, false, "the short window has reopened, but the day's budget is spent");
  assert.ok(nextWindow.retryAfterSeconds > 20 * 3600, "and the wait is the day's");
});
