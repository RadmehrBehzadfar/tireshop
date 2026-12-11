/**
 * The owner's "run now" buttons (src/lib/admin/kaissa-actions.ts), driven as
 * real server actions against the shared Postgres harness.
 *
 *   node --test src/lib/jobs/__tests__/manual-run.test.mjs
 *
 * Every export of a "use server" module is a public endpoint, so the owner
 * check inside each action is the whole lock. And a press must go through the
 * same lease as the schedule: two catalogue passes at once used to take each
 * other's products off sale (P-070).
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import "../../../test/setup.mjs";
import { createUser, outcome, rowsOf, runAs, setupTestDatabase, withEnv } from "../../../test/index.mjs";

setupTestDatabase();

const { db, jobRuns } = await import("@/db");
const { syncCatalogueNow, retryPendingOrdersNow, refreshOrderStatusesNow } = await import(
  "@/lib/admin/kaissa-actions"
);

const KAISSA = {
  KAISSA_STOREFRONT_URL: "http://127.0.0.1:1/functions/v1/storefront-api",
  KAISSA_STOREFRONT_KEY: "test-key",
};

const ACTIONS = [syncCatalogueNow, retryPendingOrdersNow, refreshOrderStatusesNow];

test("a customer or a member of staff cannot run a job, and nothing is recorded", async () => {
  for (const role of ["customer", "staff"]) {
    const user = await createUser({ role, totpEnabledAt: Date.now(), password: null });
    for (const action of ACTIONS) {
      const result = await outcome(() => runAs(user, () => withEnv(KAISSA, () => action())));
      assert.notEqual(result?.ok, true, `${role} ran ${action.name}`);
    }
  }
  const anonymous = await outcome(() => runAs(null, () => withEnv(KAISSA, () => syncCatalogueNow())));
  assert.notEqual(anonymous?.ok, true);
  assert.equal((await rowsOf(jobRuns)).length, 0);
});

test("the owner is told plainly when Kaissa is off, and nothing runs", async () => {
  const owner = await createUser({ role: "owner", totpEnabledAt: Date.now(), password: null });
  const result = await runAs(owner, () =>
    withEnv({ KAISSA_STOREFRONT_URL: undefined, KAISSA_STOREFRONT_KEY: undefined }, () => syncCatalogueNow()),
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /switched off/);
  assert.equal((await rowsOf(jobRuns)).length, 0);
});

test("a press during the scheduled run of the same job is refused, not raced", async () => {
  const owner = await createUser({ role: "owner", totpEnabledAt: Date.now(), password: null });
  const now = Date.now();
  await db.insert(jobRuns).values({ name: "kaissa-retry-orders", status: "running", startedAt: now });
  const result = await runAs(owner, () => withEnv(KAISSA, () => retryPendingOrdersNow()));
  assert.equal(result.ok, false);
  assert.match(result.error, /already running/);
  const rows = await rowsOf(jobRuns);
  assert.deepEqual(
    rows.map((row) => row.status),
    ["running", "skipped"],
  );
});

test("the owner's press runs the job under the lease and says what it did", async () => {
  const owner = await createUser({ role: "owner", totpEnabledAt: Date.now(), password: null });
  const result = await runAs(owner, () => withEnv(KAISSA, () => retryPendingOrdersNow()));
  assert.equal(result.ok, true);
  assert.match(result.message, /Nothing was due to resend/);
  const [row] = await rowsOf(jobRuns);
  assert.equal(row.name, "kaissa-retry-orders");
  assert.equal(row.status, "ok");

  const refreshed = await runAs(owner, () => withEnv(KAISSA, () => refreshOrderStatusesNow()));
  assert.equal(refreshed.ok, true);
  assert.match(refreshed.message, /No open Kaissa orders/);
});
