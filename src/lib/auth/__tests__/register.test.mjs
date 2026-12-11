/**
 * Registration, email verification, consent, staff invites and email change
 * (src/lib/auth/actions.ts, register.ts, links.ts, link-actions.ts, mail.ts).
 *
 * P-044  successful registrations count against the limit too
 * P-045  a taken address gets the same answer as a free one; only the mailbox
 *        learns the difference; and a follow-up sign-in with the chosen
 *        password cannot tell them apart either (an unconfirmed account
 *        signs in to nothing)
 * P-063  confirming an address takes the link AND the account's password, so
 *        an account somebody else registered under a stranger's address can
 *        never unlock that stranger's guest orders
 * CASL   consent at sign-up and in the account is an event with its wording:
 *        the swap reminder, as `service_reminders` under
 *        SERVICE_REMINDER_WORDING_V1 — ticked or left clear, both recorded
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import "../../../test/setup.mjs";
import { createUser, newBrowser, outcome, runAs, seedOrder, SESSION_COOKIE, setupTestDatabase, signInAs } from "../../../test/index.mjs";
import { EMPTY, fakeMail, form, linkIn, tokenOf } from "./helpers.mjs";

setupTestDatabase();

const { eq, sql } = await import("drizzle-orm");
const { db, users, consentEvents, sessions, emailOutbox } = await import("@/db");
const { loginAction, registerAction } = await import("@/lib/auth/actions");
const { updateProfileAction, resendVerificationAction } = await import("@/lib/auth/account-actions");
const { confirmEmailVerification, verificationLinkIsLive } = await import("@/lib/auth/links");
const { acceptInviteAction, confirmEmailAction, confirmEmailChangeAction } = await import("@/lib/auth/link-actions");
const { buildAccountExport } = await import("@/lib/account/export");
const { requestPasswordResetAction, resetPasswordAction } = await import("@/lib/auth/reset-actions");
const { issueStaffInvite, issueEmailChange } = await import("@/lib/auth/mail");
const { CONSENT_IDENTITY, PROMOTIONS_WORDING_DRAFT, SERVICE_REMINDER_WORDING_V1, mayContact } = await import("@/lib/compliance/consent");
const { SHOP_IDENTITY_LINE } = await import("@/components/shop/shop-info");
const { verifyPassword } = await import("@/lib/auth/password");
const { getPendingSession, getSession } = await import("@/lib/auth/session");

const CHOSEN = "long-enough-pass";

function registration(email, extra = {}) {
  return form({ name: "Nadia Haddad", email, password: CHOSEN, confirm: CHOSEN, phone: "", ...extra });
}

function signIn(email, password, ip = "192.0.2.50") {
  return runAs(newBrowser({ headers: { "x-real-ip": ip } }), () => outcome(() => loginAction(EMPTY, form({ email, password }))));
}

async function register(email, extra = {}, ip = "198.51.100.1") {
  return runAs(null, () => registerAction(EMPTY, registration(email, extra)), { headers: { "x-real-ip": ip } });
}

async function userByEmail(email) {
  const [row] = await db.select().from(users).where(eq(sql`lower(${users.email})`, email.toLowerCase()));
  return row;
}

test("a new address: the answer is 'check your email', an unverified account exists, and a confirmation link was sent", async () => {
  const sent = await fakeMail();
  const state = await register("Nadia@Example.test", { marketingOptIn: "on" });
  assert.match(state.notice, /Check your email to finish/);
  assert.equal(state.formError, null);

  const created = await userByEmail("nadia@example.test");
  assert.equal(created.email, "nadia@example.test");
  assert.equal(created.role, "customer");
  assert.equal(created.emailVerifiedAt, null);
  assert.equal(created.marketingOptIn, true);

  const [consent] = await db.select().from(consentEvents).where(eq(consentEvents.userId, created.id));
  assert.equal(consent.kind, "service_reminders");
  assert.equal(consent.action, "granted");
  assert.equal(consent.source, "register");
  assert.equal(consent.wording, SERVICE_REMINDER_WORDING_V1);
  assert.equal(consent.ip, "198.51.100.1");

  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "verify_email");
  const first = tokenOf(linkIn(sent[0]));
  assert.match(linkIn(sent[0]), /\/verify\//);

  // Until it is confirmed, the account signs in to nothing — but the right
  // password earns a fresh link, which retires the first.
  assert.match((await signIn("nadia@example.test", CHOSEN)).value.formError, /do not match/);
  assert.equal(sent.length, 2);
  assert.equal(await verificationLinkIsLive(first), false);
  const token = tokenOf(linkIn(sent[1]));

  // The link alone confirms nothing; the wrong password confirms nothing and spends nothing.
  assert.deepEqual(await confirmEmailVerification(token), { ok: false, reason: "wrong_password" });
  assert.deepEqual(await confirmEmailVerification(token, "not-the-password"), { ok: false, reason: "wrong_password" });
  assert.equal(await verificationLinkIsLive(token), true);
  assert.equal((await userByEmail("nadia@example.test")).emailVerifiedAt, null);

  // Link + password, through the form: confirmed, and signed in on this device.
  const browser = newBrowser();
  const done = await runAs(browser, () => outcome(() => confirmEmailAction(EMPTY, form({ token, password: CHOSEN }))));
  assert.equal(done.redirect, "/account?verified=1");
  assert.equal((await runAs(browser, () => getSession()))?.id, created.id);
  assert.notEqual((await userByEmail("nadia@example.test")).emailVerifiedAt, null);
  assert.deepEqual(await confirmEmailVerification(token, CHOSEN), { ok: false, reason: "invalid" }, "a link works once");
  assert.equal((await signIn("nadia@example.test", CHOSEN)).redirect, "/account");

  const [outboxRow] = await db.select().from(emailOutbox);
  assert.ok(!outboxRow.bodyText.includes(token), "the verification link is not stored either");
});

/* Changed deliberately (Wave 3, unit XU): this used to assert that a clear box
   records nothing. The reminder is opt-out, so "left clear" is the answer that
   most needs writing down — it is now a withdrawal under the same wording. */
test("no tick: recorded as a withdrawal under the wording shown, the flag stays off, and no reminder goes", async () => {
  await fakeMail();
  await register("quiet@example.test");
  const created = await userByEmail("quiet@example.test");
  assert.equal(created.marketingOptIn, false);
  const events = await db.select().from(consentEvents);
  assert.equal(events.length, 1);
  assert.deepEqual(
    { userId: events[0].userId, kind: events[0].kind, action: events[0].action, source: events[0].source, wording: events[0].wording },
    { userId: created.id, kind: "service_reminders", action: "withdrawn", source: "register", wording: SERVICE_REMINDER_WORDING_V1 },
  );
  assert.equal(await mayContact("quiet@example.test", "service_reminders"), false);
});

test("a taken address gets the identical answer; nothing changes; the holder is told (P-045)", async () => {
  const sent = await fakeMail();
  const existing = await createUser({ email: "taken@example.test" });
  const fresh = await register("fresh@example.test", {}, "198.51.100.2");
  const taken = await register("TAKEN@example.test", { marketingOptIn: "on" }, "198.51.100.3");
  assert.deepEqual({ ...taken, values: {} }, { ...fresh, values: {} });

  const [row] = await db.select().from(users).where(eq(users.id, existing.id));
  assert.equal(await verifyPassword(existing.password, row), true, "the existing password is untouched");
  assert.equal(row.marketingOptIn, false, "and so is its consent");
  assert.equal((await db.select().from(users)).length, 2, "no second account");

  const toExisting = sent.filter((email) => email.to === "taken@example.test");
  assert.equal(toExisting.length, 1);
  assert.match(toExisting[0].subject, /already have/);
  assert.equal(linkIn(toExisting[0]), null, "it carries no link at all");
});

test("the 'you already have an account' email is capped per recipient, whatever IPs ask", async () => {
  const sent = await fakeMail();
  await createUser({ email: "popular@example.test" });
  for (let n = 0; n < 6; n += 1) {
    const state = await register("popular@example.test", {}, `203.0.113.${n + 40}`);
    assert.match(state.notice ?? "", /Check your email/, "the answer never changes");
  }
  assert.equal(sent.filter((email) => email.to === "popular@example.test").length, 3);
});

test("the sixth registration from one IP in an hour is refused, successes included (P-044)", async () => {
  await fakeMail();
  for (let n = 0; n < 5; n += 1) {
    const state = await register(`person${n}@example.test`, {}, "203.0.113.5");
    assert.match(state.notice ?? "", /Check your email/, `registration ${n + 1}`);
  }
  const sixth = await register("person6@example.test", {}, "203.0.113.5");
  assert.match(sixth.formError, /Too many accounts/);
  assert.equal(await userByEmail("person6@example.test"), undefined);
});

/** The REMINDER_CONSENT_WORDING constant a form declares, its string literals joined. */
function wordingIn(file) {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const expression = /const REMINDER_CONSENT_WORDING =([\s\S]*?);\r?\n/.exec(source)?.[1];
  assert.ok(expression, `${file} declares REMINDER_CONSENT_WORDING`);
  return { source, wording: [...expression.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) => JSON.parse(`"${match[1]}"`)).join("") };
}

/* Rewritten deliberately (Wave 3, unit XU): the forms now record the reminder
   as `service_reminders` under SERVICE_REMINDER_WORDING_V1, which includes
   who is asking (CONSENT_IDENTITY). */
test("both reminder boxes show exactly the wording recorded as consent: the sentence, who is asking, and the privacy policy", () => {
  assert.equal(SHOP_IDENTITY_LINE, CONSENT_IDENTITY, "the client-side identity line is the server's");
  for (const file of ["../../../components/auth/RegisterForm.tsx", "../../../components/account/ProfileForm.tsx"]) {
    const { source, wording } = wordingIn(file);
    assert.equal(SERVICE_REMINDER_WORDING_V1, `${wording} ${CONSENT_IDENTITY} (service-reminders v1)`, `${file}: the recorded words are the words on screen`);
    assert.match(source, /label=\{REMINDER_CONSENT_WORDING\}|\{REMINDER_CONSENT_WORDING\}/, `${file} renders the sentence`);
    assert.match(source, /\{SHOP_IDENTITY_LINE\}/, `${file} shows who is asking`);
    assert.match(source, /href="\/privacy"/, `${file} links the privacy policy`);
    assert.ok(!source.includes("promotions") && !source.includes(PROMOTIONS_WORDING_DRAFT.slice(0, 30)), `${file} never offers promotions`);
  }
});

test("the account toggle records a withdrawal and a grant, each with its wording", async () => {
  const customer = await createUser({ marketingOptIn: false });
  const browser = await signInAs(customer);
  const save = (optIn) =>
    runAs(browser, () => updateProfileAction(EMPTY, form({ name: "Pat Kim", phone: "", city: "", ...(optIn ? { marketingOptIn: "on" } : {}) })));

  await save(true);
  await save(true); // no change, no event
  await save(false);
  const events = await db.select().from(consentEvents).where(eq(consentEvents.userId, customer.id)).orderBy(consentEvents.id);
  assert.deepEqual(events.map((event) => [event.action, event.source]), [["granted", "account"], ["withdrawn", "account"]]);
  for (const event of events) {
    assert.equal(event.kind, "service_reminders");
    assert.equal(event.wording, SERVICE_REMINDER_WORDING_V1);
  }
  assert.equal((await db.select().from(users).where(eq(users.id, customer.id)))[0].marketingOptIn, false);
});

test("resend verification: sends a fresh link, retires the old one, and is capped", async () => {
  const sent = await fakeMail();
  const customer = await createUser();
  const browser = await signInAs(customer);
  const first = await runAs(browser, () => resendVerificationAction());
  assert.match(first.notice, /on its way/);
  const firstToken = tokenOf(linkIn(sent[0]));
  await runAs(browser, () => resendVerificationAction());
  assert.deepEqual(await confirmEmailVerification(firstToken, customer.password), { ok: false, reason: "invalid" }, "the older link was retired");
  await runAs(browser, () => resendVerificationAction());
  const capped = await runAs(browser, () => resendVerificationAction());
  assert.match(capped.formError, /sent a few already/);
});

test("staff invite: the link sets the first password, confirms the address, and leads to enrolment — not /admin", async () => {
  const sent = await fakeMail();
  const staff = await createUser({ role: "staff", password: null, email: "new.tech@example.test" });
  assert.deepEqual(await issueStaffInvite(staff.id, "someone.else@example.test"), { sent: false, reason: "invalid" });
  assert.deepEqual(await issueStaffInvite(staff.id, "new.tech@example.test"), { sent: true });
  const token = tokenOf(linkIn(sent[0]));
  assert.match(linkIn(sent[0]), /\/invite\//);

  const browser = newBrowser();
  const result = await runAs(browser, () =>
    outcome(() => acceptInviteAction(EMPTY, form({ token, password: "tech-password-1", confirm: "tech-password-1" }))),
  );
  assert.equal(result.redirect, "/login/two-factor");
  assert.equal(await runAs(browser, () => getSession()), null, "a pending session: no admin yet");
  assert.equal((await runAs(browser, () => getPendingSession()))?.user.id, staff.id);

  const [row] = await db.select().from(users).where(eq(users.id, staff.id));
  assert.equal(await verifyPassword("tech-password-1", row), true);
  assert.notEqual(row.emailVerifiedAt, null);

  const again = await runAs(newBrowser(), () => acceptInviteAction(EMPTY, form({ token, password: "hijack-password", confirm: "hijack-password" })));
  assert.match(again.formError, /expired or has already been used/);
});

test("email change: refused onto a taken address; confirmed from the new mailbox; old address told; everyone signed out", async () => {
  const sent = await fakeMail();
  const customer = await createUser({ email: "old@example.test" });
  await createUser({ email: "taken2@example.test" });
  const browser = await signInAs(customer);

  assert.deepEqual(await issueEmailChange(customer.id, "Taken2@example.test"), { sent: false, reason: "in_use" });
  assert.deepEqual(await issueEmailChange(customer.id, "not an address"), { sent: false, reason: "invalid" });
  assert.deepEqual(await issueEmailChange(customer.id, "New@Example.test"), { sent: true });
  assert.equal(sent[0].to, "new@example.test");
  const token = tokenOf(linkIn(sent[0]));

  // The new mailbox alone moves nothing: the account's password is needed too, and a wrong one spends nothing.
  const bare = await runAs(newBrowser(), () => confirmEmailChangeAction(EMPTY, form({ token })));
  assert.ok(bare.fieldErrors.password);
  const wrong = await runAs(newBrowser(), () => confirmEmailChangeAction(EMPTY, form({ token, password: "guess-guess-guess" })));
  assert.ok(wrong.fieldErrors.password);
  assert.equal((await db.select().from(users).where(eq(users.id, customer.id)))[0].email, "old@example.test");

  const done = await runAs(newBrowser(), () => outcome(() => confirmEmailChangeAction(EMPTY, form({ token, password: customer.password }))));
  assert.equal(done.redirect, "/login?emailChanged=1");
  const [row] = await db.select().from(users).where(eq(users.id, customer.id));
  assert.equal(row.email, "new@example.test");
  assert.notEqual(row.emailVerifiedAt, null);
  assert.equal(await runAs(browser, () => getSession()), null, "signed out everywhere");
  assert.equal((await db.select().from(sessions).where(eq(sessions.userId, customer.id))).length, 0);
  const notice = sent.find((email) => email.to === "old@example.test");
  assert.equal(notice?.kind, "email_changed_notice");

  const replay = await runAs(newBrowser(), () => confirmEmailChangeAction(EMPTY, form({ token, password: customer.password })));
  assert.match(replay.formError, /expired or has already been used/);
  void SESSION_COOKIE;
});

test("P-045, one request later: signing in with the password just 'registered' fails the same way for a taken and a free address", async () => {
  await fakeMail();
  await createUser({ email: "victim@example.test", emailVerifiedAt: Date.now() });
  const PW = "attacker-chosen-pass";
  const reg = (email) =>
    runAs(null, () => registerAction(EMPTY, form({ name: "Probe", email, password: PW, confirm: PW, phone: "" })), { headers: { "x-real-ip": "203.0.113.70" } });
  const taken = await reg("victim@example.test");
  const free = await reg("stranger@example.test");
  assert.equal(taken.notice, free.notice);
  assert.doesNotMatch(taken.notice, /straight away/);

  const afterTaken = await signIn("victim@example.test", PW, "203.0.113.71");
  const afterFree = await signIn("stranger@example.test", PW, "203.0.113.72");
  assert.equal(afterTaken.redirect, null);
  assert.equal(afterFree.redirect, null);
  assert.equal(afterTaken.value.formError, afterFree.value.formError, "identical words");
  assert.deepEqual(afterTaken.value.fieldErrors, afterFree.value.fieldErrors);
});

test("an unconfirmed account that signs in with the right password gets a fresh link by email, capped per account", async () => {
  const sent = await fakeMail();
  const customer = await createUser({ email: "late@example.test" });
  for (let n = 0; n < 5; n += 1) {
    const result = await signIn("late@example.test", customer.password, `198.51.100.${120 + n}`);
    assert.match(result.value.formError, /do not match/);
  }
  const links = sent.filter((email) => email.kind === "verify_email" && email.to === "late@example.test");
  assert.equal(links.length, 3, "three an hour, however many sign-ins");
  // A wrong password sends nothing.
  await signIn("late@example.test", "wrong-wrong-wrong", "198.51.100.130");
  assert.equal(sent.filter((email) => email.to === "late@example.test").length, 3);

  // The newest link, with the password, finishes it.
  const token = tokenOf(linkIn(links.at(-1)));
  assert.equal((await confirmEmailVerification(token, customer.password)).ok, true);
  assert.equal((await signIn("late@example.test", customer.password, "198.51.100.131")).redirect, "/account");
});

test("pre-registering a stranger's address cannot unlock their guest orders, even when they or their mail scanner open the link", async () => {
  const sent = await fakeMail();
  // The stranger checked out as a guest earlier.
  await seedOrder({ userId: null, name: "Vera Victim", email: "vera@example.test", phone: "647-555-0199", notes: "gate code 4471", status: "fulfilled", staffNote: "pays cash" });

  // Somebody registers the stranger's address with a password of their own.
  const PW = "attacker-chosen-pass";
  await runAs(null, () => registerAction(EMPTY, form({ name: "Vera", email: "vera@example.test", password: PW, confirm: PW, phone: "" })), { headers: { "x-real-ip": "203.0.113.9" } });
  const mail = sent.find((email) => email.kind === "verify_email" && email.to === "vera@example.test");
  const token = tokenOf(linkIn(mail));

  // The stranger's mail scanner opens the page (a GET spends nothing) and submits it blind.
  assert.equal(await verificationLinkIsLive(token), true);
  assert.equal(await verificationLinkIsLive(token), true, "still live after being opened");
  const scanner = await runAs(newBrowser(), () => confirmEmailAction(EMPTY, form({ token })));
  assert.ok(scanner.fieldErrors.password);
  // The stranger tries a password of their own: not the account's, so nothing.
  const stranger = await runAs(newBrowser(), () => confirmEmailAction(EMPTY, form({ token, password: "veras-own-password" })));
  assert.match(stranger.fieldErrors.password[0], /not the password/);

  const squatter = await userByEmail("vera@example.test");
  assert.equal(squatter.emailVerifiedAt, null);
  // The registrant cannot sign in, and the account's export would not show the guest order anyway.
  assert.equal((await signIn("vera@example.test", PW, "203.0.113.10")).redirect, null);
  const data = await buildAccountExport(squatter.id);
  assert.equal(data.orders.length, 0);
  assert.deepEqual(data.guestOrdersUnderThisEmail, { included: false, count: 1 });
  assert.ok(!JSON.stringify(data).includes("647-555-0199") && !JSON.stringify(data).includes("pays cash"));

  // The mailbox's owner takes the address back with "forgotten password": the link proves the
  // mailbox and they choose the password, so now both are theirs.
  await runAs(null, () => requestPasswordResetAction(EMPTY, form({ email: "vera@example.test" })), { headers: { "x-real-ip": "198.51.100.200" } });
  const reset = sent.find((email) => email.kind === "password_reset" && email.to === "vera@example.test");
  const resetToken = tokenOf(linkIn(reset));
  const done = await runAs(newBrowser(), () =>
    outcome(() => resetPasswordAction(EMPTY, form({ token: resetToken, password: "veras-own-password", confirm: "veras-own-password" }))),
  );
  assert.ok(done.redirect);
  assert.notEqual((await userByEmail("vera@example.test")).emailVerifiedAt, null);
  assert.equal((await signIn("vera@example.test", PW, "203.0.113.11")).redirect, null, "the registrant's password is dead");
  const own = await buildAccountExport(squatter.id);
  assert.equal(own.orders.length, 1, "the real owner sees their guest order");
  assert.equal(own.orders[0].contact.phone, "647-555-0199");
  assert.equal(own.orders[0].shopNote, null, "the shop's internal note on a GUEST order is not in the self-serve file");
});
