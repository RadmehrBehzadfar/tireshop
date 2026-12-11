/**
 * Helping a customer from the back office (P-027), and the record of who
 * looked (P-089), against the real migrated schema in PGlite.
 *
 *   - every action refuses anonymous and customer callers; the email change
 *     and the closure refuse staff too;
 *   - nothing here ever touches an owner or staff login: the reset link in
 *     particular is refused for staff and owner accounts;
 *   - a reset link goes to the address on file, shares the public form's cap,
 *     is never stored or shown, and works;
 *   - an email change sends a link to the NEW address and changes nothing
 *     until the customer confirms it with their password;
 *   - phone and note edits are validated and audited with what they replaced;
 *   - closing on the customer's behalf erases like the customer's own closure,
 *     refuses while tires are racked, and tells the old address;
 *   - reading a customer's details (what the customer page does) and the
 *     outbox records a staff-access row, and the page gets the consent trail.
 */

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import "../../../test/setup.mjs";
import {
  createUser,
  outcome,
  runAs,
  seedStorageContract,
  setupTestDatabase,
  signInAs,
  snapshotTables,
  withEnv,
} from "../../../test/index.mjs";
import { fakeMail, form, linkIn, tokenOf } from "../../auth/__tests__/helpers.mjs";

setupTestDatabase();

const { and, eq } = await import("drizzle-orm");
const { db, users, auditLog, emailOutbox, authTokens, chatConversations } = await import("@/db");
const {
  sendCustomerResetLinkAction,
  startCustomerEmailChangeAction,
  saveCustomerContactAction,
  closeCustomerAccountAction,
} = await import("@/lib/admin/customer-actions");
const { IDLE_ACTION_STATE: IDLE } = await import("@/lib/admin/types");
const { getCustomerDetail, listChatConversations, listCustomers, listOutbox } = await import("@/lib/admin/queries");
const { completePasswordReset } = await import("@/lib/auth/reset");
const { completeEmailChange } = await import("@/lib/auth/links");
const { AUTH_BODY_PLACEHOLDER } = await import("@/lib/email/kinds");
const { useEmailProvider: installProvider } = await import("@/lib/email/outbox");
const { recordStaffOptOutAction } = await import("@/lib/compliance/staff-actions");
const { STAFF_OPT_OUT_IDLE } = await import("@/lib/compliance/staff-opt-out-state");
const { VIEW_ACTION } = await import("@/lib/compliance/access-log");

afterEach(() => installProvider(null));

const enrolled = () => ({ totpEnabledAt: Date.now(), emailVerifiedAt: Date.now() });
const owner = (o = {}) => createUser({ role: "owner", password: null, ...enrolled(), ...o });
const staff = (o = {}) => createUser({ role: "staff", password: null, ...enrolled(), ...o });
const customer = (o = {}) => createUser({ emailVerifiedAt: Date.now(), ...o });

async function userRow(id) {
  const [row] = await db.select().from(users).where(eq(users.id, id));
  return row;
}

async function auditFor(entityId, action) {
  return db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.entity, "user"), eq(auditLog.entityId, entityId), eq(auditLog.action, action)));
}

/* ────────────────────────────────────────────────────────────────────────────
   Refusals
   ──────────────────────────────────────────────────────────────────────────*/

describe("who may help a customer", () => {
  test("anonymous and customer callers are refused everything; staff are refused the owner's two", async () => {
    await owner();
    const clerk = await staff();
    const target = await customer({ email: "target@example.test" });
    const other = await customer();
    await fakeMail();

    const everyone = [
      (s) => sendCustomerResetLinkAction(s, form({ userId: target.id })),
      (s) => saveCustomerContactAction(s, form({ userId: target.id, phone: "905-555-0199", notes: "x" })),
      (s) => startCustomerEmailChangeAction(s, form({ userId: target.id, email: "new@example.test" })),
      (s) => closeCustomerAccountAction(s, form({ userId: target.id, confirm: target.email })),
    ];
    const ownerOnly = everyone.slice(2);

    const tables = ["users", "audit_log", "auth_tokens", "email_outbox"];
    const browsers = { anonymous: null, customer: await signInAs(other), staff: await signInAs(clerk) };
    const before = await snapshotTables(tables);

    for (const call of everyone) {
      const anon = await outcome(() => runAs(browsers.anonymous, () => call(IDLE)));
      assert.match(anon.redirect ?? "", /^\/login/);
      const shopper = await outcome(() => runAs(browsers.customer, () => call(IDLE)));
      assert.match(shopper.redirect ?? "", /^\/account\?denied=/, "another customer's record is not theirs to touch");
    }
    for (const call of ownerOnly) {
      const clerkTry = await outcome(() => runAs(browsers.staff, () => call(IDLE)));
      assert.match(clerkTry.redirect ?? "", /^\/account\?denied=owner/);
    }
    assert.deepEqual(await snapshotTables(tables), before);
  });

  test("no action here touches an owner or staff login", async () => {
    const boss = await owner();
    const clerk = await staff();
    const colleague = await staff({ phone: null });
    const sent = await fakeMail();

    for (const target of [boss, colleague]) {
      const reset = await runAs(clerk, () => sendCustomerResetLinkAction(IDLE, form({ userId: target.id })));
      assert.equal(reset.ok, false, "a reset link is never sent to a staff or owner account");
      const contact = await runAs(clerk, () =>
        saveCustomerContactAction(IDLE, form({ userId: target.id, phone: "1", notes: "" })),
      );
      assert.equal(contact.ok, false);
      const change = await runAs(boss, () =>
        startCustomerEmailChangeAction(IDLE, form({ userId: target.id, email: "elsewhere@example.test" })),
      );
      assert.equal(change.ok, false);
      const close = await runAs(boss, () => closeCustomerAccountAction(IDLE, form({ userId: target.id, confirm: target.email })));
      assert.equal(close.ok, false);
    }
    assert.equal(sent.length, 0);
    assert.equal((await db.select().from(authTokens)).length, 0);
    assert.equal((await userRow(colleague.id)).phone, null);
    assert.equal((await userRow(boss.id)).deletedAt, null);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Reset link
   ──────────────────────────────────────────────────────────────────────────*/

describe("sending a reset link", () => {
  test("goes to the address on file, is never stored or shown, and works", async () => {
    const clerk = await staff();
    const target = await customer({ email: "sarah@example.test" });
    const sent = await fakeMail();

    const state = await runAs(clerk, () => sendCustomerResetLinkAction(IDLE, form({ userId: target.id })));
    assert.equal(state.ok, true, state.error ?? "");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "sarah@example.test");

    const link = linkIn(sent[0]);
    assert.match(link ?? "", /\/reset\//);
    assert.doesNotMatch(JSON.stringify(state), new RegExp(tokenOf(link)), "staff never see the link");
    const [row] = await db.select().from(emailOutbox).where(eq(emailOutbox.kind, "password_reset"));
    assert.equal(row.bodyText, AUTH_BODY_PLACEHOLDER, "the outbox keeps no body");

    const [audit] = await auditFor(target.id, "customer.reset_link_sent");
    assert.equal(audit.userId, clerk.id);
    assert.doesNotMatch(audit.summary, /sarah@/);

    const done = await completePasswordReset(tokenOf(link), "the-customers-own-choice-1");
    assert.equal(done.ok, true);
  });

  test("shares the public form's cap of three an hour per account", async () => {
    const clerk = await staff();
    const target = await customer();
    const sent = await fakeMail();
    for (let i = 0; i < 3; i += 1) {
      const state = await runAs(clerk, () => sendCustomerResetLinkAction(IDLE, form({ userId: target.id })));
      assert.equal(state.ok, true, state.error ?? "");
    }
    const fourth = await runAs(clerk, () => sendCustomerResetLinkAction(IDLE, form({ userId: target.id })));
    assert.equal(fourth.ok, false);
    assert.match(fourth.error ?? "", /last hour/);
    assert.equal(sent.length, 3);
  });

  test("a closed account gets nothing", async () => {
    const clerk = await staff();
    const closed = await createUser({ password: null, email: "closed-a@account.invalid", deletedAt: Date.now() });
    const sent = await fakeMail();
    const state = await runAs(clerk, () => sendCustomerResetLinkAction(IDLE, form({ userId: closed.id })));
    assert.equal(state.ok, false);
    assert.equal(sent.length, 0);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Email change
   ──────────────────────────────────────────────────────────────────────────*/

describe("changing a customer's email", () => {
  test("sends a link to the new address; nothing changes until the customer confirms with their password", async () => {
    const boss = await owner();
    const target = await customer({ email: "old@example.test" });
    const sent = await fakeMail();

    const state = await runAs(boss, () =>
      startCustomerEmailChangeAction(IDLE, form({ userId: target.id, email: " New@Example.TEST " })),
    );
    assert.equal(state.ok, true, state.error ?? "");
    assert.equal((await userRow(target.id)).email, "old@example.test", "nothing changed yet");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "new@example.test");
    const [audit] = await auditFor(target.id, "customer.email_change_started");
    assert.doesNotMatch(`${audit.summary}${audit.after ?? ""}`, /new@example/, "an unconfirmed address is not copied into the audit trail");

    const wrong = await completeEmailChange(tokenOf(linkIn(sent[0])), "not-their-password");
    assert.equal(wrong.ok, false);
    const done = await completeEmailChange(tokenOf(linkIn(sent[0])), target.password);
    assert.equal(done.ok, true);
    assert.equal((await userRow(target.id)).email, "new@example.test");
  });

  test("an address already in use, the same address and junk are refused", async () => {
    const boss = await owner();
    const target = await customer({ email: "mine@example.test" });
    await customer({ email: "taken@example.test" });
    const sent = await fakeMail();

    const taken = await runAs(boss, () => startCustomerEmailChangeAction(IDLE, form({ userId: target.id, email: "TAKEN@example.test" })));
    assert.match(taken.error ?? "", /another account/);
    const same = await runAs(boss, () => startCustomerEmailChangeAction(IDLE, form({ userId: target.id, email: "mine@example.test" })));
    assert.match(same.error ?? "", /already the address/);
    const junk = await runAs(boss, () => startCustomerEmailChangeAction(IDLE, form({ userId: target.id, email: "nope" })));
    assert.equal(junk.ok, false);
    assert.equal(sent.length, 0);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Phone and note
   ──────────────────────────────────────────────────────────────────────────*/

describe("phone and note", () => {
  test("staff save them, the audit line keeps what was replaced, and junk is refused", async () => {
    const clerk = await staff();
    const target = await customer({ phone: "416-555-0100", notes: null });

    const state = await runAs(clerk, () =>
      saveCustomerContactAction(IDLE, form({ userId: target.id, phone: " 905-555-0134 ext 12 ", notes: "Prefers a call." })),
    );
    assert.equal(state.ok, true, state.error ?? "");
    const row = await userRow(target.id);
    assert.equal(row.phone, "905-555-0134 ext 12");
    assert.equal(row.notes, "Prefers a call.");

    // Field names only, never the values: closure erases the columns, and the audit
    // trail must not keep a second copy of a phone number or a free-text note.
    const [audit] = await auditFor(target.id, "customer.contact_updated");
    assert.equal(audit.before, null);
    assert.deepEqual(JSON.parse(audit.after), { changed: ["phone", "notes"] });
    assert.doesNotMatch(`${audit.summary}${audit.before ?? ""}${audit.after ?? ""}`, /416-555|905-555|Prefers/);

    const again = await runAs(clerk, () =>
      saveCustomerContactAction(IDLE, form({ userId: target.id, phone: "905-555-0134 ext 12", notes: "Prefers a call." })),
    );
    assert.equal(again.message, "Nothing had changed.");
    assert.equal((await auditFor(target.id, "customer.contact_updated")).length, 1, "no line for a non-change");

    const cleared = await runAs(clerk, () => saveCustomerContactAction(IDLE, form({ userId: target.id, phone: "", notes: "" })));
    assert.equal(cleared.ok, true);
    assert.equal((await userRow(target.id)).phone, null);

    const junk = await runAs(clerk, () =>
      saveCustomerContactAction(IDLE, form({ userId: target.id, phone: "<script>", notes: "" })),
    );
    assert.equal(junk.ok, false);
    const long = await runAs(clerk, () =>
      saveCustomerContactAction(IDLE, form({ userId: target.id, phone: "", notes: "x".repeat(1001) })),
    );
    assert.equal(long.ok, false);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Closure
   ──────────────────────────────────────────────────────────────────────────*/

describe("closing an account on the customer's behalf", () => {
  test("needs the typed email, erases the account, audits who did it and tells the old address", async () => {
    const boss = await owner();
    const target = await customer({ email: "leaving@example.test", name: "Lena Leaving", phone: "416-555-0177" });
    const sent = await fakeMail();

    const wrong = await runAs(boss, () => closeCustomerAccountAction(IDLE, form({ userId: target.id, confirm: "someone@else.test" })));
    assert.equal(wrong.ok, false);
    assert.equal((await userRow(target.id)).deletedAt, null);

    const state = await runAs(boss, () => closeCustomerAccountAction(IDLE, form({ userId: target.id, confirm: " LEAVING@example.test " })));
    assert.equal(state.ok, true, state.error ?? "");

    const row = await userRow(target.id);
    assert.notEqual(row.deletedAt, null);
    assert.match(row.email, /@account\.invalid$/);
    assert.equal(row.name, "Closed account");
    assert.equal(row.phone, null);

    // One closure line, written in closeAccount's own transaction and attributed to the owner.
    const closures = (await db.select().from(auditLog).where(eq(auditLog.entityId, target.id))).filter((row) =>
      row.action.startsWith("account.closed"),
    );
    assert.equal(closures.length, 1, JSON.stringify(closures.map((row) => row.action)));
    assert.equal(closures[0].action, "account.closed_by_shop");
    assert.equal(closures[0].userId, boss.id);
    assert.equal(closures[0].actorRole, "owner");
    assert.equal(closures[0].actorEmail, boss.email);
    assert.doesNotMatch(closures[0].summary, /Lena|leaving@/);

    // The closing notice went to the address the account had.
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "leaving@example.test");
    assert.equal(sent[0].kind, "account_closed");
  });

  test("leaves no copy of the old phone number or the shop note in the audit trail", async () => {
    const boss = await owner();
    const clerk = await staff();
    const target = await customer({ email: "erase.me@example.test", name: "Erin Erasure", phone: "416-555-0101" });
    await fakeMail();

    const saved = await runAs(clerk, () =>
      saveCustomerContactAction(
        IDLE,
        form({ userId: target.id, phone: "647-555-0199", notes: "Gate code 4512; spare key under the mat at 88 Birch Ave" }),
      ),
    );
    assert.equal(saved.ok, true, saved.error ?? "");
    const closed = await runAs(boss, () => closeCustomerAccountAction(IDLE, form({ userId: target.id, confirm: target.email })));
    assert.equal(closed.ok, true, closed.error ?? "");

    const trail = JSON.stringify(await db.select().from(auditLog));
    for (const fragment of ["416-555-0101", "647-555-0199", "Gate code", "88 Birch", "Erin", "erase.me@"]) {
      assert.doesNotMatch(trail, new RegExp(fragment), `"${fragment}" survived the closure in audit_log`);
    }
  });

  test("is refused while the shop still holds the customer's tires", async () => {
    const boss = await owner();
    const target = await customer({ email: "racked@example.test" });
    await seedStorageContract({ userId: target.id });
    const state = await runAs(boss, () => closeCustomerAccountAction(IDLE, form({ userId: target.id, confirm: target.email })));
    assert.equal(state.ok, false);
    assert.match(state.error ?? "", /tires/);
    assert.equal((await userRow(target.id)).deletedAt, null);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   The page: consent trail and the access log
   ──────────────────────────────────────────────────────────────────────────*/

describe("the customer page", () => {
  test("shows the consent trail, including a phone opt-out recorded by staff", async () => {
    const clerk = await staff({ name: "Sam Staff" });
    const target = await customer({ email: "consent@example.test" });

    const recorded = await runAs(clerk, () =>
      recordStaffOptOutAction(STAFF_OPT_OUT_IDLE, form({ userId: target.id, kind: "all" })),
    );
    assert.equal(recorded.status, "done");

    const detail = await runAs(clerk, () => getCustomerDetail(target.id), { mode: "component" });
    assert.equal(detail.consent.serviceReminders, false);
    assert.equal(detail.consent.marketingEmail, false);
    assert.equal(detail.consent.events.length, 2);
    for (const event of detail.consent.events) {
      assert.equal(event.action, "withdrawn");
      assert.equal(event.source, "staff");
      assert.equal(event.recordedBy, clerk.id);
      assert.equal(event.recordedByName, "Sam Staff");
      assert.equal(typeof event.occurredAt, "number");
    }
  });

  test("reading it records who looked (P-089), once per ten minutes, and so does the outbox", async () => {
    const clerk = await staff();
    const target = await customer();
    const browser = await signInAs(clerk);

    // The page reads through getCustomerDetail; the record is made there, so no page can forget it.
    for (let i = 0; i < 2; i += 1) {
      const detail = await runAs(browser, () => getCustomerDetail(target.id), { mode: "component" });
      assert.equal(detail.customer.id, target.id);
    }
    await runAs(browser, () => listOutbox({ kind: "all", query: "", page: 1 }), { mode: "component" });

    const views = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, VIEW_ACTION), eq(auditLog.userId, clerk.id)));
    const byEntity = Object.fromEntries(views.map((row) => [row.entity, row]));
    assert.equal(views.length, 2, "one customer view (coalesced) and one outbox view");
    assert.equal(byEntity["view:customer"].entityId, target.id);
    assert.equal(byEntity["view:email_outbox"].entityId, null);

    // A refused read (a staff member opening the owner's row) records nothing.
    const boss = await owner();
    assert.equal(await runAs(browser, () => getCustomerDetail(boss.id), { mode: "component" }), null);
    const after = await db.select().from(auditLog).where(eq(auditLog.action, VIEW_ACTION));
    assert.equal(after.length, 2);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Two back-office reads this unit changed
   ──────────────────────────────────────────────────────────────────────────*/

describe("back-office reads", () => {
  test("the customer list is a staff access too, recorded with no single id", async () => {
    const clerk = await staff();
    await customer();
    const browser = await signInAs(clerk);
    await runAs(browser, () => listCustomers({ sort: "orders", query: "", page: 1, view: "open" }), { mode: "component" });
    const views = await db.select().from(auditLog).where(and(eq(auditLog.action, VIEW_ACTION), eq(auditLog.userId, clerk.id)));
    assert.equal(views.length, 1);
    assert.equal(views[0].entity, "view:customer");
    assert.equal(views[0].entityId, null);
  });

  test("an auth email's body is shown only to the owner, only in a demo", async () => {
    const boss = await owner();
    const clerk = await staff();
    await db.insert(emailOutbox).values({
      kind: "staff_invite", category: "auth", toAddress: "invitee@example.test", subject: "Your staff login",
      bodyText: "Open https://demo.example/invite/DEMO-TOKEN-1", status: "sent",
    });
    const all = { kind: "all", query: "", page: 1 };
    const bodyOf = (result) => result.rows.find((row) => row.kind === "staff_invite").bodyText;

    // Outside a demo, never — not even for the owner.
    const live = await runAs(boss, () => listOutbox(all), { mode: "component" });
    assert.equal(live.demoAuthBodies, false);
    assert.doesNotMatch(bodyOf(live), /DEMO-TOKEN/);

    await withEnv({ DEMO_MODE: "1", DATABASE_URL: undefined }, async () => {
      const ownerView = await runAs(boss, () => listOutbox(all), { mode: "component" });
      assert.equal(ownerView.demoAuthBodies, true);
      assert.match(bodyOf(ownerView), /DEMO-TOKEN-1/);

      const staffView = await runAs(clerk, () => listOutbox(all), { mode: "component" });
      assert.equal(staffView.demoAuthBodies, false);
      assert.doesNotMatch(JSON.stringify(staffView.rows), /DEMO-TOKEN|invitee@/);
    });
  });

  test("the chat viewer's window follows CHAT_RETENTION_DAYS, not a hard-coded 90", async () => {
    const boss = await owner();
    const day = 86_400_000;
    const now = Date.now();
    for (const [token, ageDays] of [["c_10", 10], ["c_45", 45], ["c_100", 100]]) {
      await db.insert(chatConversations).values({
        token, provider: "scripted", startedAt: now - ageDays * day, lastMessageAt: now - ageDays * day, messageCount: 1,
      });
    }

    const standard = await runAs(boss, () => listChatConversations({ page: 1 }), { mode: "component" });
    assert.equal(standard.retentionDays, 90);
    assert.equal(standard.total, 2);

    await withEnv({ CHAT_RETENTION_DAYS: "30" }, async () => {
      const shorter = await runAs(boss, () => listChatConversations({ page: 1 }), { mode: "component" });
      assert.equal(shorter.retentionDays, 30);
      assert.equal(shorter.total, 1);
    });
  });
});
