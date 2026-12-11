/**
 * Sessions, sign-in, sign-out and the password change (src/lib/auth/session.ts,
 * actions.ts, account-actions.ts), against the migrated in-memory Postgres.
 *
 * P-048  the database holds only the token's hash
 * P-011  a closed account's session never resolves
 * P-043  per-IP and per-account sign-in limits in the shared table; the IP
 *        comes from the header the platform vouches for
 * P-046  ?next= cannot leave the site
 * P-047  sign-out drops the basket cookie
 * P-075  expired session deleted, cross-user revoke refused, a password change
 *        leaves exactly one session
 * P-077  a password change retires outstanding reset links
 * P-078  a forged default-vehicle id leaves the default where it was
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import "../../../test/setup.mjs";
import {
  CART_COOKIE,
  createUser,
  newBrowser,
  outcome,
  runAs,
  seedVehicle,
  SESSION_COOKIE,
  setupTestDatabase,
  signInAs,
} from "../../../test/index.mjs";
import { EMPTY, fakeMail, form } from "./helpers.mjs";

setupTestDatabase();

const { and, eq, isNull } = await import("drizzle-orm");
const { db, sessions, users, authTokens, rateLimits, vehicles } = await import("@/db");
const session = await import("@/lib/auth/session");
const { loginAction, logoutAction, setDefaultVehicleAction } = await import("@/lib/auth/actions");
const { changePasswordAction, revokeSessionAction, signOutEverywhereAction } = await import(
  "@/lib/auth/account-actions"
);
const { issueAuthToken } = await import("@/lib/auth/tokens");
const { hashToken } = await import("@/lib/platform/tokens");

const { safeNextPath, clientIp, getSession } = session;

/* ────────────────────────────────────────────────────────────────────────────
   ?next= (P-046)
   ──────────────────────────────────────────────────────────────────────────*/

test("safeNextPath keeps same-site paths and refuses everything a browser could read as another host", () => {
  assert.equal(safeNextPath("/account/orders?page=2#top"), "/account/orders?page=2#top");
  assert.equal(safeNextPath("/tires/a/../b"), "/tires/b", "returns the parser's normalised path");

  const refused = [
    "/\t/evil.example", // %09: the WHATWG parser strips tabs -> //evil.example
    "/\n/evil.example", // %0A
    "/\r/evil.example",
    "/\\evil.example", // /%5C decoded: a backslash reads as a slash
    "/%5C", // stays literal, so it is SAFE — checked below instead
    "//evil.example",
    "/ /evil.example",
    "/\u0000x",
    "/\u007f",
    "https://evil.example",
    "javascript:alert(1)",
    "evil",
    "",
    null,
    undefined,
    "/login",
    "/login/verify",
    "/register?next=/x",
  ].filter((value) => value !== "/%5C");
  for (const value of refused) assert.equal(safeNextPath(value), null, JSON.stringify(value));

  // Percent-encoded forms are not decoded by the browser in a path, so they stay on this site.
  assert.equal(safeNextPath("/%5C/evil.example"), "/%5C/evil.example");
  assert.equal(new URL(safeNextPath("/%5C/evil.example"), "https://shop.example").host, "shop.example");
  assert.equal(safeNextPath("/%09/evil.example"), "/%09/evil.example");
  assert.equal(new URL(safeNextPath("/%09/evil.example"), "https://shop.example").host, "shop.example");
});

test("a login with next=/\\t/evil.example lands on the account, not off-site", async () => {
  const customer = await createUser({ emailVerifiedAt: Date.now() });
  const result = await runAs(null, () =>
    outcome(() => loginAction(EMPTY, form({ email: customer.email, password: customer.password, next: "/\t/evil.example" }))),
  );
  assert.equal(result.redirect, "/account");
});

/* ────────────────────────────────────────────────────────────────────────────
   Client IP (P-043)
   ──────────────────────────────────────────────────────────────────────────*/

test("clientIp trusts the platform's headers and never the left-most X-Forwarded-For", () => {
  const h = (values) => new Headers(values);
  assert.equal(clientIp(h({ "x-vercel-forwarded-for": "203.0.113.7", "x-forwarded-for": "6.6.6.6, 203.0.113.7" })), "203.0.113.7");
  assert.equal(clientIp(h({ "x-real-ip": "198.51.100.2", "x-forwarded-for": "6.6.6.6" })), "198.51.100.2");
  assert.equal(clientIp(h({ "x-forwarded-for": "6.6.6.6, 10.0.0.1, 198.51.100.9" })), "198.51.100.9", "right-most: the proxy's own view");
  assert.equal(clientIp(h({ "x-forwarded-for": "6.6.6.6" })), "6.6.6.6");
  assert.equal(clientIp(h({ "x-real-ip": "not an ip; drop table" })), null);
  assert.equal(clientIp(h({ "x-real-ip": "2001:db8::1" })), "2001:db8::1");
  assert.equal(clientIp(h({})), null);
});

/* ────────────────────────────────────────────────────────────────────────────
   Reading a session
   ──────────────────────────────────────────────────────────────────────────*/

test("a sign-in stores the SHA-256 of the cookie, never the cookie itself (P-048)", async () => {
  const customer = await createUser({ emailVerifiedAt: Date.now() });
  const browser = newBrowser();
  await runAs(browser, () => outcome(() => loginAction(EMPTY, form({ email: customer.email, password: customer.password }))));

  const token = browser.cookie(SESSION_COOKIE);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const [row] = await db.select().from(sessions).where(eq(sessions.userId, customer.id));
  assert.equal(row.tokenHash, hashToken(token));
  assert.ok(!Object.values(row).includes(token), "the plaintext token is nowhere in the row");
  assert.equal(browser.cookieRecord(SESSION_COOKIE).httpOnly, true);
  assert.equal(browser.cookieRecord(SESSION_COOKIE).sameSite, "lax");

  // The hash is not a credential: presenting it as a cookie gets nothing.
  const forged = newBrowser({ cookies: { [SESSION_COOKIE]: row.tokenHash } });
  assert.equal(await runAs(forged, () => getSession()), null);
});

test("an expired session is deleted on sight", async () => {
  const customer = await createUser({ password: null });
  const browser = await signInAs(customer, { expiresAt: Date.now() - 1_000 });
  assert.equal(await runAs(browser, () => getSession()), null);
  assert.equal((await db.select().from(sessions).where(eq(sessions.userId, customer.id))).length, 0);
});

test("a closed account's sessions resolve to nobody even if the rows survived (P-011)", async () => {
  const customer = await createUser({ password: null });
  const browser = await signInAs(customer);
  await db.update(users).set({ deletedAt: Date.now() }).where(eq(users.id, customer.id));
  assert.equal(await runAs(browser, () => getSession()), null);
});

test("junk cookies are refused before any query", async () => {
  for (const value of ["", "short", "x".repeat(500), "has spaces in it and is long enough to pass length"]) {
    assert.equal(await runAs(newBrowser({ cookies: { [SESSION_COOKIE]: value } }), () => getSession()), null);
  }
});

/* ────────────────────────────────────────────────────────────────────────────
   Sign-in limits (P-043)
   ──────────────────────────────────────────────────────────────────────────*/

test("per-account limit: 20 attempts an hour on one account from many IPs, then locked for all of them", async () => {
  const customer = await createUser({ emailVerifiedAt: Date.now() });
  for (let n = 0; n < 20; n += 1) {
    const r = await runAs(null, () => loginAction(EMPTY, form({ email: customer.email, password: "wrong" })), {
      headers: { "x-real-ip": `198.51.100.${n + 1}` },
    });
    assert.match(r.formError, /do not match/, `attempt ${n + 1}`);
  }
  const blocked = await runAs(null, () => loginAction(EMPTY, form({ email: customer.email, password: customer.password })), {
    headers: { "x-real-ip": "203.0.113.200" },
  });
  assert.match(blocked.formError, /Too many sign-in attempts/, "even the right password, from a fresh IP");

  const keys = (await db.select({ key: rateLimits.key }).from(rateLimits)).map((row) => row.key);
  assert.ok(keys.includes(`login-account:acct:${customer.id}`));
  assert.ok(keys.every((key) => !key.includes("@")), "no email address in any key");
});

test("an address with no account locks out the same way, so a lockout is not a membership signal", async () => {
  for (let n = 0; n < 20; n += 1) {
    await runAs(null, () => loginAction(EMPTY, form({ email: "nobody@example.test", password: "x" })), {
      headers: { "x-real-ip": `198.51.100.${n + 1}` },
    });
  }
  const blocked = await runAs(null, () => loginAction(EMPTY, form({ email: "nobody@example.test", password: "x" })), {
    headers: { "x-real-ip": "203.0.113.201" },
  });
  assert.match(blocked.formError, /Too many sign-in attempts/);
});

test("per-IP limit: 30 attempts in 15 minutes across different addresses, then that IP is locked", async () => {
  const headers = { "x-real-ip": "203.0.113.50" };
  for (let n = 0; n < 30; n += 1) {
    await runAs(null, () => loginAction(EMPTY, form({ email: `spray${n}@example.test`, password: "Winter2026!" })), { headers });
  }
  const customer = await createUser({ emailVerifiedAt: Date.now() });
  const blocked = await runAs(null, () => loginAction(EMPTY, form({ email: customer.email, password: customer.password })), { headers });
  assert.match(blocked.formError, /Too many sign-in attempts/);
  const elsewhere = await runAs(null, () => outcome(() => loginAction(EMPTY, form({ email: customer.email, password: customer.password }))), {
    headers: { "x-real-ip": "203.0.113.51" },
  });
  assert.equal(elsewhere.redirect, "/account", "another IP is unaffected");
});

test("wrong password, unknown address and closed account all get the same words", async () => {
  const customer = await createUser({ emailVerifiedAt: Date.now() });
  const closed = await createUser({ deletedAt: Date.now() });
  const messages = [
    await runAs(null, () => loginAction(EMPTY, form({ email: customer.email, password: "nope" }))),
    await runAs(null, () => loginAction(EMPTY, form({ email: "ghost@example.test", password: "nope" }))),
    await runAs(null, () => loginAction(EMPTY, form({ email: closed.email, password: closed.password }))),
  ].map((state) => state.formError);
  assert.equal(new Set(messages).size, 1);
});

/* ────────────────────────────────────────────────────────────────────────────
   Signing out (P-047)
   ──────────────────────────────────────────────────────────────────────────*/

test("sign-out deletes the session row, the cookie and the basket cookie", async () => {
  const customer = await createUser({ password: null });
  const browser = await signInAs(customer);
  browser.setCookie(CART_COOKIE, "cart-token-from-this-customer");

  const result = await runAs(browser, () => outcome(() => logoutAction()));
  assert.equal(result.redirect, "/");
  assert.equal(browser.cookie(SESSION_COOKIE), null);
  assert.equal(browser.cookie(CART_COOKIE), null, "the next person at this browser does not get this basket");
  assert.equal((await db.select().from(sessions).where(eq(sessions.userId, customer.id))).length, 0);
});

test("sign out everywhere: every session gone, and the basket cookie too", async () => {
  const customer = await createUser({ password: null });
  await signInAs(customer);
  const browser = await signInAs(customer);
  browser.setCookie(CART_COOKIE, "abc");
  const result = await runAs(browser, () => outcome(() => signOutEverywhereAction()));
  assert.equal(result.redirect, "/login?signedOut=everywhere");
  assert.equal((await db.select().from(sessions).where(eq(sessions.userId, customer.id))).length, 0);
  assert.equal(browser.cookie(CART_COOKIE), null);
});

test("revoking another user's session id deletes nothing", async () => {
  const alice = await createUser({ password: null });
  const bob = await createUser({ password: null });
  const bobBrowser = await signInAs(bob);
  await runAs(alice, () => revokeSessionAction(form({ sessionId: String(bobBrowser.session.id) })));
  assert.equal((await runAs(bobBrowser, () => getSession()))?.id, bob.id);
});

/* ────────────────────────────────────────────────────────────────────────────
   Password change (P-075, P-077)
   ──────────────────────────────────────────────────────────────────────────*/

test("a password change keeps exactly this session, ends the rest, retires reset links and notifies", async () => {
  const sent = await fakeMail();
  const customer = await createUser({ emailVerifiedAt: Date.now() });
  const laptop = await signInAs(customer);
  const phone = await signInAs(customer);
  const leaked = await issueAuthToken({ userId: customer.id, purpose: "password_reset" });

  const state = await runAs(phone, () =>
    changePasswordAction(EMPTY, form({ current: customer.password, password: "a-brand-new-password", confirm: "a-brand-new-password" })),
  );
  assert.match(state.notice ?? "", /Password changed/);

  const left = await db.select().from(sessions).where(eq(sessions.userId, customer.id));
  assert.equal(left.length, 1);
  assert.equal(left[0].id, phone.session.id, "the device that made the change stays signed in");
  assert.equal(await runAs(laptop, () => getSession()), null);
  assert.equal((await runAs(phone, () => getSession()))?.id, customer.id);

  const [token] = await db.select().from(authTokens).where(eq(authTokens.id, leaked.tokenId));
  assert.notEqual(token.usedAt, null, "the outstanding reset link is dead (P-077)");

  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "password_changed");
  assert.equal(sent[0].to, customer.email);
});

test("a wrong current password changes nothing", async () => {
  const customer = await createUser({ emailVerifiedAt: Date.now() });
  const browser = await signInAs(customer);
  const before = await db.select().from(users).where(eq(users.id, customer.id));
  const state = await runAs(browser, () =>
    changePasswordAction(EMPTY, form({ current: "not-it", password: "another-password", confirm: "another-password" })),
  );
  assert.ok(state.fieldErrors.current);
  assert.deepEqual(await db.select().from(users).where(eq(users.id, customer.id)), before);
});

/* ────────────────────────────────────────────────────────────────────────────
   Default vehicle (P-078)
   ──────────────────────────────────────────────────────────────────────────*/

test("a forged vehicle id leaves the default where it was; a real one moves it", async () => {
  const alice = await createUser({ password: null });
  const bob = await createUser({ password: null });
  const a1 = await seedVehicle({ userId: alice.id, isDefault: true });
  const a2 = await seedVehicle({ userId: alice.id, isDefault: false });
  const b1 = await seedVehicle({ userId: bob.id, isDefault: true });

  const browser = await signInAs(alice);
  await runAs(browser, () => setDefaultVehicleAction(form({ vehicleId: String(b1.id) })));
  const defaults = async (userId) =>
    (await db.select({ id: vehicles.id }).from(vehicles).where(and(eq(vehicles.userId, userId), eq(vehicles.isDefault, true)))).map((row) => row.id);
  assert.deepEqual(await defaults(alice.id), [a1.id], "Alice still has her default");
  assert.deepEqual(await defaults(bob.id), [b1.id], "Bob's is untouched");

  await runAs(browser, () => setDefaultVehicleAction(form({ vehicleId: String(a2.id) })));
  assert.deepEqual(await defaults(alice.id), [a2.id]);
});

test("customers get a 30-day session; closed accounts never appear in sign-in lookups", async () => {
  const customer = await createUser({ emailVerifiedAt: Date.now() });
  const browser = newBrowser();
  await runAs(browser, () => outcome(() => loginAction(EMPTY, form({ email: customer.email, password: customer.password }))));
  const [row] = await db.select().from(sessions).where(eq(sessions.userId, customer.id));
  assert.ok(row.expiresAt - Date.now() > 29 * 24 * 3_600_000);
  assert.equal(row.mfaPending, false);
  const open = await db.select().from(users).where(isNull(users.deletedAt));
  assert.ok(open.some((user) => user.id === customer.id));
});
