/**
 * The three non-Kaissa jobs, against a real (in-memory) Postgres:
 * retention (P-058), storage swap reminders, and the email drain.
 *
 *   node --test src/lib/jobs/__tests__/jobs.test.mjs
 *
 * Retention is tested for what it must NOT delete as much as for what it
 * must: orders, payments and the audit trail are the shop's books, and a
 * retention job that touched them would be a worse defect than none.
 */

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import "../../../test/setup.mjs";
import {
  createUser,
  rowOf,
  rowsOf,
  seedCart,
  seedOrder,
  seedPayment,
  seedProduct,
  seedStorageContract,
  setupTestDatabase,
  withEnv,
} from "../../../test/index.mjs";

setupTestDatabase();

const { eq } = await import("drizzle-orm");
const {
  db,
  authTokens,
  cartLines,
  carts,
  chatConversations,
  chatMessages,
  emailOutbox,
  jobRuns,
  kaissaSyncRuns,
  orders,
  payments,
  rateLimits,
  sessions,
  storageContracts,
  users,
} = await import("@/db");
const { runRetention, retentionJob } = await import("@/lib/jobs/retention");
const { retentionPolicy, retentionPolicyProblems } = await import("@/lib/jobs/retention-policy");
const { sendStorageReminders, REMIND_DAYS_AHEAD } = await import("@/lib/jobs/storage-reminders");
const { recordConsent, UNSUBSCRIBE_WORDING } = await import("@/lib/compliance/consent");
const { senderIdentification } = await import("@/lib/compliance/commercial");
const { unsubscribeUrl } = await import("@/lib/compliance/unsubscribe");
const { emailDeliverJob } = await import("@/lib/jobs/email");
const { queueEmail, useEmailProvider } = await import("@/lib/email/outbox");

const DAY = 86_400_000;
const NOW = Date.now();

afterEach(() => {
  useEmailProvider(null);
});

/* ────────────────────────────────────────────────────────────────────────────
   Retention policy
   ──────────────────────────────────────────────────────────────────────────*/

test("the policy's launch defaults, and the two periods the environment may tune", async () => {
  const policy = retentionPolicy();
  assert.equal(policy.chatDays, 90);
  assert.equal(policy.emailBodyDays, 90);
  assert.equal(policy.authTokenDays, 7);
  assert.equal(policy.sessionGraceDays, 0);
  assert.equal(policy.cartAbandonAfterDays, 90);
  assert.equal(policy.checkoutClaimStaleMs, 15 * 60_000);

  await withEnv({ CHAT_RETENTION_DAYS: "30", EMAIL_BODY_RETENTION_DAYS: "45" }, () => {
    assert.equal(retentionPolicy().chatDays, 30);
    assert.equal(retentionPolicy().emailBodyDays, 45);
    assert.deepEqual(retentionPolicyProblems(), []);
  });
  // A nonsense value falls back to the default and is reported, never used.
  await withEnv({ CHAT_RETENTION_DAYS: "0", EMAIL_BODY_RETENTION_DAYS: "forever" }, () => {
    assert.equal(retentionPolicy().chatDays, 90);
    assert.equal(retentionPolicy().emailBodyDays, 90);
    assert.equal(retentionPolicyProblems().length, 2);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Retention
   ──────────────────────────────────────────────────────────────────────────*/

async function chat(lastMessageAt) {
  const [conversation] = await db
    .insert(chatConversations)
    .values({
      token: `chat-${lastMessageAt}-${Math.random()}`,
      provider: "scripted",
      startedAt: lastMessageAt,
      lastMessageAt,
      messageCount: 1,
    })
    .returning({ id: chatConversations.id });
  await db.insert(chatMessages).values({ conversationId: conversation.id, role: "user", content: "my plate is ABC 123" });
  return conversation.id;
}

async function token(userId, { expiresAt, usedAt = null }) {
  const [row] = await db
    .insert(authTokens)
    .values({ userId, purpose: "password_reset", tokenHash: `h-${Math.random()}`, expiresAt, usedAt })
    .returning({ id: authTokens.id });
  return row.id;
}

async function session(userId, expiresAt) {
  const [row] = await db
    .insert(sessions)
    .values({ userId, tokenHash: `s-${Math.random()}`, expiresAt })
    .returning({ id: sessions.id });
  return row.id;
}

async function sentEmail(sentAt, overrides = {}) {
  const [row] = await db
    .insert(emailOutbox)
    .values({
      kind: "order_confirmation",
      category: "transactional",
      toAddress: "sarah@example.test",
      subject: "Your order",
      bodyText: "Sarah Brown, 12 Main St, 416-555-0134",
      status: "sent",
      sentAt,
      createdAt: sentAt,
      updatedAt: sentAt,
      ...overrides,
    })
    .returning({ id: emailOutbox.id });
  return row.id;
}

test("retention deletes and redacts exactly what the policy says, and nothing else", async () => {
  const user = await createUser({ password: null, emailVerifiedAt: Date.now() });
  const product = await seedProduct();

  // Chat: one past 90 days, one inside.
  const oldChat = await chat(NOW - 91 * DAY);
  const newChat = await chat(NOW - 89 * DAY);

  // Tokens: spent 8 days ago, expired 8 days ago, spent yesterday, live.
  const spentOld = await token(user.id, { expiresAt: NOW + DAY, usedAt: NOW - 8 * DAY });
  const expiredOld = await token(user.id, { expiresAt: NOW - 8 * DAY });
  const spentRecent = await token(user.id, { expiresAt: NOW + DAY, usedAt: NOW - DAY });
  const live = await token(user.id, { expiresAt: NOW + DAY });

  // Sessions: expired a minute ago, live.
  const expiredSession = await session(user.id, NOW - 60_000);
  const liveSession = await session(user.id, NOW + DAY);

  // Rate-limit windows: ended, open.
  await db.insert(rateLimits).values([
    { key: "login:ip:ended", count: 3, resetAt: NOW - 1000, updatedAt: NOW - 61_000 },
    { key: "login:ip:open", count: 3, resetAt: NOW + 60_000, updatedAt: NOW },
  ]);

  // Email: a body sent 91 days ago goes, one sent last week stays, a queued one is never touched.
  const oldBody = await sentEmail(NOW - 91 * DAY);
  const newBody = await sentEmail(NOW - 7 * DAY);
  const queued = await sentEmail(NOW - 200 * DAY, { status: "queued", sentAt: null });

  // Carts: idle 91 days (active -> abandoned), abandoned long ago (deleted), recent.
  const idle = await seedCart({
    lines: [{ product, updatedAt: NOW - 91 * DAY }],
    cookie: false,
    updatedAt: NOW - 91 * DAY,
  });
  const longAbandoned = await seedCart({
    lines: [{ product }],
    cookie: false,
    status: "abandoned",
    updatedAt: NOW - 91 * DAY,
  });
  const fresh = await seedCart({ lines: [{ product }], cookie: false, updatedAt: NOW - DAY });

  // The books: an old paid order with a payment. Never touched, however old.
  const order = await seedOrder({
    lines: [{ product }],
    status: "fulfilled",
    paymentStatus: "paid",
    placedAt: NOW - 3000 * DAY,
    createdAt: NOW - 3000 * DAY,
    updatedAt: NOW - 3000 * DAY,
  });
  await seedPayment({ orderId: order.id, state: "captured", amountCents: order.row.totalCents });

  // Heartbeats: a 31-day-old run goes, yesterday's stays, a running lease is never touched.
  await db.insert(jobRuns).values([
    { name: "email-deliver", status: "ok", startedAt: NOW - 31 * DAY },
    { name: "email-deliver", status: "ok", startedAt: NOW - DAY },
    { name: "retention", status: "running", startedAt: NOW - 400 * DAY },
  ]);
  await db.insert(kaissaSyncRuns).values([
    { kind: "catalog_full", status: "ok", startedAt: NOW - 181 * DAY },
    { kind: "catalog_full", status: "ok", startedAt: NOW - DAY },
  ]);

  const report = await runRetention({ now: NOW });

  assert.deepEqual(report.failedSteps, []);
  assert.deepEqual(report.skippedSteps, []);

  // Chat, with its messages.
  assert.equal(report.chatConversationsDeleted, 1);
  assert.equal(await rowOf(chatConversations, oldChat), undefined);
  assert.ok(await rowOf(chatConversations, newChat));
  const messages = await rowsOf(chatMessages);
  assert.deepEqual(
    messages.map((message) => message.conversationId),
    [newChat],
  );

  // Tokens.
  assert.equal(report.authTokensDeleted, 2);
  assert.equal(await rowOf(authTokens, spentOld), undefined);
  assert.equal(await rowOf(authTokens, expiredOld), undefined);
  assert.ok(await rowOf(authTokens, spentRecent));
  assert.ok(await rowOf(authTokens, live));

  // Sessions.
  assert.equal(report.sessionsDeleted, 1);
  assert.equal(await rowOf(sessions, expiredSession), undefined);
  assert.ok(await rowOf(sessions, liveSession));

  // Rate limits.
  assert.equal(report.rateLimitsDeleted, 1);
  assert.deepEqual(
    (await rowsOf(rateLimits)).map((row) => row.key),
    ["login:ip:open"],
  );

  // Email bodies: redacted, the row kept as the record that it went.
  assert.equal(report.emailBodiesPurged, 1);
  const purged = await rowOf(emailOutbox, oldBody);
  assert.doesNotMatch(purged.bodyText, /Sarah|Main St|416/);
  assert.equal(purged.toAddress, "sarah@example.test");
  assert.match((await rowOf(emailOutbox, newBody)).bodyText, /Sarah/);
  assert.match((await rowOf(emailOutbox, queued)).bodyText, /Sarah/);

  // Carts.
  assert.equal(report.cartsAbandoned, 1);
  assert.equal((await rowOf(carts, idle.cartId)).status, "abandoned");
  assert.equal(report.cartsDeleted, 1);
  assert.equal(await rowOf(carts, longAbandoned.cartId), undefined);
  assert.equal((await rowOf(carts, fresh.cartId)).status, "active");
  const remainingLines = await rowsOf(cartLines);
  assert.equal(
    remainingLines.some((line) => line.cartId === longAbandoned.cartId),
    false,
    "lines go with their cart",
  );

  // The books are untouched.
  assert.ok(await rowOf(orders, order.id));
  assert.equal((await rowsOf(payments)).length, 1);

  // Heartbeats.
  assert.equal(report.jobRunsDeleted, 1);
  assert.deepEqual(
    (await rowsOf(jobRuns)).map((row) => [row.name, row.status]),
    [
      ["email-deliver", "ok"],
      ["retention", "running"],
    ],
  );
  assert.equal(report.syncRunsDeleted, 1);

  // Running it again deletes nothing twice.
  const again = await runRetention({ now: NOW });
  const { failedSteps, skippedSteps, ...counts } = again;
  assert.ok(Object.values(counts).every((count) => count === 0), JSON.stringify(counts));
  assert.deepEqual(failedSteps, []);
  assert.deepEqual(skippedSteps, []);
});

test("a cart abandoned by the job is deleted 90 days after that, not before", async () => {
  const product = await seedProduct();
  const cart = await seedCart({
    lines: [{ product, updatedAt: NOW - 91 * DAY }],
    cookie: false,
    updatedAt: NOW - 91 * DAY,
  });
  await runRetention({ now: NOW });
  assert.equal((await rowOf(carts, cart.cartId)).status, "abandoned");
  await runRetention({ now: NOW + 89 * DAY });
  assert.ok(await rowOf(carts, cart.cartId));
  await runRetention({ now: NOW + 91 * DAY });
  assert.equal(await rowOf(carts, cart.cartId), undefined);
});

test("review: a cart whose lines were edited recently is not idle, however old the cart row", async () => {
  // Adding a tire or changing a quantity touches only cart_lines.updated_at
  // (the cart actions never bump carts.updated_at for a line edit).
  const product = await seedProduct();
  const edited = await seedCart({
    lines: [{ product, updatedAt: NOW - DAY }],
    cookie: false,
    createdAt: NOW - 120 * DAY,
    updatedAt: NOW - 120 * DAY,
  });
  // Old cart, old lines: still idle.
  const stale = await seedCart({
    lines: [{ product, updatedAt: NOW - 100 * DAY }],
    cookie: false,
    createdAt: NOW - 120 * DAY,
    updatedAt: NOW - 120 * DAY,
  });
  // An empty old cart has no lines to vouch for it: idle.
  const empty = await seedCart({ cookie: false, createdAt: NOW - 120 * DAY, updatedAt: NOW - 120 * DAY });

  const report = await runRetention({ now: NOW });
  assert.equal(report.cartsAbandoned, 2);
  assert.equal((await rowOf(carts, edited.cartId)).status, "active", "the shopper's live basket survives");
  assert.equal((await rowOf(carts, stale.cartId)).status, "abandoned");
  assert.equal((await rowOf(carts, empty.cartId)).status, "abandoned");
});

test("a checkout lock older than 15 minutes is released; a younger one is left to its checkout", async () => {
  const product = await seedProduct();
  const stuck = await seedCart({
    lines: [{ product }],
    cookie: false,
    status: "checking_out",
    checkoutClaimedAt: NOW - 16 * 60_000,
  });
  const working = await seedCart({
    lines: [{ product }],
    cookie: false,
    status: "checking_out",
    checkoutClaimedAt: NOW - 60_000,
  });
  // No claim time recorded (a checkout from before the column existed): judged by updatedAt.
  const legacy = await seedCart({
    lines: [{ product }],
    cookie: false,
    status: "checking_out",
    updatedAt: NOW - 20 * 60_000,
  });

  const report = await runRetention({ now: NOW });
  assert.equal(report.cartsReleased, 2);

  const released = await rowOf(carts, stuck.cartId);
  assert.equal(released.status, "active");
  assert.equal(released.checkoutClaimedAt, null);
  assert.equal((await rowOf(carts, legacy.cartId)).status, "active");
  assert.equal((await rowOf(carts, working.cartId)).status, "checking_out");
  // The customer's basket comes back whole.
  assert.equal((await rowsOf(cartLines)).filter((line) => line.cartId === stuck.cartId).length, 1);
});

test("a stale checkout lock whose order was made is finished as converted, never offered again", async () => {
  const product = await seedProduct();
  const order = await seedOrder({ lines: [{ product }] });
  const made = await seedCart({
    lines: [{ product }],
    cookie: false,
    status: "checking_out",
    checkoutClaimedAt: NOW - 16 * 60_000,
    convertedOrderId: order.id,
  });
  const cancelledOrder = await seedOrder({ lines: [{ product }], status: "cancelled" });
  const failed = await seedCart({
    lines: [{ product }],
    cookie: false,
    status: "checking_out",
    checkoutClaimedAt: NOW - 16 * 60_000,
    convertedOrderId: cancelledOrder.id,
  });

  const report = await runRetention({ now: NOW });
  assert.equal(report.cartsConvertedOnRelease, 1);
  assert.equal(report.cartsReleased, 1);
  assert.equal((await rowOf(carts, made.cartId)).status, "converted");
  const back = await rowOf(carts, failed.cartId);
  assert.equal(back.status, "active");
  assert.equal(back.convertedOrderId, null);
});

test("steps past the deadline are reported as not reached, and the run is failed", async () => {
  const report = await runRetention({ now: NOW, deadline: Date.now() - 1 });
  assert.equal(report.skippedSteps.length, 9);
  const result = await retentionJob({ deadline: Date.now() - 1 });
  assert.equal(result.status, "failed");
  assert.match(result.detail, /not reached/);
});

test("the retention job's summary is counts only", async () => {
  await chat(NOW - 100 * DAY);
  const result = await retentionJob({ deadline: Number.POSITIVE_INFINITY });
  assert.equal(result.status, "ok");
  assert.match(result.detail, /chatConversationsDeleted 1/);
  assert.equal(result.data.chatConversationsDeleted, 1);
  assert.equal(result.data.failedSteps, 0);
});

/* ────────────────────────────────────────────────────────────────────────────
   Storage swap reminders
   ──────────────────────────────────────────────────────────────────────────*/

async function contract({ optIn = true, deletedAt = null, ...overrides } = {}) {
  const user = await createUser({ password: null, marketingOptIn: optIn, deletedAt, name: "Sarah Brown", emailVerifiedAt: Date.now() });
  const row = await seedStorageContract({
    userId: user.id,
    endsAt: NOW + 10 * DAY,
    tireDescription: "225/65R17 winter on steel wheels",
    ...overrides,
  });
  return { user, row };
}

const reminders = async () => (await rowsOf(emailOutbox)).filter((email) => email.kind === "storage_reminder");

/* Every reminder carries a working unsubscribe link (CASL), which needs the
   link key and the site's origin. A live deployment refuses to boot without
   them; the tests that expect a reminder to go out supply both. */
const LINKS = { APP_ENCRYPTION_KEY: "ab".repeat(32), SITE_ORIGIN: "https://shop.example.test" };
const linked = (fn) => withEnv(LINKS, fn);

test("a live contract whose window opens within 14 days gets one reminder, stamped in the same step", () => linked(async () => {
  const { user, row } = await contract();
  const report = await sendStorageReminders({ now: NOW });
  assert.equal(report.sent, 1);

  const [email] = await reminders();
  assert.equal(email.toAddress, user.email);
  assert.equal(email.category, "transactional");
  assert.equal(email.relatedRef, row.reference);
  assert.match(email.dedupeKey, new RegExp(`^storage_reminder:${row.id}:winter-\\d{4}$`));
  assert.match(email.bodyText, /Hello Sarah,/);
  assert.match(email.bodyText, new RegExp(row.reference));
  // CASL footer (replaces the old "untick that option in your account profile"): this address's
  // own no-login unsubscribe link, and the sender's name, mailing address, phone and email.
  assert.ok(email.bodyText.includes(`Stop these reminders: ${unsubscribeUrl(user.email, "service_reminders")}`));
  assert.ok(email.bodyText.includes(senderIdentification()));
  assert.doesNotMatch(email.bodyText, /untick/);
  // Factual only: no offer, no price.
  assert.doesNotMatch(email.bodyText, /\$|% off|discount|sale/i);

  assert.equal((await rowOf(storageContracts, row.id)).reminderSentAt, NOW);

  // The next day's run sends nothing.
  const again = await sendStorageReminders({ now: NOW + DAY });
  assert.equal(again.due, 0);
  assert.equal((await reminders()).length, 1);
}));

test("an address that unsubscribed gets no reminder, whatever the account flag says, and the stale flag is cleared", () => linked(async () => {
  const { user, row } = await contract();
  // The link in an earlier email, used before the flag caught up (a guest-era row has no user id).
  await recordConsent({
    userId: null,
    email: user.email.toUpperCase(),
    kind: "service_reminders",
    action: "withdrawn",
    source: "unsubscribe_link",
    wording: UNSUBSCRIBE_WORDING.service_reminders,
  });
  const report = await sendStorageReminders({ now: NOW });
  assert.deepEqual({ due: report.due, sent: report.sent, optedOut: report.optedOut, failed: report.failed }, { due: 1, sent: 0, optedOut: 1, failed: 0 });
  assert.equal((await reminders()).length, 0);
  assert.equal((await rowOf(storageContracts, row.id)).reminderSentAt, null, "not stamped: nothing was sent");
  const [account] = (await rowsOf(users)).filter((candidate) => candidate.id === user.id);
  assert.equal(account.marketingOptIn, false, "the cache now agrees with the evidence");

  // So the next run does not even look at it.
  assert.equal((await sendStorageReminders({ now: NOW + DAY })).due, 0);
}));

test("a later re-grant restarts the reminder", () => linked(async () => {
  const { user } = await contract();
  const event = { userId: user.id, email: user.email, kind: "service_reminders", source: "account", wording: UNSUBSCRIBE_WORDING.service_reminders };
  await recordConsent({ ...event, action: "withdrawn" });
  await recordConsent({ ...event, action: "granted", wording: "ticked again (test)" });
  assert.equal((await sendStorageReminders({ now: NOW })).sent, 1);
}));

test("without unsubscribe links (no key) nothing is sent and nothing is stamped; the run says it failed", async () => {
  await withEnv({ APP_ENCRYPTION_KEY: undefined, SITE_ORIGIN: LINKS.SITE_ORIGIN }, async () => {
    const { row } = await contract();
    const report = await sendStorageReminders({ now: NOW });
    assert.equal(report.sent, 0);
    assert.equal(report.failed, 1);
    assert.equal((await reminders()).length, 0);
    assert.equal((await rowOf(storageContracts, row.id)).reminderSentAt, null, "tried again once the key is set");
  });
});

test("two runs at once send one reminder between them", () => linked(async () => {
  await contract();
  const [first, second] = await Promise.all([sendStorageReminders({ now: NOW }), sendStorageReminders({ now: NOW })]);
  assert.equal(first.sent + second.sent, 1);
  assert.equal((await reminders()).length, 1);
}));

test("no reminder: not asked for, closed account, too far off, long past, no tires in the rack, already reminded", async () => {
  await contract({ optIn: false });
  await contract({ deletedAt: NOW - DAY });
  await contract({ endsAt: NOW + (REMIND_DAYS_AHEAD + 1) * DAY });
  await contract({ endsAt: NOW - 8 * DAY });
  await contract({ status: "awaiting_dropoff" });
  await contract({ status: "completed" });
  await contract({ reminderSentAt: NOW - DAY });

  const report = await sendStorageReminders({ now: NOW });
  assert.equal(report.due, 0);
  assert.equal((await reminders()).length, 0);
});

test("a window that opened a few days ago is still reminded: a job that missed days skips no season", () => linked(async () => {
  await contract({ endsAt: NOW - 3 * DAY, status: "ready_for_swap" });
  const report = await sendStorageReminders({ now: NOW });
  assert.equal(report.sent, 1);
  assert.match((await reminders())[0].bodyText, /is open now/);
}));

test("a contract staff already reminded by phone (the admin's stamp) is left alone", async () => {
  const { row } = await contract();
  await db.update(storageContracts).set({ reminderSentAt: NOW - 1000 }).where(eq(storageContracts.id, row.id));
  const report = await sendStorageReminders({ now: NOW });
  assert.equal(report.due, 0);
  assert.equal((await reminders()).length, 0);
});

test("stops taking contracts at its deadline", async () => {
  await contract();
  const report = await sendStorageReminders({ now: NOW, deadline: Date.now() - 1 });
  assert.equal(report.stoppedEarly, true);
  assert.equal(report.sent, 0);
  assert.equal((await rowsOf(storageContracts))[0].reminderSentAt, null);
});

/* ────────────────────────────────────────────────────────────────────────────
   The email drain
   ──────────────────────────────────────────────────────────────────────────*/

test("the drain job delivers what is due and reports counts", async () => {
  const handed = [];
  useEmailProvider({
    name: "fake",
    async send(email) {
      handed.push(email.outboxId);
      return { ok: true, messageId: `m-${email.outboxId}` };
    },
  });
  await queueEmail({ kind: "integration_alert", to: "shop@example.test", subject: "s", text: "t" });
  await queueEmail({ kind: "integration_alert", to: "shop@example.test", subject: "s2", text: "t2" });

  const result = await emailDeliverJob();
  assert.equal(result.status, undefined, "ok by default");
  assert.equal(result.data.sent, 2);
  assert.equal(result.data.setupRejected, false);
  assert.equal(handed.length, 2);
});

test("a provider refusing the shop's sender setup fails the run loudly and holds the mail", async () => {
  useEmailProvider({
    name: "fake",
    async send() {
      return { ok: false, permanent: false, setup: true, error: "fake: sender not verified" };
    },
  });
  await queueEmail({ kind: "integration_alert", to: "shop@example.test", subject: "s", text: "t" });

  const errors = [];
  const realError = console.error;
  console.error = (...args) => errors.push(args.map(String).join(" "));
  let result;
  try {
    result = await emailDeliverJob();
  } finally {
    console.error = realError;
  }
  assert.equal(result.status, "failed");
  assert.equal(result.data.setupRejected, true);
  assert.match(result.detail, /mail is held/);
  assert.ok(
    errors.some((line) => line.includes("email.provider_setup_rejected")),
    "logged at ERROR under email.provider_setup_rejected",
  );
  const [row] = await rowsOf(emailOutbox);
  assert.notEqual(row.status, "sent");
  assert.notEqual(row.status, "dead");
});
