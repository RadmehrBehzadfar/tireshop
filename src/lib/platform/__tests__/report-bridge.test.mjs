/**
 * P-025, the part the first version missed: in a running Next server log.ts
 * exists more than once (the instrumentation bundle, where the reporter is
 * installed, and the app bundles, where route handlers, server actions and
 * cron jobs log). A reporter set in one copy's module variable never saw the
 * other copies' log.error calls. Here the "app" copy is a second instance of
 * log.ts, imported under a different URL so Node evaluates it separately —
 * exactly what the bundler does.
 *
 * Also the console scrubber: Next prints an uncaught error itself, raw, next
 * to onRequestError; a failed query's raw error carries its bound parameters.
 */

import "../../../test/setup.mjs";

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { inspect } from "node:util";

import { withEnv } from "../../../test/index.mjs";

const report = await import("../report.ts");
// The copy report.ts itself imports (as the instrumentation bundle has it)…
const own = await import("../log.ts");
// …and separate copies, as the route bundles have them: never given a reporter.
const app = await import(new URL("../log.ts?copy=app", import.meta.url).href);
const appProduction = await withEnv({ NODE_ENV: "production" }, () =>
  import(new URL("../log.ts?copy=app-production", import.meta.url).href),
);

assert.notEqual(app, own, "a second, separate instance of log.ts");

const DSN = "https://pub@o1.ingest.sentry.io/42";
const sends = [];
const printed = [];

/* The bridge wraps console.error as it finds it; give it a quiet sink first,
   so the test output stays readable and the lines can be checked. */
const realError = console.error;
const realFetch = globalThis.fetch;
console.error = (...args) => printed.push(args);
globalThis.fetch = async (url, init) => {
  sends.push({ url: String(url), body: String(init.body) });
  return new Response("{}");
};
after(() => {
  console.error = realError;
  globalThis.fetch = realFetch;
  own.setErrorReporter(null);
});

await withEnv({ SENTRY_DSN: DSN }, () => assert.equal(report.installErrorReporter().reporting, true));

/** Run `fn`, let the step's microtasks and the sends finish, and return the Sentry events sent. */
async function eventsFrom(fn) {
  sends.length = 0;
  fn();
  await new Promise((resolve) => setImmediate(resolve));
  await report.flushReports();
  return sends.map((send) => JSON.parse(send.body.split("\n")[2]));
}

function queryError() {
  return Object.assign(new Error('Failed query: select * from "users" where "email" = $1\nparams: amara.osei@example.ca'), {
    cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" }),
  });
}

test("a handled failure logged from another copy of log.ts reaches Sentry (the reviewer's /api/health case)", async () => {
  const events = await eventsFrom(() => app.log.error("health.database_unreachable", queryError()));
  assert.equal(events.length, 1);
  assert.equal(events[0].tags.event, "health.database_unreachable");
  assert.match(events[0].exception.values[0].value, /query failed: connect ECONNREFUSED/);
  assert.equal(JSON.stringify(events).includes("amara"), false);
});

test("a copy that reports directly is not sent a second time by the bridge", async () => {
  const events = await eventsFrom(() => own.log.error("request.unhandled", new Error("boom"), { routePath: "/cart" }));
  assert.equal(events.length, 1);
  assert.equal(events[0].tags.routePath, "/cart");
});

test("several failures in one step, from both kinds of copy, are each sent exactly once", async () => {
  const events = await eventsFrom(() => {
    own.log.error("kaissa.capture_failed", new Error("a"), { orderId: 1 });
    app.log.error("email.dead", new Error("b"), { outboxId: 2 });
    app.log.error("email.dead", new Error("c"), { outboxId: 3 });
    own.log.error("kaissa.capture_failed", new Error("d"), { orderId: 4 });
    app.log.error("jobs.retention_failed", new Error("e"));
  });
  const byEvent = {};
  for (const event of events) byEvent[event.tags.event] = (byEvent[event.tags.event] ?? 0) + 1;
  assert.deepEqual(byEvent, { "kaissa.capture_failed": 2, "email.dead": 2, "jobs.retention_failed": 1 });
  assert.deepEqual(events.filter((e) => e.tags.event === "email.dead").map((e) => e.extra.outboxId).sort(), [2, 3]);
});

test("production's JSON lines are read back with their code, constraint and id fields", async () => {
  const error = Object.assign(new Error("Failed query: insert ...\nparams: x"), {
    cause: Object.assign(new Error("duplicate key"), { code: "23505", constraint_name: "orders_ref_unique", table_name: "orders" }),
  });
  const events = await eventsFrom(() => appProduction.log.error("checkout.place_failed", error, { orderId: 42, email: "a@b.ca" }));
  assert.equal(events.length, 1);
  assert.equal(events[0].tags.code, "23505");
  assert.equal(events[0].tags.constraint, "orders_ref_unique");
  assert.equal(events[0].tags.table, "orders");
  assert.deepEqual(events[0].extra, { orderId: 42 }, "ids kept, the email field dropped");
});

test("lines that are not a log.error with an error are not reported", async () => {
  const events = await eventsFrom(() => {
    app.log.error("no.error.given", undefined, { orderId: 1 });
    app.log.warn("just.a.warning", { orderId: 1 });
    console.error("[error] typed.by.hand but no error fields");
    console.error(JSON.stringify({ level: "error", event: "x", orderId: 1 }));
    console.error("⨯", new Error("printed by Next"));
  });
  assert.equal(events.length, 0);
});

test("parseLogErrorLine reads a development line whose values contain spaces", () => {
  const parsed = report.parseLogErrorLine(
    "[error] health.database_unreachable orderId=12 ok=true errorName=Error errorMessage=query failed: connect ECONNREFUSED 127.0.0.1:1 errorCode=ECONNREFUSED",
  );
  assert.deepEqual(parsed, {
    event: "health.database_unreachable",
    error: { name: "Error", message: "query failed: connect ECONNREFUSED 127.0.0.1:1", code: "ECONNREFUSED" },
    fields: { orderId: 12, ok: true },
  });
  assert.equal(report.parseLogErrorLine("[warn] x errorName=Error"), null);
  assert.equal(report.parseLogErrorLine("hello"), null);
  assert.equal(report.parseLogErrorLine("{not json"), null);
});

test("the bridge is installed once per console, however many copies ask", () => {
  assert.equal(report.installLogBridge(), false, "already installed on this console");
  const lines = [];
  const fake = { error: (...args) => lines.push(args) };
  assert.equal(report.installLogBridge(fake), true);
  assert.equal(report.installLogBridge(fake), false);
  fake.error("still prints");
  assert.deepEqual(lines, [["still prints"]]);
});

test("with the reporter removed, nothing is sent", async () => {
  await withEnv({ SENTRY_DSN: undefined }, () => report.installErrorReporter());
  const events = await eventsFrom(() => app.log.error("health.database_unreachable", new Error("down")));
  assert.equal(events.length, 0);
  assert.ok(printed.length > 0, "the lines were still printed");
});

/* ──────────────────────────────────────────────────── console scrubber ── */

function drizzleFailure() {
  const cause = Object.assign(new Error('duplicate key value violates unique constraint "users_email_key"'), {
    code: "23505",
    constraint_name: "users_email_key",
    table_name: "users",
    detail: "Key (email)=(amara.osei@example.ca) already exists.",
  });
  return Object.assign(
    new Error('Failed query: select "users"."email" from "sessions" where "id" = $1\nparams: 0f007385b6f9aa,amara.osei@example.ca'),
    { query: 'select "users"."email" ...', params: ["0f007385b6f9aa", "amara.osei@example.ca"], cause, digest: "2750163451" },
  );
}

test("the raw error Next prints for an uncaught query failure loses the query and its values", () => {
  const lines = [];
  const fake = { error: (...args) => lines.push(args.map((arg) => (typeof arg === "string" ? arg : inspect(arg))).join(" ")), warn() {} };
  assert.equal(report.installConsoleScrubber(fake), 2);
  assert.equal(report.installConsoleScrubber(fake), 0, "idempotent");

  fake.error("⨯", drizzleFailure());
  fake.error("⨯ Error: Failed query: select 1\nparams: amara.osei@example.ca");
  const out = lines.join("\n");
  for (const leaked of ["amara", "0f007385b6f9aa", "params", 'from "sessions"', "already exists"]) {
    assert.equal(out.includes(leaked), false, leaked);
  }
  assert.match(out, /query failed: duplicate key value/);
  assert.match(out, /2750163451/, "Next's digest survives, to match the reference a customer quotes");
  assert.match(out, /23505/);
  assert.match(out, /\s+at /, "stack frames survive: where, not what");
});

test("ordinary errors and lines pass through the scrubber untouched", () => {
  const plain = new Error("render failed");
  assert.equal(report.scrubConsoleArgument(plain), plain);
  assert.equal(report.scrubConsoleArgument("[error] health.database_unreachable errorName=Error"), "[error] health.database_unreachable errorName=Error");
  assert.equal(report.scrubConsoleArgument(42), 42);
});
