/**
 * Consent evidence and the staff-side compliance tools, against a real
 * (in-memory) Postgres: what mayContact() allows, the history an export or the
 * admin reads, the staff phone opt-out, and the staff read log.
 */

import "../../../test/setup.mjs";

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createUser, outcome, revalidated, rowsOf, runAs, setupTestDatabase, withEnv } from "../../../test/index.mjs";

const { auditLog, consentEvents, users, db } = await import("@/db");
const consent = await import("../consent.ts");
const {
  approvePromotionsTagsForTests,
  consentHistory,
  latestConsent,
  mayContact,
  recordConsent,
  withdrawConsent,
  wordingCoversPromotions,
  MARKETING_CONSENT_WORDING_V1,
  PROMOTIONS_WORDING_DRAFT,
  SERVICE_REMINDER_WORDING_V1,
  CONSENT_IDENTITY,
  UNSUBSCRIBE_WORDING,
  STAFF_OPT_OUT_WORDING,
  ERASURE_SUPPRESSION_WORDING,
  erasedAddressKey,
  latestReminderConsent,
  recordErasureSuppression,
} = consent;
const { closeAccount, CLOSURE_WITHDRAWAL_WORDING } = await import("@/lib/account/closure");
const { recordStaffOptOutAction } = await import("../staff-actions.ts");
const { STAFF_OPT_OUT_IDLE } = await import("../staff-opt-out-state.ts");
const { purgeStaffAccessLog, recordStaffAccess, staffAccessBetween } = await import("../access-log.ts");

setupTestDatabase();

/* Nothing is approved in the real allowlist (see consent.ts). These tests
   stand in a lawyer-approved "(promotions v1)" so the promotions paths can be
   exercised; the first wording test checks the real, empty list. */
const APPROVED_PROMOTIONS = "Email me offers from the shop. I can unsubscribe at any time. (promotions v1)";
approvePromotionsTagsForTests(["(promotions v1)"]);

async function grant(user, kind, wording, extra = {}) {
  await recordConsent({ userId: user.id, email: user.email, kind, action: "granted", source: "account", wording, ...extra });
}

function form(fields) {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}

/* ─────────────────────────────────────────────────────────────── wording ── */

describe("wording", () => {
  test("the reminder wording identifies the shop and says it can be withdrawn", () => {
    assert.ok(SERVICE_REMINDER_WORDING_V1.includes(CONSENT_IDENTITY));
    assert.match(SERVICE_REMINDER_WORDING_V1, /turn it off at any time/);
    assert.match(CONSENT_IDENTITY, /ON [A-Z]\d[A-Z] \d[A-Z]\d/, "the mailing address is in it");
  });

  test("with nothing approved (the real list), NO wording counts as promotions consent", async () => {
    approvePromotionsTagsForTests(null);
    try {
      for (const wording of [APPROVED_PROMOTIONS, "x", "Send me the changeover reminder. Nothing else. (marketing-consent v2)", PROMOTIONS_WORDING_DRAFT]) {
        assert.equal(wordingCoversPromotions(wording), false, wording);
      }
      const customer = await createUser({ email: "v2@example.com", password: null });
      await grant(customer, "marketing_email", "Send me the changeover reminder. Nothing else. (marketing-consent v2)");
      await grant(customer, "marketing_email", APPROVED_PROMOTIONS);
      assert.equal(await mayContact(customer.email, "marketing_email"), false, "unknown wording fails closed");
    } finally {
      approvePromotionsTagsForTests(["(promotions v1)"]);
    }
  });

  test("approving is refused in production", () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      assert.throws(() => approvePromotionsTagsForTests(["(anything)"]), /not available in production/);
    } finally {
      process.env.NODE_ENV = previous;
    }
  });

  test("only wording that covered promotions, and was approved, counts for promotions", () => {
    assert.equal(wordingCoversPromotions(MARKETING_CONSENT_WORDING_V1), false, "launch wording: reminders only");
    assert.equal(wordingCoversPromotions(SERVICE_REMINDER_WORDING_V1), false);
    assert.equal(wordingCoversPromotions(SERVICE_REMINDER_WORDING_V1.replace(CONSENT_IDENTITY, "Renamed Tire Co.")), false,
      "recognised by its version tag after the shop's particulars change");
    assert.equal(wordingCoversPromotions(PROMOTIONS_WORDING_DRAFT), false, "the unapproved draft never counts");
    assert.equal(wordingCoversPromotions(APPROVED_PROMOTIONS), true);
    assert.equal(wordingCoversPromotions("Unlisted offers wording (promotions v2)"), false, "an allowlist: unknown tags never count");
  });
});

/* ────────────────────────────────────────────────────────────── recording ── */

describe("recording and reading consent", () => {
  test("users.marketingOptIn follows REMINDER events only (it is the reminder job's selector)", async () => {
    const customer = await createUser({ password: null });
    const flag = async () => (await rowsOf(users))[0].marketingOptIn;
    const withdraw = (kind, wording) =>
      recordConsent({ userId: customer.id, email: customer.email, kind, action: "withdrawn", source: "account", wording });

    await grant(customer, "marketing_email", APPROVED_PROMOTIONS);
    assert.equal(await flag(), false, "a promotions grant does not switch the reminder on");
    await grant(customer, "service_reminders", SERVICE_REMINDER_WORDING_V1);
    assert.equal(await flag(), true);
    await withdraw("marketing_email", "Unticked offers (promotions v1)");
    assert.equal(await flag(), true, "a promotions withdrawal does not stop the reminder");
    await withdraw("service_reminders", SERVICE_REMINDER_WORDING_V1);
    assert.equal(await flag(), false);
    await grant(customer, "marketing_email", MARKETING_CONSENT_WORDING_V1);
    assert.equal(await flag(), true, "the launch checkbox is the reminder");
    await withdraw("marketing_email", MARKETING_CONSENT_WORDING_V1);
    assert.equal(await flag(), false);
  });

  test("the email is stored lower-cased and wording is mandatory", async () => {
    const customer = await createUser({ password: null });
    await recordConsent({ userId: customer.id, email: "  MiXed@Example.COM ", kind: "service_reminders", action: "granted", source: "register", wording: SERVICE_REMINDER_WORDING_V1 });
    assert.equal((await rowsOf(consentEvents))[0].email, "mixed@example.com");
    await assert.rejects(
      recordConsent({ userId: null, email: "x@example.com", kind: "service_reminders", action: "granted", source: "register", wording: "  " }),
      /wording is required/,
    );
  });

  test("inside a caller's transaction, it rolls back with the caller", async () => {
    const customer = await createUser({ password: null });
    await assert.rejects(
      db.transaction(async (tx) => {
        await recordConsent({ userId: customer.id, email: customer.email, kind: "service_reminders", action: "granted", source: "register", wording: SERVICE_REMINDER_WORDING_V1 }, tx);
        throw new Error("registration failed");
      }),
      /registration failed/,
    );
    assert.equal((await rowsOf(consentEvents)).length, 0);
  });

  test("reminders are opt-out; promotions are opt-in under approved wording; the LATEST event wins", async () => {
    const customer = await createUser({ email: "c@example.com", password: null });
    assert.equal(await mayContact("c@example.com", "service_reminders"), true, "nothing recorded: reminder allowed");
    assert.equal(await mayContact("c@example.com", "marketing_email"), false, "nothing recorded: no promotions");

    await grant(customer, "marketing_email", MARKETING_CONSENT_WORDING_V1);
    assert.equal(await mayContact("c@example.com", "marketing_email"), false, "launch checkbox is not promotions consent");

    await grant(customer, "marketing_email", APPROVED_PROMOTIONS);
    assert.equal(await mayContact("C@EXAMPLE.COM", "marketing_email"), true);

    await withdrawConsent({ email: "c@example.com", kinds: ["marketing_email"], source: "unsubscribe_link", wording: UNSUBSCRIBE_WORDING });
    assert.equal(await mayContact("c@example.com", "marketing_email"), false);
    assert.equal(await mayContact("c@example.com", "service_reminders"), true, "a promotions-only unsubscribe leaves the reminder alone");

    await grant(customer, "service_reminders", SERVICE_REMINDER_WORDING_V1);
    await recordConsent({ userId: customer.id, email: customer.email, kind: "service_reminders", action: "withdrawn", source: "register", wording: SERVICE_REMINDER_WORDING_V1 });
    assert.equal(await mayContact("c@example.com", "service_reminders"), false, "left unticked = withdrawn");
    assert.equal((await latestConsent("c@example.com", "service_reminders")).action, "withdrawn");
  });

  test("the launch checkbox (marketing_email under the v1 reminder wording) drives the reminder until the forms split", async () => {
    const customer = await createUser({ email: "launch@example.com", password: null, marketingOptIn: true });
    await grant(customer, "marketing_email", MARKETING_CONSENT_WORDING_V1);
    assert.equal(await mayContact(customer.email, "service_reminders"), true);

    // Unticked in the account: the only way the launch UI can say "stop the reminder".
    await recordConsent({ userId: customer.id, email: customer.email, kind: "marketing_email", action: "withdrawn", source: "account", wording: MARKETING_CONSENT_WORDING_V1 });
    assert.equal(await mayContact(customer.email, "service_reminders"), false, "unticking the launch box stops the reminder");

    // Ticked again later: the reminder comes back.
    await grant(customer, "marketing_email", MARKETING_CONSENT_WORDING_V1);
    assert.equal(await mayContact(customer.email, "service_reminders"), true);

    // A promotions withdrawal under promotions wording does NOT stop the reminder.
    await grant(customer, "marketing_email", APPROVED_PROMOTIONS);
    await recordConsent({ userId: customer.id, email: customer.email, kind: "marketing_email", action: "withdrawn", source: "account", wording: "Unticked offers (promotions v1)" });
    assert.equal(await mayContact(customer.email, "service_reminders"), true);
  });

  test("stopping the reminder always clears the account flag; a promotions consent survives in the evidence", async () => {
    const launch = await createUser({ email: "l@example.com", password: null, marketingOptIn: true });
    await grant(launch, "marketing_email", MARKETING_CONSENT_WORDING_V1);
    const promo = await createUser({ email: "p@example.com", password: null, marketingOptIn: true });
    await grant(promo, "marketing_email", APPROVED_PROMOTIONS);

    const wording = { service_reminders: "stop (unsubscribe v1)", marketing_email: "stop (unsubscribe v1)" };
    await withdrawConsent({ email: launch.email, kinds: ["service_reminders"], source: "unsubscribe_link", wording });
    await withdrawConsent({ email: promo.email, kinds: ["service_reminders"], source: "unsubscribe_link", wording });

    const flags = Object.fromEntries((await rowsOf(users)).map((row) => [row.email, row.marketingOptIn]));
    assert.equal(flags["l@example.com"], false, "the account page no longer shows the reminder as on");
    assert.equal(flags["p@example.com"], false, "the flag had drifted on; the reminder job must stop");
    assert.equal(await mayContact(promo.email, "marketing_email"), true, "the promotions consent itself is untouched");
    assert.equal(await mayContact(promo.email, "service_reminders"), false);
  });

  test("same-millisecond events resolve by insertion order", async () => {
    const customer = await createUser({ email: "tie@example.com", password: null });
    const realNow = Date.now;
    Date.now = () => 1_800_000_000_000;
    try {
      await grant(customer, "marketing_email", APPROVED_PROMOTIONS);
      await withdrawConsent({ email: customer.email, kinds: ["marketing_email"], source: "unsubscribe_link", wording: { marketing_email: "u", service_reminders: "u" } });
    } finally {
      Date.now = realNow;
    }
    assert.equal(await mayContact(customer.email, "marketing_email"), false);
  });

  test("consentHistory covers the account and anything recorded on its address, oldest first", async () => {
    const customer = await createUser({ email: "h@example.com", password: null });
    const other = await createUser({ email: "someone@example.com", password: null });
    await recordConsent({ userId: null, email: "H@example.com", kind: "service_reminders", action: "withdrawn", source: "unsubscribe_link", wording: "u" });
    await grant(customer, "service_reminders", SERVICE_REMINDER_WORDING_V1);
    await grant(other, "service_reminders", SERVICE_REMINDER_WORDING_V1);

    const history = await consentHistory({ userId: customer.id, email: customer.email });
    assert.deepEqual(history.map((row) => [row.source, row.action]), [["unsubscribe_link", "withdrawn"], ["account", "granted"]]);
  });
});

/* ─────────────────────────────────── withdrawals read broadly; closure ── */

describe("a withdrawal of unclear scope stops the reminder", () => {
  const KEY = "c".repeat(64);

  test("marketing withdrawals: promotions-only wordings leave the reminder alone, anything else stops it", async () => {
    const customer = await createUser({ email: "scope@example.com", password: null, marketingOptIn: true });
    const withdraw = (wording) =>
      recordConsent({ userId: customer.id, email: customer.email, kind: "marketing_email", action: "withdrawn", source: "account", wording });
    const reset = () => grant(customer, "service_reminders", SERVICE_REMINDER_WORDING_V1);

    for (const wording of [UNSUBSCRIBE_WORDING.marketing_email, STAFF_OPT_OUT_WORDING.marketing_email, "Unticked offers (promotions v1)"]) {
      await reset();
      await withdraw(wording);
      assert.equal(await mayContact(customer.email, "service_reminders"), true, wording);
      assert.equal((await rowsOf(users))[0].marketingOptIn, true, `flag untouched: ${wording}`);
    }
    for (const wording of [CLOSURE_WITHDRAWAL_WORDING, "off", PROMOTIONS_WORDING_DRAFT]) {
      await reset();
      await withdraw(wording);
      assert.equal(await mayContact(customer.email, "service_reminders"), false, wording);
      assert.equal((await rowsOf(users))[0].marketingOptIn, false, `flag cleared: ${wording}`);
      assert.equal((await latestReminderConsent(customer.email)).wording, wording);
    }
    // Grants stay narrow: a promotions GRANT never restarts a stopped reminder.
    await grant(customer, "marketing_email", APPROVED_PROMOTIONS);
    assert.equal(await mayContact(customer.email, "service_reminders"), false);
  });

  test("closing an account keeps the reminder stopped for that address, via the erased-address suppression", async () => {
    await withEnv({ APP_ENCRYPTION_KEY: KEY }, async () => {
      const closer = await createUser({ email: "Closer@example.com", password: null, marketingOptIn: true });
      await grant(closer, "marketing_email", MARKETING_CONSENT_WORDING_V1);
      assert.equal(await mayContact("closer@example.com", "service_reminders"), true);

      assert.equal((await closeAccount(closer.id)).ok, true);
      /* Closure writes the suppression itself, before it re-keys the account's
         rows to the tombstone (this assertion used to read null: the gap the
         suppression closes, before closure called it). */
      assert.equal((await latestReminderConsent("closer@example.com"))?.wording, ERASURE_SUPPRESSION_WORDING);
      assert.equal(await mayContact("closer@example.com", "service_reminders"), false, "the opt-out survives the erasure");
      assert.equal(await mayContact("closer@example.com", "marketing_email"), false);
      assert.equal(await mayContact("CLOSER@Example.com ", "service_reminders"), false, "whatever the case and spacing");

      const rows = await rowsOf(consentEvents);
      assert.ok(rows.every((row) => !row.email.includes("closer")), "the address itself is gone from consent_events");
      const suppressions = rows.filter((row) => row.wording === ERASURE_SUPPRESSION_WORDING);
      assert.equal(suppressions.length, 1, "one suppression row per closure");
      const [suppression] = suppressions;
      assert.equal(suppression.email, erasedAddressKey("closer@example.com"));
      assert.match(suppression.email, /^erased:[0-9a-f]{64}$/);
      assert.equal(suppression.userId, null);
      assert.equal(suppression.ip, null);

      // Another address is unaffected; a later sign-up that ticks the box wins.
      assert.equal(await mayContact("someone-else@example.com", "service_reminders"), true);
      const again = await createUser({ email: "closer@example.com", password: null });
      await grant(again, "service_reminders", SERVICE_REMINDER_WORDING_V1);
      assert.equal(await mayContact("closer@example.com", "service_reminders"), true, "a newer grant wins");
      assert.ok((await consentHistory({ userId: again.id, email: again.email })).some((row) => row.wording === ERASURE_SUPPRESSION_WORDING),
        "the suppression is part of the address's history");
    });
  });

  test("inside the closure's transaction it rolls back with it; without a key it writes nothing", async () => {
    await withEnv({ APP_ENCRYPTION_KEY: KEY }, async () => {
      await assert.rejects(
        db.transaction(async (tx) => {
          assert.equal(await recordErasureSuppression("rollback@example.com", tx), true);
          throw new Error("closure failed");
        }),
        /closure failed/,
      );
      assert.equal((await rowsOf(consentEvents)).length, 0);
      assert.notEqual(erasedAddressKey("a@example.com"), erasedAddressKey("b@example.com"));
      assert.equal(erasedAddressKey(" A@Example.com "), erasedAddressKey("a@example.com"));
    });
    await withEnv({ APP_ENCRYPTION_KEY: undefined }, async () => {
      assert.equal(erasedAddressKey("x@example.com"), null);
      assert.equal(await recordErasureSuppression("x@example.com"), false);
      assert.equal(await mayContact("x@example.com", "service_reminders"), true, "lookups still work by address");
    });
    assert.equal((await rowsOf(consentEvents)).length, 0);
  });
});

/* ─────────────────────────────────────────────────────── staff opt-out ── */

describe("staff recording a phone or counter opt-out", () => {
  test("staff can record it; the event names who recorded it", async () => {
    const staff = await createUser({ role: "staff", password: null, totpEnabledAt: Date.now() });
    const customer = await createUser({ email: "phone@example.com", password: null, marketingOptIn: true });

    const state = await runAs(staff, () =>
      recordStaffOptOutAction(STAFF_OPT_OUT_IDLE, form({ userId: String(customer.id), kind: "all" })),
    );
    assert.equal(state.status, "done");
    const events = await rowsOf(consentEvents);
    assert.deepEqual(events.map((event) => event.kind).sort(), ["marketing_email", "service_reminders"]);
    for (const event of events) {
      assert.equal(event.source, "staff");
      assert.equal(event.action, "withdrawn");
      assert.equal(event.recordedBy, staff.id);
      assert.equal(event.userId, customer.id);
      assert.match(event.wording, /staff opt-out v1/);
    }
    assert.equal((await rowsOf(users)).find((row) => row.id === customer.id).marketingOptIn, false);
    assert.ok(revalidated.some((entry) => entry.path === `/admin/customers/${customer.id}`), "the customer page refreshes");

    const again = await runAs(staff, () =>
      recordStaffOptOutAction(STAFF_OPT_OUT_IDLE, form({ userId: String(customer.id), kind: "service_reminders" })),
    );
    assert.equal(again.message, "Already off. Nothing to change.");
    assert.equal((await rowsOf(consentEvents)).length, 2);
  });

  test("staff without a second factor are sent to enrol, and nothing is written", async () => {
    const staff = await createUser({ role: "staff", password: null });
    const customer = await createUser({ password: null });
    const result = await outcome(() =>
      runAs(staff, () => recordStaffOptOutAction(STAFF_OPT_OUT_IDLE, form({ userId: String(customer.id), kind: "all" }))),
    );
    assert.match(result.redirect ?? "", /^\/login\/two-factor/);
    assert.equal((await rowsOf(consentEvents)).length, 0);
  });

  test("a customer cannot call it, even on themselves", async () => {
    const customer = await createUser({ password: null });
    const result = await outcome(() =>
      runAs(customer, () => recordStaffOptOutAction(STAFF_OPT_OUT_IDLE, form({ userId: String(customer.id), kind: "all" }))),
    );
    assert.ok(result.redirect, "redirected away");
    assert.equal((await rowsOf(consentEvents)).length, 0);
  });

  test("bad input and unknown or closed accounts are refused without writing", async () => {
    const owner = await createUser({ role: "owner", password: null, totpEnabledAt: Date.now() });
    const closed = await createUser({ password: null, deletedAt: Date.now() });
    for (const fields of [{ userId: "abc", kind: "all" }, { userId: "5", kind: "everything" }, { userId: "99999", kind: "all" }, { userId: String(closed.id), kind: "all" }]) {
      const state = await runAs(owner, () => recordStaffOptOutAction(STAFF_OPT_OUT_IDLE, form(fields)));
      assert.equal(state.status, "error", JSON.stringify(fields));
    }
    assert.equal((await rowsOf(consentEvents)).length, 0);
  });
});

/* ──────────────────────────────────────────────────────── staff read log ── */

describe("the staff read log", () => {
  test("records who viewed what, coalesces repeats within ten minutes, and answers the breach question", async () => {
    const staff = await createUser({ role: "staff", password: null });
    const viewer = { id: staff.id, email: staff.email, role: staff.role };
    const t0 = 1_900_000_000_000;

    await recordStaffAccess(viewer, "customer", 12, { now: t0, ip: "192.0.2.1" });
    await recordStaffAccess(viewer, "customer", 12, { now: t0 + 60_000 });
    await recordStaffAccess(viewer, "order", 7, { now: t0 + 60_000 });
    await recordStaffAccess(viewer, "email_outbox", null, { now: t0 + 60_000 });
    await recordStaffAccess(viewer, "email_outbox", null, { now: t0 + 120_000 });
    await recordStaffAccess(viewer, "customer", 12, { now: t0 + 11 * 60_000 });

    const rows = await rowsOf(auditLog);
    assert.equal(rows.length, 4);
    assert.deepEqual(rows.map((row) => [row.action, row.entity, row.entityId]), [
      ["view", "view:customer", 12],
      ["view", "view:order", 7],
      ["view", "view:email_outbox", null],
      ["view", "view:customer", 12],
    ]);
    assert.equal(rows[0].actorEmail, staff.email);
    assert.equal(rows[0].ip, "192.0.2.1");
    assert.equal(rows[0].before, null, "no personal data is copied into the log");

    const window = await staffAccessBetween(staff.id, t0, t0 + 5 * 60_000);
    assert.deepEqual(window.map((row) => [row.entity, row.entityId]), [["customer", 12], ["order", 7], ["email_outbox", null]]);
  });

  /* The admin order page reads its change history as entity = 'order' with
     no action filter and a 200-row cap (lib/admin/queries.ts). View rows
     must never land in it. */
  test("view rows stay out of an order's change history", async () => {
    const staff = await createUser({ role: "staff", password: null });
    const viewer = { id: staff.id, email: staff.email, role: staff.role };
    await db.insert(auditLog).values({ userId: staff.id, action: "mark_paid", entity: "order", entityId: 7, summary: "Marked paid", occurredAt: 1 });
    for (let minute = 0; minute < 5; minute += 1) {
      await recordStaffAccess(viewer, "order", 7, { now: 1_900_000_000_000 + minute * 11 * 60_000 });
    }
    const { sql } = await import("drizzle-orm");
    const history = await db.execute(sql`
      select h.summary as "summary" from audit_log h
      where h.entity = 'order' and h.entity_id = ${7}
      order by h.occurred_at desc, h.id desc limit 200`);
    assert.deepEqual((history.rows ?? history).map((row) => row.summary), ["Marked paid"]);
    assert.equal((await staffAccessBetween(staff.id, 0, Number.MAX_SAFE_INTEGER)).length, 5, "all five views are still on record");
  });

  test("never throws: a failed write is logged and the page carries on", async () => {
    await assert.doesNotReject(recordStaffAccess({ id: 424242, email: "ghost@example.com", role: "staff" }, "order", 1));
    assert.equal((await rowsOf(auditLog)).length, 0, "the FK refused it, quietly");
  });

  test("the purge keeps at least 24 months and never touches change records", async () => {
    const staff = await createUser({ role: "staff", password: null });
    const viewer = { id: staff.id, email: staff.email, role: staff.role };
    const day = 24 * 60 * 60 * 1000;
    const now = 2_000_000_000_000;
    await recordStaffAccess(viewer, "customer", 1, { now: now - 800 * day });
    await recordStaffAccess(viewer, "customer", 2, { now: now - 400 * day });
    await db.insert(auditLog).values({ userId: staff.id, action: "update", entity: "order", entityId: 1, summary: "Changed", occurredAt: now - 900 * day });

    assert.equal(await purgeStaffAccessLog({ olderThanDays: 30, now }), 1, "30 is raised to the 731-day floor");
    const left = await rowsOf(auditLog);
    assert.deepEqual(left.map((row) => [row.action, row.entityId]).sort(), [["update", 1], ["view", 2]]);
  });
});
