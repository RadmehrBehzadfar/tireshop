/**
 * The demo is explicit, and its mailbox exists only in a demo.
 *
 * src/lib/platform/demo-mode.ts decides whether a deployment is a demo, and
 * src/lib/email/demo-inbox.ts keeps auth mail bodies (reset and sign-up links)
 * so /demo/inbox can show them. Both are only safe because a production
 * deployment can never be mistaken for a demo; that is what these pin down.
 */

import "../../../test/setup.mjs";

import assert from "node:assert/strict";
import { test } from "node:test";

import { setupTestDatabase } from "../../../test/index.mjs";
import { withEnv } from "../../../test/env.mjs";

setupTestDatabase();

const { demoKind } = await import("../demo-mode.ts");
const { db, emailOutbox } = await import("@/db");
const { sendAuthEmail, useEmailProvider } = await import("@/lib/email/outbox");
const { demoInbox, keepsAuthBodies, DEMO_INBOX_PROVIDER } = await import("@/lib/email/demo-inbox");
const { emailProvider } = await import("@/lib/email/providers");

test("a demo has to be declared, and a database URL never makes a stray DEMO_MODE=1 a demo", () => {
  assert.equal(demoKind({ DEMO_MODE: "1" }), "memory");
  assert.equal(demoKind({ DEMO_MODE: "shared", DATABASE_URL: "postgres://u:p@db.example/x" }), "shared");
  assert.equal(demoKind({ DEMO_MODE: "1", DATABASE_URL: "postgres://u:p@db.example/x" }), null, "production with a leftover flag");
  assert.equal(demoKind({ DEMO_MODE: "shared" }), null, "shared needs its database");
  assert.equal(demoKind({ DEMO_MODE: "true", DATABASE_URL: "postgres://u:p@db.example/x" }), null);
  assert.equal(demoKind({ DEMO_MODE: " shared ", DATABASE_URL: " postgres://u:p@db.example/x " }), "shared");
  assert.equal(demoKind({}), null);
});

const RESET = {
  kind: "password_reset",
  to: "visitor@example.test",
  subject: "Reset your password",
  text: "Choose a new password: http://localhost:3000/reset/tok_abc123",
};

test("outside a demo an auth email's link is never stored, and the inbox shows nothing", async () => {
  await withEnv({ DEMO_MODE: undefined, EMAIL_PROVIDER: "log" }, async () => {
    assert.equal(keepsAuthBodies(), false);
    const result = await sendAuthEmail({ ...RESET, dedupeKey: "reset:1" });
    assert.equal(result.sent, true);
    const [row] = await db.select().from(emailOutbox);
    assert.doesNotMatch(row.bodyText, /reset\/tok_/);
    assert.deepEqual(await demoInbox(RESET.to), []);
  });
});

test("in a demo the same email keeps its link and the inbox shows it, case-insensitively", async () => {
  await withEnv({ DEMO_MODE: "1", EMAIL_PROVIDER: undefined }, async () => {
    assert.equal(keepsAuthBodies(), true);
    assert.equal(emailProvider()?.name, DEMO_INBOX_PROVIDER, "no provider set: the demo inbox delivers");
    const result = await sendAuthEmail({ ...RESET, dedupeKey: "reset:2" });
    assert.equal(result.sent, true);
    const mail = await demoInbox("Visitor@Example.TEST");
    assert.equal(mail.length, 1);
    assert.match(mail[0].body, /reset\/tok_abc123/);
    assert.equal(mail[0].status, "sent");
  });
});

test("a demo with a real provider configured still uses it", async () => {
  await withEnv({ DEMO_MODE: "1", EMAIL_PROVIDER: "log" }, async () => {
    assert.equal(emailProvider()?.name, "log");
  });
});

test("a test provider override still wins over everything", async () => {
  const sent = [];
  useEmailProvider({ name: "fake", send: (email) => (sent.push(email), Promise.resolve({ ok: true, messageId: "x" })) });
  try {
    await withEnv({ DEMO_MODE: "1", EMAIL_PROVIDER: undefined }, async () => {
      assert.equal(emailProvider()?.name, "fake");
    });
  } finally {
    useEmailProvider(null);
  }
});

const { isStampedDemoDatabase, stampDemoDatabase } = await import("@/lib/platform/demo-database");

test("only a database the demo seed stamped counts as a demo database", async () => {
  assert.equal(await isStampedDemoDatabase(db), false, "a fresh database is not a demo");
  await stampDemoDatabase(db);
  assert.equal(await isStampedDemoDatabase(db), true);
  await db.execute((await import("drizzle-orm")).sql`comment on table "users" is 'something else'`);
  assert.equal(await isStampedDemoDatabase(db), false, "any other comment is not the stamp");
});
