/**
 * Acting as somebody: real session rows, and requests that carry them.
 *
 *   const owner = await createUser({ role: "owner" });
 *   const result = await runAs(owner, () => refundOrder(formData));
 *
 * runAs() signs the user in exactly the way src/lib/auth/session.ts reads a
 * session — a random token in the fh_session cookie, its SHA-256 in
 * sessions.token_hash (hashToken from src/lib/platform/tokens.ts) — and runs
 * the function as one request from that user's browser. getSession(),
 * requireUser() and requireRole() inside it therefore resolve a real row, and
 * the authorisation code under test is the code production runs.
 *
 * Each runAs() is its own request (AsyncLocalStorage, see ./next-stubs.mjs),
 * so a customer and the owner can act at the same time without sharing
 * cookies. To make several requests from ONE browser — sign in, act, sign
 * out, try again — make the browser once and pass it:
 *
 *   const browser = await signInAs(customer);     // or newBrowser()
 *   await runAs(browser, () => signOutAction());
 *   assert.equal(browser.cookie(SESSION_COOKIE), null);
 */

import { randomBytes } from "node:crypto";

import { SESSION_COOKIE } from "./fixtures.mjs";
import { currentRequest, TestBrowser, TestRequest, withRequest } from "./next-stubs.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

/** A browser with nothing in it, or with the cookies and headers given. */
export function newBrowser({ cookies = {}, headers = {} } = {}) {
  return new TestBrowser({ cookies, headers });
}

/**
 * Creates a session row for `user` and puts its cookie in a browser.
 *
 * Options:
 *   browser      the browser to sign in (default: a new one; pass
 *                `"current"` to use the current request's, which is what an
 *                older single-actor test wants)
 *   mfaPending   the half-signed-in state between password and second factor
 *   expiresAt    ms; default 30 days from now. Pass a past time for an expired session.
 *   userAgent, ip
 *
 * Returns the browser, with `session: { id, token }` attached.
 */
export async function signInAs(user, options = {}) {
  if (!user || !Number.isInteger(user.id)) throw new Error("signInAs needs a user row (from createUser)");
  const { db, sessions } = await import("@/db");
  const { hashToken } = await import("@/lib/platform/tokens");

  /* 64 hex characters. Satisfies both the hex-only shape check session.ts
     had and the base64url one (looksLikeToken) it is moving to. */
  const token = randomBytes(32).toString("hex");
  const now = Date.now();
  const expiresAt = options.expiresAt ?? now + 30 * DAY_MS;

  const [row] = await db
    .insert(sessions)
    .values({
      tokenHash: hashToken(token),
      userId: user.id,
      expiresAt,
      mfaPending: options.mfaPending ?? false,
      userAgent: options.userAgent ?? "node-test",
      ip: options.ip ?? "127.0.0.1",
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: sessions.id });

  const browser = options.browser === "current" ? currentRequest().browser : (options.browser ?? newBrowser());
  browser.setCookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", path: "/", expires: new Date(expiresAt) });
  return Object.assign(browser, { session: { id: row.id, token } });
}

/**
 * Runs `fn` as one request.
 *
 *   actor     null / undefined   an anonymous visitor (a fresh browser)
 *             a user row         that user, freshly signed in
 *             a TestBrowser      whoever that browser is signed in as
 *   options   headers            request headers (e.g. { "x-forwarded-for": "203.0.113.9" })
 *             mode               "action" (default) or "component": in a
 *                                component, writing a cookie throws, as in Next
 *
 * Resolves to fn's value. Next's redirect() and notFound() arrive as thrown
 * RedirectError / HttpFallbackError; wrap in outcome() (./next-stubs.mjs) to
 * get them as data instead. after() callbacks run before this resolves.
 *
 * Passing a user row writes a sessions row first. For a "nothing changed"
 * assertion, sign in BEFORE taking the snapshot and pass the browser:
 *
 *   const browser = await signInAs(customer);
 *   const before = await snapshotTables();
 *   await runAs(browser, () => refundOrder(form));
 *   assert.deepEqual(await snapshotTables(), before);
 */
export async function runAs(actor, fn, { headers = {}, mode = "action" } = {}) {
  let browser;
  if (actor instanceof TestBrowser) browser = actor;
  else if (actor === null || actor === undefined) browser = newBrowser();
  else browser = await signInAs(actor);

  return withRequest(new TestRequest(browser, { headers, mode }), fn);
}
