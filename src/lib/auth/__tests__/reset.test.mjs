/**
 * Password reset (src/lib/auth/reset.ts, reset-actions.ts, tokens.ts).
 *
 * P-003  the link is never in email_outbox, a log or a dedupe key; owner and
 *        staff cannot use the public flow at all
 * P-045  the same answer for an address with and without an account
 * P-043  a per-recipient cap
 * P-075  single use, expiry, closed account, newer retires older, hash only
 * P-077  the retire-on-change half is in session.test.mjs
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import "../../../test/setup.mjs";
import { createUser, newBrowser, outcome, runAs, setupTestDatabase, signInAs, withEnv } from "../../../test/index.mjs";
import { EMPTY, fakeMail, form, linkIn, tokenOf } from "./helpers.mjs";

setupTestDatabase();

const { eq } = await import("drizzle-orm");
const { db, authTokens, emailOutbox, sessions, users } = await import("@/db");
const { requestPasswordResetAction, resetPasswordAction } = await import("@/lib/auth/reset-actions");
const { isLiveResetToken, completePasswordReset } = await import("@/lib/auth/reset");
const { issueAuthToken, resolveAuthToken } = await import("@/lib/auth/tokens");
const { hashToken } = await import("@/lib/platform/tokens");
const { getSession } = await import("@/lib/auth/session");
const { verifyPassword } = await import("@/lib/auth/password");

async function requestFor(email, ip = "198.51.100.1") {
  return runAs(null, () => requestPasswordResetAction(EMPTY, form({ email })), { headers: { "x-real-ip": ip } });
}

test("a reset link goes to the customer and nowhere else: not the outbox body, not the dedupe key, not the token table", async () => {
  const sent = await fakeMail();
  const customer = await createUser();

  const state = await requestFor(customer.email.toUpperCase());
  assert.match(state.notice, /If that address has an account/);

  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "password_reset");
  assert.equal(sent[0].to, customer.email);
  const link = linkIn(sent[0]);
  assert.match(link, /^http:\/\/localhost:3000\/reset\/[A-Za-z0-9_-]{43}$/);
  const token = tokenOf(link);

  const rows = await db.select().from(emailOutbox);
  assert.equal(rows.length, 1);
  assert.ok(!rows[0].bodyText.includes("/reset/"), "no outbox body contains a reset link (P-003)");
  assert.ok(!rows[0].bodyText.includes(token));
  const [tokenRow] = await db.select().from(authTokens);
  assert.equal(rows[0].dedupeKey, `password_reset:${tokenRow.id}`, "the row id, never the token");
  assert.equal(tokenRow.tokenHash, hashToken(token));
  assert.ok(!Object.values(tokenRow).includes(token), "only the hash is stored");
  assert.equal(tokenRow.requestedIp, "198.51.100.1");

  for (const row of await db.select({ body: emailOutbox.bodyText }).from(emailOutbox)) {
    assert.doesNotMatch(row.body, /\/reset\//);
  }
});

test("an unknown address gets the identical answer and nothing happens", async () => {
  const sent = await fakeMail();
  const customer = await createUser();
  const known = await requestFor(customer.email, "198.51.100.2");
  const unknown = await requestFor("stranger@example.test", "198.51.100.3");
  assert.deepEqual(unknown, known);
  assert.equal(sent.length, 1, "only the real account got mail");
});

test("owner and staff are refused by the public flow: nothing sent, no token, same answer (P-003)", async () => {
  const sent = await fakeMail();
  const owner = await createUser({ role: "owner" });
  const staff = await createUser({ role: "staff" });
  const customerAnswer = await requestFor("nobody@example.test", "198.51.100.4");
  assert.deepEqual(await requestFor(owner.email, "198.51.100.5"), customerAnswer);
  assert.deepEqual(await requestFor(staff.email, "198.51.100.6"), customerAnswer);
  assert.equal(sent.length, 0);
  assert.equal((await db.select().from(authTokens)).length, 0);

  // A token that somehow exists for an owner is refused at the page and the form.
  const stray = await issueAuthToken({ userId: owner.id, purpose: "password_reset" });
  assert.equal(await isLiveResetToken(stray.token), false);
  assert.deepEqual(await completePasswordReset(stray.token, "owner-takeover-attempt"), { ok: false, reason: "invalid" });
});

test("at most three reset emails an hour reach one customer, whatever IPs ask", async () => {
  const sent = await fakeMail();
  const customer = await createUser();
  for (let n = 0; n < 6; n += 1) await requestFor(customer.email, `203.0.113.${n + 10}`);
  assert.equal(sent.length, 3);
});

test("the request form is limited per IP", async () => {
  await fakeMail();
  let last;
  for (let n = 0; n < 6; n += 1) last = await requestFor(`x${n}@example.test`, "203.0.113.99");
  assert.match(last.formError, /Too many reset requests/);
});

test("in production with no SITE_ORIGIN, no link to nowhere is sent", async () => {
  const sent = await fakeMail();
  const customer = await createUser();
  await withEnv({ APP_ENV: "production", SITE_ORIGIN: undefined }, () => requestFor(customer.email));
  assert.equal(sent.length, 0);
});

test("spending a link: new password set, every session ended, signed in here, notified; the link then dies", async () => {
  const sent = await fakeMail();
  const customer = await createUser();
  const elsewhere = await signInAs(customer);
  await requestFor(customer.email);
  const token = tokenOf(linkIn(sent[0]));
  assert.equal(await isLiveResetToken(token), true);

  const browser = newBrowser();
  const done = await runAs(browser, () =>
    outcome(() => resetPasswordAction(EMPTY, form({ token, password: "fresh-password-1", confirm: "fresh-password-1" }))),
  );
  assert.equal(done.redirect, "/account?reset=1");
  assert.equal((await runAs(browser, () => getSession()))?.id, customer.id, "signed in on this device");
  assert.equal(await runAs(elsewhere, () => getSession()), null, "everything else is signed out");
  assert.equal((await db.select().from(sessions).where(eq(sessions.userId, customer.id))).length, 1);

  const [row] = await db.select().from(users).where(eq(users.id, customer.id));
  assert.equal(await verifyPassword("fresh-password-1", row), true);
  assert.notEqual(row.emailVerifiedAt, null, "opening the link proved the mailbox");
  assert.equal(sent.at(-1).kind, "password_changed");

  const replay = await runAs(newBrowser(), () =>
    resetPasswordAction(EMPTY, form({ token, password: "attacker-password", confirm: "attacker-password" })),
  );
  assert.match(replay.formError, /expired or has already been used/);
  assert.equal(await isLiveResetToken(token), false);
});

test("two simultaneous submissions of one link: exactly one changes the password", async () => {
  const customer = await createUser({ password: null });
  const { token } = await issueAuthToken({ userId: customer.id, purpose: "password_reset" });
  const results = await Promise.all(
    ["first-password-1", "second-password-2"].map((password) => completePasswordReset(token, password)),
  );
  assert.equal(results.filter((result) => result.ok).length, 1);
});

test("a newer link retires the older one", async () => {
  const customer = await createUser({ password: null });
  const older = await issueAuthToken({ userId: customer.id, purpose: "password_reset" });
  const newer = await issueAuthToken({ userId: customer.id, purpose: "password_reset" });
  assert.equal(await isLiveResetToken(older.token), false);
  assert.equal(await isLiveResetToken(newer.token), true);
});

test("an expired link, a closed account's link and a link of another purpose are all dead", async () => {
  const customer = await createUser({ password: null });
  const now = Date.now();
  const expired = await issueAuthToken({ userId: customer.id, purpose: "password_reset", now: now - 2 * 3_600_000 });
  assert.equal(await isLiveResetToken(expired.token), false);

  const verify = await issueAuthToken({ userId: customer.id, purpose: "verify_email" });
  assert.equal(await isLiveResetToken(verify.token), false, "a verification link is not a reset link");

  const live = await issueAuthToken({ userId: customer.id, purpose: "password_reset" });
  await db.update(users).set({ deletedAt: now }).where(eq(users.id, customer.id));
  assert.equal(await resolveAuthToken(live.token, "password_reset"), null);
});
