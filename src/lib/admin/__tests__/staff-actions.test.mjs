/**
 * Staff management (P-026), against the real migrated schema in PGlite.
 *
 *   - every action refuses anonymous, customer AND staff callers, and changes
 *     nothing when it does;
 *   - an invite creates a staff row that cannot sign in until the emailed
 *     link is taken up, and the link really works;
 *   - the last owner can never be demoted or removed, including when two
 *     owners demote (or remove) each other at the same moment;
 *   - a role change or a removal ends every session of that login at once;
 *   - removal is soft and blocks every way in; reinstating needs a new invite;
 *   - a lost authenticator is cleared for a colleague, never for yourself;
 *   - every change writes an audit line.
 *
 * PGlite has one connection, so "at the same moment" here means two requests
 * issued together whose transactions the database runs one after the other —
 * exactly what Postgres does once the first has locked the owner rows. The
 * lock order (owners by id, then the target) is what makes the real-Postgres
 * case the same as this one.
 */

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import "../../../test/setup.mjs";
import {
  createUser,
  outcome,
  runAs,
  signInAs,
  setupTestDatabase,
  snapshotTables,
} from "../../../test/index.mjs";
import { fakeMail, form, linkIn, tokenOf } from "../../auth/__tests__/helpers.mjs";

setupTestDatabase();

const { and, eq } = await import("drizzle-orm");
const { db, users, sessions, auditLog, authTokens, emailOutbox } = await import("@/db");
const staffActions = await import("@/lib/admin/staff-actions");
const {
  inviteStaffAction,
  resendStaffInviteAction,
  changeStaffRoleAction,
  deactivateStaffAction,
  reinstateStaffAction,
  resetStaffTwoFactorAction,
} = staffActions;
const { IDLE_ACTION_STATE: IDLE } = await import("@/lib/admin/types");
const { listStaff } = await import("@/lib/admin/queries");
const { getSession } = await import("@/lib/auth/session");
const { acceptStaffInvite } = await import("@/lib/auth/links");
const { issueAuthToken, resolveAuthToken } = await import("@/lib/auth/tokens");
const { AUTH_BODY_PLACEHOLDER } = await import("@/lib/email/kinds");
const { useEmailProvider: installProvider } = await import("@/lib/email/outbox");

afterEach(() => installProvider(null));

const enrolled = () => ({ totpEnabledAt: Date.now(), emailVerifiedAt: Date.now() });

async function owner(overrides = {}) {
  return createUser({ role: "owner", password: null, ...enrolled(), ...overrides });
}

async function staff(overrides = {}) {
  return createUser({ role: "staff", password: null, ...enrolled(), ...overrides });
}

async function userRow(id) {
  const [row] = await db.select().from(users).where(eq(users.id, id));
  return row;
}

async function sessionCount(userId) {
  return (await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, userId))).length;
}

async function auditFor(entityId, action) {
  return db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.entity, "user"), eq(auditLog.entityId, entityId), eq(auditLog.action, action)));
}

async function liveOwners() {
  const rows = await db.select({ id: users.id, deletedAt: users.deletedAt }).from(users).where(eq(users.role, "owner"));
  return rows.filter((row) => row.deletedAt === null);
}

/* ────────────────────────────────────────────────────────────────────────────
   Who may call these at all
   ──────────────────────────────────────────────────────────────────────────*/

describe("every staff action refuses anyone but a live owner", () => {
  test("anonymous, customer and staff callers are turned away and nothing changes", async () => {
    const boss = await owner();
    const target = await staff({ name: "Target Staff" });
    const customer = await createUser({ password: null, emailVerifiedAt: Date.now() });
    const clerk = await staff({ name: "Clerk Staff" });

    const calls = [
      (s) => inviteStaffAction(s, form({ name: "New Hire", email: "hire@example.test" })),
      (s) => resendStaffInviteAction(s, form({ userId: target.id })),
      (s) => changeStaffRoleAction(s, form({ userId: target.id, role: "owner" })),
      (s) => changeStaffRoleAction(s, form({ userId: boss.id, role: "staff" })),
      (s) => deactivateStaffAction(s, form({ userId: target.id })),
      (s) => deactivateStaffAction(s, form({ userId: boss.id })),
      (s) => reinstateStaffAction(s, form({ userId: target.id })),
      (s) => resetStaffTwoFactorAction(s, form({ userId: target.id })),
    ];

    const browsers = {
      anonymous: null,
      customer: await signInAs(customer),
      staff: await signInAs(clerk),
    };
    const before = await snapshotTables(["users", "sessions", "audit_log", "auth_tokens", "email_outbox"]);

    for (const [who, browser] of Object.entries(browsers)) {
      for (const call of calls) {
        const result = await outcome(() => runAs(browser, () => call(IDLE)));
        assert.equal(result.value, undefined, `${who}: the action ran`);
        assert.ok(result.redirect, `${who}: expected a redirect away`);
        if (who === "anonymous") assert.match(result.redirect, /^\/login/);
        else assert.match(result.redirect, /^\/account\?denied=owner/);
      }
    }
    assert.deepEqual(await snapshotTables(["users", "sessions", "audit_log", "auth_tokens", "email_outbox"]), before);
  });

  test("the staff list is the owner's too", async () => {
    await owner();
    const clerk = await staff();
    const result = await outcome(() => runAs(clerk, () => listStaff(), { mode: "component" }));
    assert.match(result.redirect ?? "", /denied=owner/);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Invite
   ──────────────────────────────────────────────────────────────────────────*/

describe("inviting staff", () => {
  test("creates a staff login nobody can use until the emailed link is taken up", async () => {
    const boss = await owner();
    const sent = await fakeMail();

    const state = await runAs(boss, () =>
      inviteStaffAction(IDLE, form({ name: "  Priya Nair ", email: " Priya@Example.TEST " })),
    );
    assert.equal(state.ok, true, state.error ?? "");

    const [row] = await db.select().from(users).where(eq(users.email, "priya@example.test"));
    assert.equal(row.role, "staff");
    assert.equal(row.name, "Priya Nair");
    assert.equal(row.totpEnabledAt, null, "no authenticator until they enrol");
    assert.equal(row.emailVerifiedAt, null, "not confirmed until the invite is taken up");
    assert.equal(row.passwordHash.length, 128, "a structurally valid credential nobody knows");

    // One email, to them, with a link; the outbox keeps no body.
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "priya@example.test");
    const link = linkIn(sent[0]);
    assert.match(link ?? "", /\/invite\//);
    const [outboxRow] = await db.select().from(emailOutbox).where(eq(emailOutbox.kind, "staff_invite"));
    assert.equal(outboxRow.bodyText, AUTH_BODY_PLACEHOLDER);
    assert.doesNotMatch(JSON.stringify(state), new RegExp(tokenOf(link)));

    // The link works: they choose a password, the address is confirmed.
    const accepted = await acceptStaffInvite(tokenOf(link), "a-brand-new-password-2026");
    assert.equal(accepted.ok, true);
    assert.notEqual((await userRow(row.id)).emailVerifiedAt, null);

    const [audit] = await auditFor(row.id, "staff.invited");
    assert.equal(audit.userId, boss.id);
    assert.equal(audit.actorRole, "owner");
  });

  test("an address that already has an account is refused, whoever it belongs to", async () => {
    const boss = await owner();
    await createUser({ email: "shopper@example.test", password: null });
    const colleague = await staff({ email: "colleague@example.test" });
    const gone = await staff({ email: "gone@example.test", deletedAt: Date.now() });
    await fakeMail();

    const customerCase = await runAs(boss, () => inviteStaffAction(IDLE, form({ name: "X", email: "SHOPPER@example.test" })));
    assert.match(customerCase.error ?? "", /customer account/);
    const staffCase = await runAs(boss, () => inviteStaffAction(IDLE, form({ name: "X", email: colleague.email })));
    assert.match(staffCase.error ?? "", /already has a back-office login/);
    const removedCase = await runAs(boss, () => inviteStaffAction(IDLE, form({ name: "X", email: gone.email })));
    assert.match(removedCase.error ?? "", /Reinstate/);

    const invalid = await runAs(boss, () => inviteStaffAction(IDLE, form({ name: "X", email: "not-an-address" })));
    assert.equal(invalid.ok, false);
    const unnamed = await runAs(boss, () => inviteStaffAction(IDLE, form({ name: "   ", email: "ok@example.test" })));
    assert.equal(unnamed.ok, false);

    assert.equal((await db.select().from(users).where(eq(users.role, "staff"))).length, 2, "no row was added");
  });

  test("a resent link retires the old one and is refused for your own login or a customer", async () => {
    const boss = await owner();
    const invited = await staff({ totpEnabledAt: null, emailVerifiedAt: null });
    const customer = await createUser({ password: null });
    const sent = await fakeMail();

    const first = await issueAuthToken({ userId: invited.id, purpose: "staff_invite" });
    const state = await runAs(boss, () => resendStaffInviteAction(IDLE, form({ userId: invited.id })));
    assert.equal(state.ok, true, state.error ?? "");
    assert.equal(sent.length, 1);
    assert.equal(await resolveAuthToken(first.token, "staff_invite"), null, "the earlier link is dead");
    assert.notEqual(await resolveAuthToken(tokenOf(linkIn(sent[0])), "staff_invite"), null);
    assert.equal((await auditFor(invited.id, "staff.password_link_sent")).length, 1);

    const self = await runAs(boss, () => resendStaffInviteAction(IDLE, form({ userId: boss.id })));
    assert.match(self.error ?? "", /your own login/);
    const shopper = await runAs(boss, () => resendStaffInviteAction(IDLE, form({ userId: customer.id })));
    assert.equal(shopper.ok, false);
    assert.equal(sent.length, 1, "nothing else went out");
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Roles and the last-owner guard
   ──────────────────────────────────────────────────────────────────────────*/

describe("changing roles", () => {
  test("promoting staff signs them out everywhere and is audited", async () => {
    const boss = await owner();
    const target = await staff();
    const theirBrowser = await signInAs(target);
    await signInAs(target);
    assert.equal(await sessionCount(target.id), 2);

    const state = await runAs(boss, () => changeStaffRoleAction(IDLE, form({ userId: target.id, role: "owner" })));
    assert.equal(state.ok, true, state.error ?? "");
    assert.equal((await userRow(target.id)).role, "owner");
    assert.equal(await sessionCount(target.id), 0);
    assert.equal(await runAs(theirBrowser, () => getSession()), null, "their open tab is signed out");

    const [audit] = await auditFor(target.id, "staff.role_changed");
    assert.deepEqual(JSON.parse(audit.before), { role: "staff" });
    assert.equal(JSON.parse(audit.after).role, "owner");
    assert.equal(JSON.parse(audit.after).sessionsEnded, 2);
  });

  test("the last owner cannot demote themselves", async () => {
    const boss = await owner();
    const state = await runAs(boss, () => changeStaffRoleAction(IDLE, form({ userId: boss.id, role: "staff" })));
    assert.equal(state.ok, false);
    assert.match(state.error ?? "", /last owner/);
    assert.equal((await userRow(boss.id)).role, "owner");
  });

  test("with a second owner, an owner may step down — and is signed out", async () => {
    const first = await owner();
    await owner();
    const browser = await signInAs(first);
    const result = await outcome(() =>
      runAs(browser, () => changeStaffRoleAction(IDLE, form({ userId: first.id, role: "staff" }))),
    );
    assert.equal(result.redirect, "/login");
    assert.equal((await userRow(first.id)).role, "staff");
    assert.equal(await sessionCount(first.id), 0);
    assert.equal(browser.cookie("fh_session"), null, "the cookie went too");
  });

  test("one owner may demote another while one remains", async () => {
    const first = await owner();
    const second = await owner();
    const state = await runAs(first, () => changeStaffRoleAction(IDLE, form({ userId: second.id, role: "staff" })));
    assert.equal(state.ok, true, state.error ?? "");
    assert.deepEqual((await liveOwners()).map((row) => row.id), [first.id]);

    // And now `first` is the last one.
    const again = await runAs(first, () => changeStaffRoleAction(IDLE, form({ userId: first.id, role: "staff" })));
    assert.match(again.error ?? "", /last owner/);
  });

  test("two owners demoting each other at the same moment: one owner always remains", async () => {
    for (let round = 0; round < 3; round += 1) {
      await db.delete(sessions);
      await db.update(users).set({ role: "staff" }).where(eq(users.role, "owner"));
      const a = await owner();
      const b = await owner();
      const browserA = await signInAs(a);
      const browserB = await signInAs(b);

      const results = await Promise.all([
        outcome(() => runAs(browserA, () => changeStaffRoleAction(IDLE, form({ userId: b.id, role: "staff" })))),
        outcome(() => runAs(browserB, () => changeStaffRoleAction(IDLE, form({ userId: a.id, role: "staff" })))),
      ]);

      const owners = await liveOwners();
      assert.equal(owners.length, 1, `round ${round}: exactly one owner left, not ${owners.length}`);
      assert.equal(results.filter((r) => r.value?.ok === true).length, 1, `round ${round}: exactly one demotion landed`);
      // The loser was refused, either at the door (signed out) or inside the lock.
      const loser = results.find((r) => r.value?.ok !== true);
      assert.ok(loser.redirect || loser.value?.error, "the other attempt was refused");
    }
  });

  test("two owners removing each other at the same moment: one owner always remains", async () => {
    const a = await owner();
    const b = await owner();
    const results = await Promise.all([
      outcome(() => runAs(a, () => deactivateStaffAction(IDLE, form({ userId: b.id })))),
      outcome(() => runAs(b, () => deactivateStaffAction(IDLE, form({ userId: a.id })))),
    ]);
    assert.equal((await liveOwners()).length, 1);
    assert.equal(results.filter((r) => r.value?.ok === true).length, 1);
  });

  test("demoting a staff member who is already staff, or a customer, is refused", async () => {
    const boss = await owner();
    const clerk = await staff();
    const customer = await createUser({ password: null });
    const same = await runAs(boss, () => changeStaffRoleAction(IDLE, form({ userId: clerk.id, role: "staff" })));
    assert.match(same.error ?? "", /already staff/);
    const shopper = await runAs(boss, () => changeStaffRoleAction(IDLE, form({ userId: customer.id, role: "owner" })));
    assert.equal(shopper.ok, false);
    assert.equal((await userRow(customer.id)).role, "customer", "a customer is never promoted from here");
    const junk = await runAs(boss, () => changeStaffRoleAction(IDLE, form({ userId: clerk.id, role: "superuser" })));
    assert.equal(junk.ok, false);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Removal and reinstatement
   ──────────────────────────────────────────────────────────────────────────*/

describe("removing and reinstating a login", () => {
  test("removal blocks every way in and keeps the history", async () => {
    const boss = await owner();
    const leaver = await createUser({ role: "staff", ...enrolled() });
    const browser = await signInAs(leaver);
    const pending = await issueAuthToken({ userId: leaver.id, purpose: "staff_invite" });
    // Something they did, which must survive.
    await db.insert(auditLog).values({
      userId: leaver.id, actorEmail: leaver.email, actorRole: "staff", action: "update", entity: "order",
      entityId: 1, summary: "Marked an order fulfilled", occurredAt: Date.now(), createdAt: Date.now(), updatedAt: Date.now(),
    });

    const state = await runAs(boss, () => deactivateStaffAction(IDLE, form({ userId: leaver.id })));
    assert.equal(state.ok, true, state.error ?? "");

    const row = await userRow(leaver.id);
    assert.notEqual(row.deletedAt, null);
    assert.equal(row.role, "staff");
    assert.equal(row.totpEnabledAt, null);
    assert.equal(row.email, leaver.email, "an employment record, not an erasure");
    assert.notEqual(row.passwordHash, leaver.passwordHash, "the old password is gone");
    assert.equal(await sessionCount(leaver.id), 0);
    assert.equal(await runAs(browser, () => getSession()), null);
    assert.equal(await resolveAuthToken(pending.token, "staff_invite"), null, "outstanding links are dead");
    const live = await db.select().from(authTokens).where(eq(authTokens.userId, leaver.id));
    assert.ok(live.every((token) => token.usedAt !== null));

    const history = await db.select().from(auditLog).where(eq(auditLog.userId, leaver.id));
    assert.equal(history.length, 1, "their own audit line is still there");
    assert.equal((await auditFor(leaver.id, "staff.removed")).length, 1);

    // The sign-in form refuses them too, with the old password.
    const { loginAction } = await import("@/lib/auth/actions");
    const attempt = await outcome(() =>
      runAs(null, () => loginAction({ formError: null, fieldErrors: {}, values: {} }, form({ email: leaver.email, password: leaver.password }))),
    );
    assert.equal(attempt.redirect, null, "no session was issued");
    assert.ok(attempt.value?.formError, "refused like a wrong password");
  });

  test("removing another owner demotes them in the same write; removing yourself is refused", async () => {
    const first = await owner();
    const second = await owner();
    const state = await runAs(first, () => deactivateStaffAction(IDLE, form({ userId: second.id })));
    assert.equal(state.ok, true, state.error ?? "");
    const row = await userRow(second.id);
    assert.equal(row.role, "staff", "a removed row never counts as an owner");
    assert.notEqual(row.deletedAt, null);

    const self = await runAs(first, () => deactivateStaffAction(IDLE, form({ userId: first.id })));
    assert.match(self.error ?? "", /your own login/);
    assert.equal((await userRow(first.id)).deletedAt, null);
  });

  test("a customer account cannot be removed from here", async () => {
    const boss = await owner();
    const customer = await createUser({ password: null });
    const state = await runAs(boss, () => deactivateStaffAction(IDLE, form({ userId: customer.id })));
    assert.equal(state.ok, false);
    assert.equal((await userRow(customer.id)).deletedAt, null);
  });

  test("reinstating re-opens the login and sends a fresh invite; a closed customer is never re-opened", async () => {
    const boss = await owner();
    const leaver = await staff({ email: "back@example.test" });
    await runAs(boss, () => deactivateStaffAction(IDLE, form({ userId: leaver.id })));
    const sent = await fakeMail();

    const state = await runAs(boss, () => reinstateStaffAction(IDLE, form({ userId: leaver.id })));
    assert.equal(state.ok, true, state.error ?? "");
    const row = await userRow(leaver.id);
    assert.equal(row.deletedAt, null);
    assert.equal(row.emailVerifiedAt, null);
    assert.equal(row.totpEnabledAt, null, "a fresh enrolment, not the old factor");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "back@example.test");
    assert.equal((await auditFor(leaver.id, "staff.reinstated")).length, 1);

    const closed = await createUser({ password: null, email: "closed-x@account.invalid", deletedAt: Date.now() });
    const refused = await runAs(boss, () => reinstateStaffAction(IDLE, form({ userId: closed.id })));
    assert.equal(refused.ok, false);
    assert.notEqual((await userRow(closed.id)).deletedAt, null);

    const live = await runAs(boss, () => reinstateStaffAction(IDLE, form({ userId: boss.id })));
    assert.equal(live.ok, false, "a live login is not 'reinstated'");
  });

  test("the staff list separates live and removed logins and never lists customers", async () => {
    const boss = await owner({ name: "Olive Owner" });
    const clerk = await staff({ name: "Sam Staff" });
    const gone = await staff({ name: "Gone Staff", deletedAt: Date.now() });
    await createUser({ name: "A Customer", password: null });
    await signInAs(clerk);

    const overview = await runAs(boss, () => listStaff(), { mode: "component" });
    assert.deepEqual(overview.members.map((m) => m.id), [boss.id, clerk.id], "owners first");
    assert.deepEqual(overview.removed.map((m) => m.id), [gone.id]);
    assert.equal(overview.ownerCount, 1);
    assert.equal(overview.members.find((m) => m.id === clerk.id).liveSessions, 1);
    // Postgres bigints and counts arrive as numbers, never strings (P-016).
    for (const member of [...overview.members, ...overview.removed]) {
      for (const key of ["id", "createdAt", "liveSessions"]) assert.equal(typeof member[key], "number", key);
      for (const key of ["lastLoginAt", "emailVerifiedAt", "totpEnabledAt", "inviteExpiresAt", "removedAt", "lastActionAt"]) {
        assert.ok(member[key] === null || typeof member[key] === "number", key);
      }
    }
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Lost authenticator
   ──────────────────────────────────────────────────────────────────────────*/

describe("resetting a lost authenticator", () => {
  test("clears a colleague's factor and signs them out; never your own", async () => {
    const boss = await owner();
    const clerk = await staff();
    await signInAs(clerk);

    const state = await runAs(boss, () => resetStaffTwoFactorAction(IDLE, form({ userId: clerk.id })));
    assert.equal(state.ok, true, state.error ?? "");
    const row = await userRow(clerk.id);
    assert.equal(row.totpEnabledAt, null);
    assert.equal(row.totpSecretEnc, null);
    assert.equal(await sessionCount(clerk.id), 0);
    assert.equal((await auditFor(clerk.id, "staff.second_factor_reset")).length, 1);

    const again = await runAs(boss, () => resetStaffTwoFactorAction(IDLE, form({ userId: clerk.id })));
    assert.match(again.error ?? "", /no authenticator/);

    const self = await runAs(boss, () => resetStaffTwoFactorAction(IDLE, form({ userId: boss.id })));
    assert.match(self.error ?? "", /your own login/);
    assert.notEqual((await userRow(boss.id)).totpEnabledAt, null);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Review fixes
   ──────────────────────────────────────────────────────────────────────────*/

describe("an owner who cannot sign in does not count as an owner", () => {
  test("a login that never took up its invitation cannot be promoted", async () => {
    const boss = await owner();
    const invitee = await staff({ emailVerifiedAt: null, totpEnabledAt: null });
    const state = await runAs(boss, () => changeStaffRoleAction(IDLE, form({ userId: invitee.id, role: "owner" })));
    assert.equal(state.ok, false);
    assert.match(state.error ?? "", /accept/i);
    assert.equal((await userRow(invitee.id)).role, "staff");
  });

  test("the guard counts only owners who can sign in: the last working owner cannot step down or be removed", async () => {
    const boss = await owner();
    // An owner row nobody can use (promoted before this rule, or edited in by hand).
    const ghost = await owner({ emailVerifiedAt: null, totpEnabledAt: null });

    const stepDown = await outcome(() =>
      runAs(boss, () => changeStaffRoleAction(IDLE, form({ userId: boss.id, role: "staff" }))),
    );
    assert.equal(stepDown.redirect, null, "not signed out: nothing changed");
    assert.match(stepDown.value?.error ?? "", /last owner/);
    assert.equal((await userRow(boss.id)).role, "owner");

    const overview = await runAs(boss, () => listStaff(), { mode: "component" });
    assert.equal(overview.ownerCount, 2);
    assert.equal(overview.usableOwnerCount, 1, "the page counts the same way the guard does");

    // The ghost itself may be demoted or removed: it is not what keeps the shop running.
    const demoted = await runAs(boss, () => changeStaffRoleAction(IDLE, form({ userId: ghost.id, role: "staff" })));
    assert.equal(demoted.ok, true, demoted.error ?? "");
  });

  test("the reviewer's lockout: invite a typo, try to promote it, then step down — refused at the promotion", async () => {
    const boss = await owner({ email: "boss@example.test" });
    await fakeMail();
    const browser = await signInAs(boss);
    await runAs(browser, () => inviteStaffAction(IDLE, form({ name: "Typo Person", email: "manger@exmaple.test" })));
    const [newcomer] = await db.select().from(users).where(eq(users.email, "manger@exmaple.test"));

    const promoted = await runAs(browser, () => changeStaffRoleAction(IDLE, form({ userId: newcomer.id, role: "owner" })));
    assert.equal(promoted.ok, false);
    const stepped = await outcome(() =>
      runAs(browser, () => changeStaffRoleAction(IDLE, form({ userId: boss.id, role: "staff" }))),
    );
    assert.match(stepped.value?.error ?? "", /last owner/);
    assert.deepEqual((await liveOwners()).map((row) => row.id), [boss.id]);
  });
});

describe("reinstating ends any session the removed login still had", () => {
  test("a pending session written while the login was removed does not come back to life", async () => {
    const { getEnrolmentSession } = await import("@/lib/auth/session");
    const boss = await owner();
    const leaver = await staff();
    await fakeMail();
    const bossBrowser = await signInAs(boss);
    assert.equal((await runAs(bossBrowser, () => deactivateStaffAction(IDLE, form({ userId: leaver.id })))).ok, true);

    // A sign-in racing the removal lands its pending session after the removal commit.
    const leaverBrowser = await signInAs({ id: leaver.id }, { mfaPending: true, expiresAt: Date.now() + 10 * 60_000 });
    assert.equal(await runAs(leaverBrowser, () => getEnrolmentSession()), null, "dead while removed");

    const back = await runAs(bossBrowser, () => reinstateStaffAction(IDLE, form({ userId: leaver.id })));
    assert.equal(back.ok, true, back.error ?? "");
    assert.equal(await runAs(leaverBrowser, () => getEnrolmentSession()), null, "still dead: the fresh invite is the only way in");
    assert.equal(await sessionCount(leaver.id), 0);
  });
});

describe("a resent link re-checks the caller inside a transaction", () => {
  test("an owner demoted after passing the door check cannot send a set-password link", async () => {
    const first = await owner();
    await owner();
    const clerk = await staff();
    const sent = await fakeMail();
    const firstBrowser = await signInAs(first);

    /* Land the demotion at the exact moment between the door check
       (ownerActor) and the action's own work: the first transaction the
       action opens is preceded by another owner's demotion of `first`. Without
       an in-transaction re-check, the action never opens one and the link goes
       out from someone who is no longer an owner. */
    const { useDatabase: installDatabase } = await import("@/db/client");
    const original = globalThis.__tireshopDb;
    let fired = false;
    installDatabase({
      ...original,
      db: new Proxy(original.db, {
        get(target, property, receiver) {
          if (property === "transaction") {
            return async (callback, config) => {
              if (!fired) {
                fired = true;
                await target.update(users).set({ role: "staff" }).where(eq(users.id, first.id));
              }
              return target.transaction(callback, config);
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    });
    let result;
    try {
      result = await runAs(firstBrowser, () => resendStaffInviteAction(IDLE, form({ userId: clerk.id })));
    } finally {
      installDatabase(original);
    }

    assert.equal(fired, true, "the action re-checked inside a transaction");
    assert.equal(result.ok, false, "a demoted owner's resend went through");
    assert.match(result.error ?? "", /no longer an owner/);
    assert.equal(sent.length, 0, "no link went out");
    assert.equal((await auditFor(clerk.id, "staff.password_link_sent")).length, 0);
  });
});
