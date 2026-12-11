/**
 * The outbox against a real Postgres (PGlite in memory, migrated from
 * ./drizzle) and a fake provider that records what it was handed.
 *
 * What these prove, because each was a way a real shop loses mail or leaks it:
 *   - two drains running at once never send one row twice
 *   - a failure backs off 1m, 5m, 30m, 2h, 12h and goes `dead` after six,
 *     and the shop is told
 *   - an auth email's body never reaches the database, whatever happens
 *   - marketing and auth mail cannot be queued
 *   - retention replaces old bodies and nothing else
 */

import assert from "node:assert/strict";
import { after as afterAll, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { afterCallbacks } from "./setup.mjs";

process.env.APP_ENV = "test";
process.env.SHOP_NOTIFY_EMAIL = "shop@example.test";
delete process.env.EMAIL_PROVIDER;

const { migrate } = await import("drizzle-orm/pglite/migrator");
const { sql } = await import("drizzle-orm");
const { createPgliteDb, useDatabase, closeDatabase } = await import("@/db/client");
const { db, emailOutbox, rows } = await import("@/db");
const outbox = await import("@/lib/email/outbox");
const {
  queueEmail,
  sendAuthEmail,
  deliverDue,
  purgeSentBodies,
  eraseEmailsTo,
  useEmailProvider,
  DELIVERY_POLICY,
  AUTH_BODY_PLACEHOLDER,
  PURGED_BODY_PLACEHOLDER,
  ERASED_BODY_PLACEHOLDER,
} = outbox;

const MIGRATIONS = fileURLToPath(new URL("../../../../drizzle", import.meta.url));

/** A provider that records every call and answers with whatever `respond` returns. */
function fakeProvider(respond = () => ({ ok: true, messageId: null }), delayMs = 0) {
  const calls = [];
  return {
    name: "fake",
    calls,
    async send(email) {
      calls.push(email);
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const answer = respond(email, calls.length);
      return answer.ok && answer.messageId === null ? { ok: true, messageId: `msg-${email.outboxId}` } : answer;
    },
  };
}

async function allRows() {
  return await db.select().from(emailOutbox).orderBy(emailOutbox.id);
}

async function rowById(id) {
  const [row] = await db.select().from(emailOutbox).where(sql`${emailOutbox.id} = ${id}`);
  return row;
}

function customerEmail(n, extra = {}) {
  return {
    kind: "customer_order_delayed",
    to: `customer${n}@example.test`,
    subject: `Your order FT-${n}`,
    text: `Body for order ${n}.`,
    relatedRef: `FT-${n}`,
    ...extra,
  };
}

before(async () => {
  const handle = createPgliteDb();
  await migrate(handle.db, { migrationsFolder: MIGRATIONS });
  useDatabase(handle);
});

afterAll(async () => {
  useEmailProvider(null);
  await closeDatabase();
});

beforeEach(async () => {
  await db.execute(sql`truncate table email_outbox restart identity cascade`);
  afterCallbacks().length = 0;
  globalThis.__outsideRequest = false;
  useEmailProvider(null);
  process.env.APP_ENV = "test";
});

/* ────────────────────────────────────────────────────────────── queueing ── */

test("queueEmail writes a queued row with the kind's category, and dedupes on the key", async () => {
  const id = await queueEmail(customerEmail(1, { dedupeKey: "delay:1" }));
  assert.equal(typeof id, "number");
  const again = await queueEmail(customerEmail(1, { dedupeKey: "delay:1" }));
  assert.equal(again, null);

  const [row] = await allRows();
  assert.equal(row.status, "queued");
  assert.equal(row.category, "transactional");
  assert.equal(row.attempts, 0);
  assert.equal(row.nextAttemptAt, null);
  assert.equal((await allRows()).length, 1);

  const shopId = await queueEmail({ kind: "appointment_request", to: "shop@example.test", subject: "s", text: "t" });
  assert.equal((await rowById(shopId)).category, "operational");
});

test("queueEmail refuses auth mail and marketing", async () => {
  await assert.rejects(
    queueEmail({ kind: "password_reset", to: "a@example.test", subject: "Reset", text: "https://x/reset/abc" }),
    /sendAuthEmail/,
  );
  await assert.rejects(
    queueEmail({ ...customerEmail(2), category: "auth" }),
    /sendAuthEmail/,
  );
  await assert.rejects(queueEmail({ ...customerEmail(3), category: "marketing" }), /marketing email is not enabled/);
  await assert.rejects(queueEmail({ ...customerEmail(4), kind: "nope" }), /unknown email kind/);
  assert.equal((await allRows()).length, 0);
});

test("queueEmail kicks a delivery with after(), which sends the row once", async () => {
  const provider = fakeProvider();
  useEmailProvider(provider);

  const id = await queueEmail(customerEmail(5));
  assert.equal(afterCallbacks().length, 1, "one after() callback scheduled");
  assert.equal((await rowById(id)).status, "queued", "nothing is sent inside the request");

  await afterCallbacks()[0]();
  const row = await rowById(id);
  assert.equal(row.status, "sent");
  assert.equal(row.attempts, 1);
  assert.equal(row.provider, "fake");
  assert.equal(row.providerMessageId, `msg-${id}`);
  assert.equal(provider.calls.length, 1);
  assert.equal(provider.calls[0].to, "customer5@example.test");

  // A second run of the same kick, or a drain, finds nothing to do.
  await afterCallbacks()[0]();
  assert.deepEqual(await deliverDue(), { claimed: 0, sent: 0, failed: 0, dead: 0 });
  assert.equal(provider.calls.length, 1);
});

test("outside a request the kick is skipped quietly and the drain delivers", async () => {
  globalThis.__outsideRequest = true;
  const provider = fakeProvider();
  useEmailProvider(provider);

  const id = await queueEmail(customerEmail(6));
  assert.equal(afterCallbacks().length, 0);
  assert.equal((await rowById(id)).status, "queued");

  const report = await deliverDue();
  assert.deepEqual(report, { claimed: 1, sent: 1, failed: 0, dead: 0 });
  assert.equal((await rowById(id)).status, "sent");
});

test("queueEmail inside a transaction rolls back with it", async () => {
  await assert.rejects(
    db.transaction(async (tx) => {
      await queueEmail(customerEmail(7, { dedupeKey: "in-tx" }), { tx });
      throw new Error("the change this email announced failed");
    }),
    /announced failed/,
  );
  assert.equal((await allRows()).length, 0);

  await db.transaction(async (tx) => {
    await queueEmail(customerEmail(8), { tx });
  });
  assert.equal((await allRows()).length, 1);
});

/* ─────────────────────────────────────────────────────────── the drain ── */

/** How many times the provider was handed each outbox id. */
function sendsPerRow(provider) {
  const perRow = new Map();
  for (const call of provider.calls) perRow.set(call.outboxId, (perRow.get(call.outboxId) ?? 0) + 1);
  return perRow;
}

test("two concurrent drains never send one row twice, and share the work", async () => {
  globalThis.__outsideRequest = true;
  const provider = fakeProvider(undefined, 3);
  useEmailProvider(provider);

  const ids = [];
  for (let n = 0; n < 40; n += 1) ids.push(await queueEmail(customerEmail(100 + n)));

  const now = Date.now();
  const [a, b] = await Promise.all([deliverDue({ now }), deliverDue({ now })]);

  const perRow = sendsPerRow(provider);
  assert.equal(provider.calls.length, 40, "every row sent exactly once in total");
  for (const id of ids) assert.equal(perRow.get(id), 1, `row ${id} sent once`);
  assert.equal(a.claimed + b.claimed, 40);
  assert.ok(a.claimed > 0 && b.claimed > 0, "both drains claimed some of the rows");

  const statuses = rows(await db.execute(sql`select status, count(*) as n from email_outbox group by status`));
  assert.deepEqual(statuses, [{ status: "sent", n: 40 }]);
});

test("drains racing every row's after() kick still send each row once", async () => {
  const provider = fakeProvider(undefined, 2);
  useEmailProvider(provider);

  const ids = [];
  for (let n = 0; n < 30; n += 1) ids.push(await queueEmail(customerEmail(300 + n)));
  const kicks = afterCallbacks().splice(0);
  assert.equal(kicks.length, 30);

  const now = Date.now();
  const [a, b, c] = await Promise.all([
    deliverDue({ now }),
    deliverDue({ now }),
    deliverDue({ now, limit: 7 }),
    ...kicks.map((kick) => kick()),
  ]);

  const perRow = sendsPerRow(provider);
  assert.equal(provider.calls.length, 30);
  for (const id of ids) assert.equal(perRow.get(id), 1, `row ${id} sent once`);
  assert.ok(a.claimed + b.claimed + c.claimed <= 30);
  const statuses = rows(await db.execute(sql`select status, count(*) as n from email_outbox group by status`));
  assert.deepEqual(statuses, [{ status: "sent", n: 30 }]);
});

test("a drain claims no more than its limit", async () => {
  globalThis.__outsideRequest = true;
  const provider = fakeProvider();
  useEmailProvider(provider);
  for (let n = 0; n < 12; n += 1) await queueEmail(customerEmail(200 + n));

  assert.deepEqual(await deliverDue({ limit: 3 }), { claimed: 3, sent: 3, failed: 0, dead: 0 });
  assert.equal(provider.calls.length, 3);
  const queued = rows(await db.execute(sql`select count(*) as n from email_outbox where status = 'queued'`));
  assert.equal(queued[0].n, 9);
});

test("backoff is 1m, 5m, 30m, 2h, 12h, then dead after the sixth attempt, and the shop is told", async () => {
  globalThis.__outsideRequest = true;
  const provider = fakeProvider(() => ({ ok: false, permanent: false, error: "fake: HTTP 503" }));
  useEmailProvider(provider);

  const id = await queueEmail(customerEmail(9, { orderId: null }));
  let now = 1_800_000_000_000;
  const expected = [60_000, 300_000, 1_800_000, 7_200_000, 43_200_000];

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const report = await deliverDue({ now });
    assert.deepEqual(report, { claimed: 1, sent: 0, failed: 1, dead: 0 }, `attempt ${attempt}`);
    const row = await rowById(id);
    assert.equal(row.status, "failed");
    assert.equal(row.attempts, attempt);
    assert.equal(row.nextAttemptAt, now + expected[attempt - 1]);
    assert.equal(row.lastError, "fake: HTTP 503");
    assert.equal(row.claimedAt, null);

    // Not due a millisecond early.
    assert.equal((await deliverDue({ now: now + expected[attempt - 1] - 1 })).claimed, 0);
    now += expected[attempt - 1];
  }

  const last = await deliverDue({ now });
  assert.equal(last.dead, 1);
  const row = await rowById(id);
  assert.equal(row.status, "dead");
  assert.equal(row.attempts, DELIVERY_POLICY.maxAttempts);
  assert.equal(row.nextAttemptAt, null);
  assert.equal(provider.calls.filter((call) => call.outboxId === id).length, 6);

  // Never tried again.
  await deliverDue({ now: now + 365 * 86_400_000 });
  assert.equal(provider.calls.filter((call) => call.outboxId === id).length, 6);

  const alerts = (await allRows()).filter((r) => r.kind === "integration_alert");
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].toAddress, "shop@example.test");
  assert.equal(alerts[0].dedupeKey, `email_dead:${id}`);
  assert.match(alerts[0].bodyText, new RegExp(`#${id}`));
  assert.doesNotMatch(alerts[0].bodyText, /customer9@example\.test/, "the alert does not repeat the address");
});

test("a permanent failure (hard bounce) is dead at once", async () => {
  globalThis.__outsideRequest = true;
  useEmailProvider(
    fakeProvider((email) =>
      email.kind === "integration_alert" ? { ok: true, messageId: null } : { ok: false, permanent: true, error: "fake: HTTP 422 code 406" },
    ),
  );
  const id = await queueEmail(customerEmail(10));
  const report = await deliverDue();
  // The customer's row died; the shop's alert about it was queued and, in the same run, sent.
  assert.deepEqual(report, { claimed: 2, sent: 1, failed: 0, dead: 1 });
  const row = await rowById(id);
  assert.equal(row.status, "dead");
  assert.equal(row.attempts, 1);
});

test("a provider that throws is a retryable failure, and its message is not stored", async () => {
  globalThis.__outsideRequest = true;
  useEmailProvider({
    name: "fake",
    send() {
      throw new Error("could not send to customer11@example.test: Body for order 11.");
    },
  });
  const id = await queueEmail(customerEmail(11));
  await deliverDue();
  const row = await rowById(id);
  assert.equal(row.status, "failed");
  assert.equal(row.lastError, "fake: threw Error");
});

test("operational mail that dies is logged, not mailed back to the shop", async () => {
  globalThis.__outsideRequest = true;
  useEmailProvider(fakeProvider(() => ({ ok: false, permanent: true, error: "fake: bad" })));
  await queueEmail({ kind: "integration_alert", to: "shop@example.test", subject: "s", text: "t" });
  await deliverDue();
  assert.equal((await allRows()).length, 1);
});

test("a stale claim is retried after ten minutes, not before; stale auth claims die", async () => {
  globalThis.__outsideRequest = true;
  const provider = fakeProvider();
  useEmailProvider(provider);
  const t0 = 1_800_000_000_000;

  const id = await queueEmail(customerEmail(12));
  await db.execute(sql`update email_outbox set status = 'sending', claimed_at = ${t0}, attempts = 1 where id = ${id}`);
  await db.insert(emailOutbox).values({
    kind: "password_reset",
    category: "auth",
    toAddress: "a@example.test",
    subject: "Reset",
    bodyText: AUTH_BODY_PLACEHOLDER,
    status: "sending",
    attempts: 1,
    claimedAt: t0,
    createdAt: t0,
    updatedAt: t0,
  });

  assert.equal((await deliverDue({ now: t0 + 5 * 60_000 })).claimed, 0);
  const report = await deliverDue({ now: t0 + DELIVERY_POLICY.staleClaimMs + 1 });
  assert.equal(report.claimed, 1);
  assert.equal(report.sent, 1);
  assert.equal((await rowById(id)).attempts, 2);
  assert.equal(provider.calls.length, 1, "the auth row was never handed to the provider");

  const auth = (await allRows()).find((r) => r.kind === "password_reset");
  assert.equal(auth.status, "dead");
});

test("a sender-setup rejection holds the queue without using attempts, and it all goes once fixed", async () => {
  /* The review's scenario, through the real SES provider: SES answers 400
     MessageRejected "Email address is not verified" for an unverified sender,
     a wrong region or a sandboxed account. That must not kill the queue. */
  globalThis.__outsideRequest = true;
  const keys = ["EMAIL_PROVIDER", "EMAIL_FROM", "SES_REGION", "SES_ACCESS_KEY_ID", "SES_SECRET_ACCESS_KEY"];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    EMAIL_PROVIDER: "ses",
    EMAIL_FROM: "Shop <orders@mail.example.ca>",
    SES_REGION: "ca-central-1",
    SES_ACCESS_KEY_ID: "AKID",
    SES_SECRET_ACCESS_KEY: "secret",
  });
  const realFetch = globalThis.fetch;
  let posts = 0;
  let accept = false;
  globalThis.fetch = async () => {
    posts += 1;
    if (accept) return Response.json({ MessageId: `ses-${posts}` });
    return new Response(
      JSON.stringify({
        message:
          "Email address is not verified. The following identities failed the check in region CA-CENTRAL-1: orders@mail.example.ca",
      }),
      { status: 400, headers: { "x-amzn-errortype": "MessageRejected:http://internal.amazon.com/coral/com.amazonaws.sesv2/" } },
    );
  };
  const lines = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  for (const level of ["log", "warn", "error"]) console[level] = (...args) => lines.push(args.join(" "));

  try {
    const ids = [];
    for (let n = 0; n < 12; n += 1) ids.push(await queueEmail(customerEmail(100 + n, { kind: "order_confirmation" })));
    let now = 1_800_000_000_000;

    // One batch probes the provider, then the run stops: the other 7 rows are not touched.
    const first = await deliverDue({ now });
    assert.deepEqual(first, { claimed: DELIVERY_POLICY.batchSize, sent: 0, failed: DELIVERY_POLICY.batchSize, dead: 0, setupRejected: true });
    assert.equal(posts, DELIVERY_POLICY.batchSize);
    let rowsNow = await allRows();
    const held = rowsNow.filter((r) => r.status === "failed");
    assert.equal(held.length, DELIVERY_POLICY.batchSize);
    for (const r of held) {
      assert.equal(r.attempts, 0, "a setup rejection does not use an attempt");
      assert.equal(r.nextAttemptAt, now + DELIVERY_POLICY.setupRetryMs);
      assert.equal(r.lastError, "ses: HTTP 400 MessageRejected (account or sender setup)");
    }
    assert.equal(rowsNow.filter((r) => r.status === "queued").length, 12 - DELIVERY_POLICY.batchSize);

    // The health view sees it.
    const backlog = await outbox.emailBacklog();
    assert.equal(backlog.waiting, 12);
    assert.equal(backlog.setupRejectedAt, now);

    // A full day of drains, every five minutes, while the operator has not fixed it: nothing dies.
    for (let run = 0; run < 288; run += 1) {
      now += DELIVERY_POLICY.setupRetryMs;
      const report = await deliverDue({ now });
      assert.equal(report.dead, 0);
      assert.ok(report.claimed <= DELIVERY_POLICY.batchSize);
    }
    rowsNow = await allRows();
    assert.equal(rowsNow.filter((r) => r.status === "dead").length, 0, "nothing died");
    assert.ok(rowsNow.every((r) => r.attempts === 0), "no attempt was used up");
    assert.equal(rowsNow.filter((r) => r.kind === "integration_alert").length, 0, "no dead-letter alert through the broken sender");

    // Logged for alerting, without the customer's address or the provider's text.
    const setupLines = lines.filter((line) => line.includes("email.provider_setup_rejected"));
    assert.ok(setupLines.length > 0);
    for (const line of lines) {
      assert.doesNotMatch(line, /customer1\d\d@example\.test/);
      assert.doesNotMatch(line, /failed the check/);
    }

    // The operator verifies the identity. Every email goes, on its first counted attempt.
    accept = true;
    now += DELIVERY_POLICY.setupRetryMs;
    const fixed = await deliverDue({ now });
    assert.equal(fixed.sent, 12);
    assert.equal(fixed.setupRejected, undefined);
    for (const id of ids) {
      const row = await rowById(id);
      assert.equal(row.status, "sent");
      assert.equal(row.attempts, 1);
    }
    assert.equal((await outbox.emailBacklog()).setupRejectedAt, null);
    assert.equal((await outbox.emailBacklog()).waiting, 0);
  } finally {
    Object.assign(console, original);
    globalThis.fetch = realFetch;
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test("a setup rejection on an after() kick is held too, and a real failure still counts", async () => {
  let setup = true;
  const provider = fakeProvider(() =>
    setup ? { ok: false, permanent: false, setup: true, error: "fake: sender (account or sender setup)" } : { ok: false, permanent: false, error: "fake: HTTP 503" },
  );
  useEmailProvider(provider);
  const id = await queueEmail(customerEmail(14));
  for (const callback of afterCallbacks().splice(0)) await callback();
  let row = await rowById(id);
  assert.equal(row.status, "failed");
  assert.equal(row.attempts, 0);

  setup = false;
  await deliverDue({ now: row.nextAttemptAt });
  row = await rowById(id);
  assert.equal(row.attempts, 1, "an ordinary failure uses an attempt as before");
  assert.equal(row.lastError, "fake: HTTP 503");
});

test("with no provider configured nothing is claimed and no attempt is burned", async () => {
  globalThis.__outsideRequest = true;
  process.env.APP_ENV = "production";
  const id = await queueEmail(customerEmail(13));
  assert.deepEqual(await deliverDue(), { claimed: 0, sent: 0, failed: 0, dead: 0 });
  const row = await rowById(id);
  assert.equal(row.status, "queued");
  assert.equal(row.attempts, 0);
});

/* ─────────────────────────────────────────────────────────────── auth mail ── */

test("an auth email's body never reaches the database", async () => {
  const provider = fakeProvider();
  useEmailProvider(provider);
  const secret = "q7Vb2kLx9RtY3mNp5sWd8fGh1jKz4cXe";
  const link = `https://shop.example.ca/reset/${secret}`;

  const logged = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  for (const level of ["log", "warn", "error"]) console[level] = (...args) => logged.push(args.join(" "));
  let result;
  try {
    result = await sendAuthEmail({
      kind: "password_reset",
      to: "owner@example.test",
      subject: "Reset your password",
      text: `Open this link:\n\n${link}\n`,
      userId: 1,
      dedupeKey: "password_reset:token-row:42",
    });
  } finally {
    Object.assign(console, original);
  }

  assert.equal(result.sent, true);
  assert.equal(provider.calls.length, 1);
  assert.match(provider.calls[0].text, new RegExp(secret), "the provider got the real body");

  const row = await rowById(result.outboxId);
  assert.equal(row.status, "sent");
  assert.equal(row.category, "auth");
  assert.equal(row.bodyText, AUTH_BODY_PLACEHOLDER);

  const leaks = rows(
    await db.execute(
      sql`select count(*) as n from email_outbox where body_text like ${"%/reset/%"} or body_text like ${`%${secret}%`} or subject like ${`%${secret}%`} or coalesce(last_error, '') like ${`%${secret}%`}`,
    ),
  );
  assert.equal(leaks[0].n, 0);
  assert.ok(!logged.some((line) => line.includes(secret) || line.includes("owner@example.test")), "nothing logged the link or the address");
  assert.equal(afterCallbacks().length, 0, "auth mail is not left for a drain");
});

test("a failed auth email is recorded as failed, never retried by the drain, and its body is still not stored", async () => {
  const provider = fakeProvider(() => ({ ok: false, permanent: false, error: "fake: HTTP 500" }));
  useEmailProvider(provider);
  const result = await sendAuthEmail({
    kind: "password_reset",
    to: "c@example.test",
    subject: "Reset",
    text: "https://shop.example.ca/reset/SECRET-TOKEN-VALUE",
  });
  assert.equal(result.sent, false);
  const row = await rowById(result.outboxId);
  assert.equal(row.status, "failed");
  assert.equal(row.bodyText, AUTH_BODY_PLACEHOLDER);
  assert.equal(row.lastError, "fake: HTTP 500");

  await deliverDue({ now: Date.now() + 365 * 86_400_000 });
  assert.equal(provider.calls.length, 1, "the drain never picks up auth mail");
});

test("sendAuthEmail dedupes, and refuses mail that is not auth", async () => {
  const provider = fakeProvider();
  useEmailProvider(provider);
  const input = { kind: "password_changed", to: "d@example.test", subject: "Changed", text: "Your password changed.", dedupeKey: "k1" };
  assert.equal((await sendAuthEmail(input)).sent, true);
  assert.deepEqual(await sendAuthEmail(input), { sent: false, outboxId: null });
  assert.equal(provider.calls.length, 1);

  await assert.rejects(sendAuthEmail({ ...customerEmail(14) }), /not auth mail/);
});

test("with no provider an auth email fails cleanly", async () => {
  process.env.APP_ENV = "production";
  const result = await sendAuthEmail({ kind: "verify_email", to: "e@example.test", subject: "Verify", text: "https://x/verify/abc" });
  assert.equal(result.sent, false);
  const row = await rowById(result.outboxId);
  assert.equal(row.status, "failed");
  assert.equal(row.lastError, "no email provider is configured");
  assert.equal(row.bodyText, AUTH_BODY_PLACEHOLDER);
});

/* ─────────────────────────────────────────────────────────────── retention ── */

test("purgeSentBodies replaces old sent and dead bodies, and nothing else", async () => {
  const day = 86_400_000;
  const now = 1_800_000_000_000;
  const base = { category: "transactional", toAddress: "x@example.test", subject: "s", createdAt: now - 200 * day, updatedAt: now - 200 * day };
  const inserted = await db
    .insert(emailOutbox)
    .values([
      { ...base, kind: "order_confirmation", bodyText: "old sent", status: "sent", sentAt: now - 91 * day },
      { ...base, kind: "order_confirmation", bodyText: "new sent", status: "sent", sentAt: now - 89 * day },
      { ...base, kind: "order_confirmation", bodyText: "old dead", status: "dead", updatedAt: now - 120 * day },
      { ...base, kind: "order_confirmation", bodyText: "old queued", status: "queued" },
      { ...base, kind: "order_confirmation", bodyText: "old failed", status: "failed" },
      { ...base, kind: "password_reset", category: "auth", bodyText: AUTH_BODY_PLACEHOLDER, status: "sent", sentAt: now - 200 * day },
    ])
    .returning({ id: emailOutbox.id });
  assert.equal(inserted.length, 6);

  assert.equal(await purgeSentBodies({ olderThanDays: 90, now }), 2);
  const bodies = (await allRows()).map((row) => row.bodyText);
  assert.deepEqual(bodies, [
    PURGED_BODY_PLACEHOLDER,
    "new sent",
    PURGED_BODY_PLACEHOLDER,
    "old queued",
    "old failed",
    AUTH_BODY_PLACEHOLDER,
  ]);
  // Idempotent: a second run changes nothing.
  assert.equal(await purgeSentBodies({ olderThanDays: 90, now }), 0);
  await assert.rejects(purgeSentBodies({ olderThanDays: 0 }), /positive/);
});

test("eraseEmailsTo removes a closed account's bodies and address and cancels unsent mail", async () => {
  globalThis.__outsideRequest = true;
  const provider = fakeProvider();
  useEmailProvider(provider);
  const sentId = await queueEmail({ ...customerEmail(15), to: "Gone@Example.test" });
  await deliverDue();
  const queuedId = await queueEmail({ ...customerEmail(16), to: "gone@example.test" });
  const otherId = await queueEmail(customerEmail(17));

  assert.equal(await eraseEmailsTo("gone@example.test"), 2);

  const sent = await rowById(sentId);
  assert.equal(sent.status, "sent");
  assert.equal(sent.toAddress, "[erased]");
  assert.equal(sent.bodyText, ERASED_BODY_PLACEHOLDER);
  const queued = await rowById(queuedId);
  assert.equal(queued.status, "dead");
  assert.equal(queued.bodyText, ERASED_BODY_PLACEHOLDER);
  assert.equal((await rowById(otherId)).bodyText, "Body for order 17.");

  await deliverDue();
  assert.ok(!provider.calls.some((call) => call.outboxId === queuedId), "cancelled mail is never sent");
});

/* ───────────────────────────────── mail the recipient can turn off (P-062) ── */

const { recordConsent, UNSUBSCRIBE_WORDING } = await import("@/lib/compliance/consent");
const { commercialFooter } = await import("@/lib/compliance/commercial");
const { unsubscribeUrl } = await import("@/lib/compliance/unsubscribe");

const LINK_ENV = { APP_ENCRYPTION_KEY: "ef".repeat(32), SITE_ORIGIN: "https://shop.example.test" };

/** Runs `fn` with unsubscribe links available, restoring the environment after. */
async function withLinks(fn, env = LINK_ENV) {
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await db.execute(sql`truncate table consent_events restart identity cascade`);
  }
}

/** A swap reminder as the job builds it: the footer carries this address's unsubscribe link. */
function reminder(to, extra = {}) {
  return {
    kind: "storage_reminder",
    to,
    subject: "Your swap window opens soon",
    text: `Hello,\n\nYour tires are in the rack.\n\n${commercialFooter(to, "service_reminders")}`,
    relatedRef: "STG-2026-0001",
    ...extra,
  };
}

test("a swap reminder goes out with RFC 8058 one-click headers for its own recipient", () =>
  withLinks(async () => {
    globalThis.__outsideRequest = true;
    const provider = fakeProvider();
    useEmailProvider(provider);
    await queueEmail(reminder("stored@example.test"));
    assert.deepEqual(await deliverDue(), { claimed: 1, sent: 1, failed: 0, dead: 0 });
    const [call] = provider.calls;
    assert.equal(call.headers["List-Unsubscribe"], `<${unsubscribeUrl("stored@example.test", "service_reminders")}/one-click>`);
    assert.equal(call.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");

    // Mail that is not opt-out mail carries no such headers.
    await queueEmail(customerEmail(30));
    await deliverDue();
    assert.equal(provider.calls[1].headers, undefined);
  }));

test("an unsubscribe made after the reminder was queued cancels it at send time: never sent, nobody alerted", () =>
  withLinks(async () => {
    globalThis.__outsideRequest = true;
    const provider = fakeProvider();
    useEmailProvider(provider);
    const id = await queueEmail(reminder("Changed.Mind@example.test"));
    await recordConsent({
      userId: null,
      email: "changed.mind@example.test",
      kind: "service_reminders",
      action: "withdrawn",
      source: "unsubscribe_link",
      wording: UNSUBSCRIBE_WORDING.service_reminders,
    });

    assert.deepEqual(await deliverDue(), { claimed: 1, sent: 0, failed: 0, dead: 0, cancelled: 1 });
    assert.equal(provider.calls.length, 0, "the provider never saw it");
    const row = await rowById(id);
    assert.equal(row.status, "dead");
    assert.match(row.lastError, /^cancelled: the recipient turned these emails off/);
    assert.equal((await allRows()).length, 1, "no 'could not be delivered' alert to the shop");

    // And the drain never picks it up again.
    assert.deepEqual(await deliverDue(), { claimed: 0, sent: 0, failed: 0, dead: 0 });
  }));

test("the after() kick applies the same check", () =>
  withLinks(async () => {
    const provider = fakeProvider();
    useEmailProvider(provider);
    await queueEmail(reminder("kick@example.test"));
    await recordConsent({ userId: null, email: "kick@example.test", kind: "service_reminders", action: "withdrawn", source: "staff", wording: "test" });
    for (const callback of afterCallbacks().splice(0)) await callback();
    assert.equal(provider.calls.length, 0);
    assert.equal((await allRows())[0].status, "dead");
  }));

test("a reminder whose body lacks the recipient's unsubscribe link is refused for good, and the shop is told", () =>
  withLinks(async () => {
    globalThis.__outsideRequest = true;
    const provider = fakeProvider();
    useEmailProvider(provider);
    const id = await queueEmail(reminder("nofooter@example.test", { text: "Your tires are ready. Call us." }));
    const report = await deliverDue();
    assert.equal(report.dead, 1);
    assert.ok(!provider.calls.some((call) => call.outboxId === id), "the reminder itself never reached the provider");
    assert.match((await rowById(id)).lastError, /does not carry this recipient's unsubscribe link/);
    assert.ok((await allRows()).some((row) => row.kind === "integration_alert"), "a person is told to ring the customer");
  }));

test("with no link key at send time a reminder is held on the backoff, not sent without its headers", () =>
  withLinks(async () => {
    globalThis.__outsideRequest = true;
    const provider = fakeProvider();
    useEmailProvider(provider);
    // Queued while links worked...
    process.env.APP_ENCRYPTION_KEY = LINK_ENV.APP_ENCRYPTION_KEY;
    const id = await queueEmail(reminder("held@example.test"));
    // ...and the key is gone by the time it is sent.
    delete process.env.APP_ENCRYPTION_KEY;
    assert.deepEqual(await deliverDue(), { claimed: 1, sent: 0, failed: 1, dead: 0 });
    assert.equal(provider.calls.length, 0);
    const row = await rowById(id);
    assert.equal(row.status, "failed");
    assert.ok(row.nextAttemptAt > Date.now());
    assert.match(row.lastError, /unsubscribe links cannot be made/);
  }, { ...LINK_ENV }));
