/**
 * The Sentry reporter (P-025): what leaves the building. It must carry enough
 * to diagnose a fault and nothing that identifies a customer — even when a
 * caller logs a field it should not have.
 */

import "../../../test/setup.mjs";

import assert from "node:assert/strict";
import { test } from "node:test";

import { withEnv } from "../../../test/index.mjs";

const { cspReportUri, flushReports, installErrorReporter, parseDsn, scrubFields, scrubText, sentryReporter } =
  await import("../report.ts");
const { log, setErrorReporter } = await import("../log.ts");

const DSN = "https://pubkey123@o99.ingest.us.sentry.io/4507";

test("a DSN becomes the envelope endpoint and the public key; anything else is refused", () => {
  const dsn = parseDsn(DSN);
  assert.equal(dsn?.endpoint, "https://o99.ingest.us.sentry.io/api/4507/envelope/");
  assert.equal(dsn?.publicKey, "pubkey123");
  assert.equal(parseDsn("https://key@self.hosted.example/sentry/12")?.endpoint, "https://self.hosted.example/sentry/api/12/envelope/");
  for (const bad of ["", "nonsense", "https://o99.ingest.sentry.io/4507", "https://key@host/notanumber", "ftp://k@h/1"]) {
    assert.equal(parseDsn(bad), null, bad);
  }
  assert.equal(cspReportUri(DSN), "https://o99.ingest.us.sentry.io/api/4507/security/?sentry_key=pubkey123");
});

test("free text loses emails, phone numbers and token-shaped strings", () => {
  const text = scrubText(
    "insert failed for amara.osei@example.ca, phone 416-555-0188, token Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZg order 42",
  );
  assert.equal(text.includes("amara"), false);
  assert.equal(text.includes("555-0188"), false);
  assert.equal(text.includes("Zm9vYmFy"), false);
  assert.match(text, /\[email\]/);
  assert.match(text, /order 42/, "short ids survive");
});

test("fields named like personal data are dropped whole; ids stay", () => {
  const out = scrubFields({
    orderId: 42,
    orderRef: "FT-7K2M9Q",
    jobName: "email-deliver",
    email: "a@b.ca",
    customerName: "Amara Osei",
    phone: "4165550188",
    resetToken: "abc",
    ip: "1.2.3.4",
    note: "gate code 1234",
    ok: true,
  });
  assert.deepEqual(out, { orderId: 42, orderRef: "FT-7K2M9Q", jobName: "email-deliver", ok: true });
});

test("log.error reaches Sentry as one envelope, sanitised twice over", async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    return new Response("{}", { status: 200 });
  };
  setErrorReporter(sentryReporter(parseDsn(DSN), { fetch: fakeFetch, environment: "production", release: "abc123" }));
  try {
    // What a drizzle failure looks like: the SQL and every bound parameter in the message.
    const error = new Error(
      'Failed query: insert into "users" ("email","name") values ($1,$2)\nparams: amara.osei@example.ca,Amara Osei',
    );
    error.cause = Object.assign(new Error('duplicate key value violates unique constraint "users_email_unique"'), {
      code: "23505",
      constraint_name: "users_email_unique",
      table_name: "users",
      detail: "Key (email)=(amara.osei@example.ca) already exists.",
    });
    log.error("auth.register_failed", error, { userId: 7, email: "amara.osei@example.ca" });
    await flushReports();
  } finally {
    setErrorReporter(null);
  }

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://o99.ingest.us.sentry.io/api/4507/envelope/");
  assert.equal(calls[0].init.headers["content-type"], "application/x-sentry-envelope");
  assert.match(calls[0].init.headers["x-sentry-auth"], /sentry_key=pubkey123/);

  const body = String(calls[0].init.body);
  assert.equal(body.includes("amara"), false, "no email");
  assert.equal(body.includes("Amara Osei"), false, "no name");
  assert.equal(body.includes("already exists"), false, "no Postgres detail");

  const [header, item, eventJson] = body.split("\n");
  assert.equal(JSON.parse(item).type, "event");
  const envelope = JSON.parse(header);
  const event = JSON.parse(eventJson);
  assert.equal(envelope.event_id, event.event_id);
  assert.match(event.event_id, /^[0-9a-f]{32}$/);
  assert.equal(event.level, "error");
  assert.equal(event.environment, "production");
  assert.equal(event.release, "abc123");
  assert.equal(event.tags.event, "auth.register_failed");
  assert.equal(event.tags.code, "23505");
  assert.equal(event.tags.constraint, "users_email_unique");
  assert.equal(event.tags.table, "users");
  assert.deepEqual(event.extra, { userId: 7 });
  assert.match(event.exception.values[0].value, /duplicate key value/);
});

test("a crash loop is capped per minute, and a dead tracker never throws", async () => {
  let sent = 0;
  let clock = 0;
  const report = sentryReporter(parseDsn(DSN), {
    fetch: async () => {
      sent += 1;
      throw new Error("tracker down");
    },
    perMinute: 3,
    now: () => clock,
  });
  const safe = { name: "Error", message: "boom" };
  for (let i = 0; i < 10; i += 1) report("x", safe, {});
  await flushReports();
  assert.equal(sent, 3);
  clock = 61_000;
  report("x", safe, {});
  await flushReports();
  assert.equal(sent, 4, "a new minute, a new allowance");
});

test("installErrorReporter: on with a DSN, off without, and says why on a bad one", async () => {
  try {
    await withEnv({ SENTRY_DSN: undefined }, () => assert.deepEqual(installErrorReporter(), { reporting: false, problem: null }));
    await withEnv({ SENTRY_DSN: DSN }, () => assert.equal(installErrorReporter().reporting, true));
    await withEnv({ SENTRY_DSN: "oops" }, () => {
      const result = installErrorReporter();
      assert.equal(result.reporting, false);
      assert.match(result.problem, /SENTRY_DSN/);
    });
  } finally {
    setErrorReporter(null);
  }
});
