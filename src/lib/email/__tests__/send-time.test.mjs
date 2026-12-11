/**
 * The outbox's send-time behaviour around opt-out mail and stored auth
 * bodies, against the shared harness (src/test), with the health report and
 * the storage rack in the picture. Review XU follow-ups 3, 4 and 5.
 *
 *   node --test src/lib/email/__tests__/send-time.test.mjs
 *
 *   3  a reminder cancelled at send time (the customer unsubscribed after it
 *      was queued) does not turn the health check red, does not leave the
 *      contract saying "reminded", and does not use up the season's reminder
 *   4  in a demo, where auth bodies (reset links) are kept for /demo/inbox,
 *      closure, eraseEmailsTo and the retention purge still remove them
 *   5  the unsubscribe check survives a change of SITE_ORIGIN, and a bad
 *      recipient is refused as such, not blamed on a missing key
 */

import "../../../test/setup.mjs";

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { createUser, rowOf, rowsOf, seedOrder, seedStorageContract, setupTestDatabase, withEnv } from "../../../test/index.mjs";

setupTestDatabase();

const { db, emailOutbox, storageContracts } = await import("@/db");
// Aliased: eslint's hooks rule reads any `use*()` call as a React hook.
const { deliverDue, eraseEmailsTo, purgeSentBodies, queueEmail, sendAuthEmail, useEmailProvider: installProvider, AUTH_BODY_PLACEHOLDER } =
  await import("@/lib/email/outbox");
const { sendStorageReminders } = await import("@/lib/jobs/storage-reminders");
const { recordConsent, SERVICE_REMINDER_WORDING_V1 } = await import("@/lib/compliance/consent");
const { commercialFooter } = await import("@/lib/compliance/commercial");
const { unsubscribe, unsubscribeToken } = await import("@/lib/compliance/unsubscribe");
const { closeAccount } = await import("@/lib/account/closure");
const { deepHealth } = await import("@/app/api/health/checks");

const KEY = "ab".repeat(32);
const LINKS = { APP_ENCRYPTION_KEY: KEY, SITE_ORIGIN: "https://shop.example.test" };
const DAY = 86_400_000;

/** A provider that records what it was handed. */
function recorder() {
  const sent = [];
  installProvider({ name: "fake", send: async (message) => (sent.push(message), { ok: true, messageId: `m-${message.outboxId}` }) });
  return sent;
}

afterEach(() => {
  installProvider(null);
  globalThis.__outsideRequest = false;
});

/* ───────────────────────────────────────────── 3: a deliberate cancellation ── */

test("3: unsubscribing between queue and send cancels the reminder: health stays green, the rack forgets it, the season is not used up", () =>
  withEnv(LINKS, async () => {
    globalThis.__outsideRequest = true;
    const sent = recorder();
    const user = await createUser({ password: null, marketingOptIn: true, name: "Sam Rack", emailVerifiedAt: Date.now() });
    const contract = await seedStorageContract({ userId: user.id, endsAt: Date.now() + 10 * DAY });

    assert.equal((await sendStorageReminders({ now: Date.now() })).sent, 1);
    assert.notEqual((await rowOf(storageContracts, contract.id)).reminderSentAt, null);

    // The link in an older reminder, before the drain runs.
    assert.equal((await unsubscribe(unsubscribeToken(user.email, "service_reminders"))).ok, true);
    const drain = await deliverDue();
    assert.equal(drain.cancelled, 1);
    assert.equal(sent.length, 0);

    const [row] = await rowsOf(emailOutbox);
    assert.equal(row.status, "dead");
    assert.match(row.lastError, /^cancelled:/);
    assert.equal((await rowOf(storageContracts, contract.id)).reminderSentAt, null, "the rack no longer says they were reminded");

    const health = await deepHealth({ checkKaissa: false });
    assert.equal(health.email.dead, 0, "a deliberate cancellation is not a delivery failure");
    assert.ok(!health.failures.includes("email.dead"));

    // They turn reminders back on: the season's reminder was never sent, so it goes now.
    await recordConsent({ userId: user.id, email: user.email, kind: "service_reminders", action: "granted", source: "account", wording: SERVICE_REMINDER_WORDING_V1 });
    assert.equal((await sendStorageReminders({ now: Date.now() })).sent, 1);
    await deliverDue();
    assert.equal(sent.length, 1, "the fresh reminder was delivered");
    assert.equal(sent[0].to, user.email);
  }));

test("3: a reminder genuinely given up on still turns the health check red", () =>
  withEnv(LINKS, async () => {
    globalThis.__outsideRequest = true;
    installProvider({ name: "fake", send: async () => ({ ok: false, permanent: true, error: "fake: hard bounce" }) });
    await queueEmail({
      kind: "storage_reminder",
      to: "bounce@example.test",
      subject: "Your swap window",
      text: `Hello\n\n${commercialFooter("bounce@example.test", "service_reminders")}`,
      relatedRef: "STG-NONE",
    });
    await deliverDue();
    const health = await deepHealth({ checkKaissa: false });
    assert.equal(health.email.dead, 1);
    assert.ok(health.failures.includes("email.dead"));
  }));

/* ──────────────────────────────────────────── 4: auth bodies kept in a demo ── */

const DEMO = { DEMO_MODE: "1", DATABASE_URL: undefined };
const RESET = "Reset: https://shop.example.test/reset/SECRET-TOKEN-123";

test("4: in a demo a reset link is kept for the inbox, and eraseEmailsTo and the retention purge both remove it", () =>
  withEnv(DEMO, async () => {
    recorder();
    await sendAuthEmail({ kind: "password_reset", to: "closer@example.test", subject: "Reset", text: RESET, dedupeKey: "k-erase" });
    await sendAuthEmail({ kind: "password_reset", to: "keeper@example.test", subject: "Reset", text: RESET, dedupeKey: "k-purge" });
    const stored = await rowsOf(emailOutbox);
    assert.ok(stored.every((row) => row.bodyText === RESET), "the demo keeps the body (keepsAuthBodies)");

    await eraseEmailsTo("closer@example.test");
    await purgeSentBodies({ olderThanDays: 1, now: Date.now() + 10 * DAY });

    const rows = await rowsOf(emailOutbox);
    assert.ok(rows.every((row) => row.bodyText === AUTH_BODY_PLACEHOLDER), JSON.stringify(rows.map((row) => row.bodyText)));
    assert.ok(!JSON.stringify(rows).includes("SECRET-TOKEN-123"));
  }));

test("4: a failed auth send keeps its body in a demo too, and the purge takes it", () =>
  withEnv(DEMO, async () => {
    installProvider({ name: "fake", send: async () => ({ ok: false, permanent: false, error: "fake: down" }) });
    await sendAuthEmail({ kind: "password_reset", to: "late@example.test", subject: "Reset", text: RESET, dedupeKey: "k-failed" });
    assert.equal((await rowsOf(emailOutbox))[0].status, "failed");
    assert.equal(await purgeSentBodies({ olderThanDays: 1, now: Date.now() + 10 * DAY }), 1);
    assert.equal((await rowsOf(emailOutbox))[0].bodyText, AUTH_BODY_PLACEHOLDER);
  }));

test("4: account closure removes a demo-kept auth body from mail about the customer's orders, not just mail to them", () =>
  withEnv(DEMO, async () => {
    recorder();
    const customer = await createUser({ email: "demo.closer@example.test", password: null, emailVerifiedAt: Date.now() });
    const order = await seedOrder({ userId: customer.id, email: customer.email, status: "fulfilled" });
    await sendAuthEmail({ kind: "password_reset", to: customer.email, subject: "Reset", text: RESET, dedupeKey: "k-close" });
    // An auth row filed against the order (addressed to someone else), as the closure's order sweep finds it.
    await db.insert(emailOutbox).values({
      kind: "email_change",
      category: "auth",
      toAddress: "elsewhere@example.test",
      subject: "Confirm",
      bodyText: RESET,
      orderId: order.id,
      status: "sent",
      attempts: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    assert.equal((await closeAccount(customer.id)).ok, true);
    const rows = await rowsOf(emailOutbox);
    assert.ok(!JSON.stringify(rows).includes("SECRET-TOKEN-123"), JSON.stringify(rows.map((row) => [row.toAddress, row.bodyText])));
    for (const row of rows.filter((candidate) => candidate.category === "auth")) assert.equal(row.bodyText, AUTH_BODY_PLACEHOLDER);
  }));

test("4: outside a demo nothing changes: auth bodies are never stored in the first place", async () => {
  recorder();
  await sendAuthEmail({ kind: "password_reset", to: "live@example.test", subject: "Reset", text: RESET, dedupeKey: "k-live" });
  assert.equal((await rowsOf(emailOutbox))[0].bodyText, AUTH_BODY_PLACEHOLDER);
});

/* ───────────────────────────────────────── 5: the origin moves; bad addresses ── */

test("5: a reminder queued under the old origin goes out under the new one, with its link moved to the new origin", async () => {
  globalThis.__outsideRequest = true;
  const sent = recorder();
  await withEnv({ APP_ENCRYPTION_KEY: KEY, SITE_ORIGIN: "https://old-name.example" }, () =>
    queueEmail({
      kind: "storage_reminder",
      to: "rack@example.test",
      subject: "Your swap window opens soon",
      text: `Hello\n\n${commercialFooter("rack@example.test", "service_reminders")}`,
      relatedRef: "STG-2026-0009",
    }),
  );
  const report = await withEnv({ APP_ENCRYPTION_KEY: KEY, SITE_ORIGIN: "https://new-name.example" }, () => deliverDue());
  assert.equal(report.sent, 1);
  const token = await withEnv({ APP_ENCRYPTION_KEY: KEY }, () => unsubscribeToken("rack@example.test", "service_reminders"));
  assert.ok(sent[0].text.includes(`Stop these reminders: https://new-name.example/unsubscribe/${token}`), sent[0].text);
  assert.ok(!sent[0].text.includes("old-name.example"));
  assert.equal(sent[0].headers["List-Unsubscribe"], `<https://new-name.example/unsubscribe/${token}/one-click>`);
  assert.ok((await rowsOf(emailOutbox))[0].bodyText.includes("old-name.example"), "the stored record is what was queued");
});

test("5: a recipient that is not an address is refused as such, never reported as a missing key", () =>
  withEnv(LINKS, async () => {
    globalThis.__outsideRequest = true;
    recorder();
    const id = await queueEmail({ kind: "storage_reminder", to: "[erased]", subject: "Your swap window", text: "Hello", relatedRef: "STG-X" });
    const report = await deliverDue();
    assert.equal(report.dead, 1);
    const [row] = (await rowsOf(emailOutbox)).filter((candidate) => candidate.id === id);
    assert.equal(row.status, "dead");
    assert.equal(row.lastError, "refused: the recipient is not an email address");
  }));

test("5: a genuinely missing setting is named precisely, and the reminder waits for it", async () => {
  globalThis.__outsideRequest = true;
  recorder();
  const id = await withEnv(LINKS, () =>
    queueEmail({
      kind: "storage_reminder",
      to: "wait@example.test",
      subject: "Your swap window",
      text: `Hello\n\n${commercialFooter("wait@example.test", "service_reminders")}`,
      relatedRef: "STG-W",
    }),
  );
  // The key is gone by the time the drain runs (outside production a missing SITE_ORIGIN falls back to localhost).
  await withEnv({ APP_ENCRYPTION_KEY: undefined, SITE_ORIGIN: LINKS.SITE_ORIGIN }, () => deliverDue());
  const [row] = (await rowsOf(emailOutbox)).filter((candidate) => candidate.id === id);
  assert.equal(row.status, "failed");
  assert.equal(row.lastError, "held: unsubscribe links cannot be made (APP_ENCRYPTION_KEY is not set)");
  assert.ok(row.nextAttemptAt > Date.now(), "retried on the backoff once it is set");
});
