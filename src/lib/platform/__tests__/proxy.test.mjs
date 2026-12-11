/**
 * src/proxy.ts (P-050, P-093): the per-request Content-Security-Policy, the
 * cookie-presence bounce for /admin and /account (unchanged from the old
 * middleware), and the pathname header server components read.
 */

import "../../../test/setup.mjs";

import assert from "node:assert/strict";
import { test } from "node:test";

import { withEnv } from "../../../test/index.mjs";

const { NextRequest } = await import("next/server");
const { config, contentSecurityPolicy, proxy } = await import("@/proxy");

function request(path, cookie) {
  return new NextRequest(`https://shop.example${path}`, {
    headers: cookie ? { cookie } : {},
  });
}

/** The policy as a map of directive -> sources. */
function directives(policy) {
  return new Map(
    policy.split(";").map((part) => {
      const [name, ...sources] = part.trim().split(/\s+/);
      return [name, sources];
    }),
  );
}

/** The request headers NextResponse.next() forwards to the page, as Next's own adapter reads them. */
function forwarded(response, name) {
  return response.headers.get(`x-middleware-request-${name}`);
}

test("the production policy: nonce + strict-dynamic scripts, nothing framed, nothing framing", () => {
  const policy = directives(contentSecurityPolicy({ nonce: "abc123", development: false }));
  assert.deepEqual(policy.get("script-src"), ["'self'", "'nonce-abc123'", "'strict-dynamic'"]);
  assert.equal(policy.get("script-src").includes("'unsafe-eval'"), false, "no eval in production");
  assert.equal(policy.get("script-src").includes("'unsafe-inline'"), false);
  assert.deepEqual(policy.get("frame-ancestors"), ["'none'"]);
  assert.deepEqual(policy.get("object-src"), ["'none'"]);
  assert.deepEqual(policy.get("base-uri"), ["'none'"]);
  assert.deepEqual(policy.get("form-action"), ["'self'"]);
  assert.deepEqual(policy.get("connect-src"), ["'self'"]);
  assert.deepEqual(policy.get("img-src"), ["'self'", "data:", "blob:"]);
  assert.deepEqual(policy.get("font-src"), ["'self'"]);
  assert.ok(policy.has("upgrade-insecure-requests"));
  assert.equal(policy.has("report-uri"), false);
});

test("development adds only what next dev needs: eval for React's overlays, a websocket for HMR", () => {
  const policy = directives(contentSecurityPolicy({ nonce: "n", development: true }));
  assert.ok(policy.get("script-src").includes("'unsafe-eval'"));
  assert.deepEqual(policy.get("connect-src"), ["'self'", "ws:", "wss:"]);
  assert.equal(policy.has("upgrade-insecure-requests"), false, "would break http://localhost");
});

test("every page response carries the policy, with a fresh nonce Next can read from the request", () => {
  const first = proxy(request("/tires"));
  const second = proxy(request("/tires"));
  const policy = first.headers.get("content-security-policy");
  assert.ok(policy, "enforced by default");
  const nonce = /'nonce-([A-Za-z0-9+/=]+)'/.exec(policy)?.[1];
  assert.ok(nonce && Buffer.from(nonce, "base64").length === 16, "128-bit nonce");
  assert.notEqual(second.headers.get("content-security-policy"), policy, "a new nonce per request");
  // Next's app-render takes the nonce from the REQUEST's policy header.
  assert.equal(forwarded(first, "content-security-policy"), policy);
  assert.equal(forwarded(first, "x-fh-pathname"), "/tires");
});

test("CSP_REPORT_ONLY=1 sends it Report-Only, reporting to Sentry — except from pages whose URL is a secret", async () => {
  await withEnv({ CSP_REPORT_ONLY: "1", SENTRY_DSN: "https://pub@o1.ingest.sentry.io/42" }, () => {
    const response = proxy(request("/tires"));
    assert.equal(response.headers.get("content-security-policy"), null);
    const policy = response.headers.get("content-security-policy-report-only");
    assert.match(policy, /report-uri https:\/\/o1\.ingest\.sentry\.io\/api\/42\/security\/\?sentry_key=pub/);
    assert.equal(forwarded(response, "content-security-policy-report-only"), policy);

    for (const secret of ["/reset/tok123", "/invite/tok", "/verify/tok", "/email-change/tok", "/unsubscribe/tok"]) {
      const quiet = proxy(request(secret)).headers.get("content-security-policy-report-only");
      assert.ok(quiet, secret);
      assert.equal(quiet.includes("report-uri"), false, `${secret} must not send its URL to a report endpoint`);
    }
  });
});

test("/admin and /account without a session cookie bounce to /login?next=, before any page runs", () => {
  for (const path of ["/admin", "/admin/orders?status=pending", "/account/orders"]) {
    const response = proxy(request(path));
    assert.equal(response.status, 307, path);
    const location = new URL(response.headers.get("location"));
    assert.equal(location.pathname, "/login");
    assert.equal(location.searchParams.get("next"), path);
  }
  // Next's _rsc cache-buster never ends up in ?next=.
  const rsc = new URL(proxy(request("/account?_rsc=1x2y")).headers.get("location"));
  assert.equal(rsc.searchParams.get("next"), "/account");
});

test("with the cookie present the page is served (the page itself checks the session and role)", () => {
  const response = proxy(request("/admin/orders", "fh_session=anything"));
  assert.equal(response.headers.get("location"), null);
  assert.ok(response.headers.get("content-security-policy"));
  assert.equal(forwarded(response, "x-fh-pathname"), "/admin/orders");
});

test("public pages, including ones that look close, are never bounced", () => {
  for (const path of ["/", "/tires", "/administrator", "/accounts-help", "/login"]) {
    assert.equal(proxy(request(path)).headers.get("location"), null, path);
  }
});

test("X-Robots-Tag noindex unless the site is opened to search engines on purpose", async () => {
  assert.equal(proxy(request("/tires")).headers.get("x-robots-tag"), "noindex, nofollow");
  await withEnv({ SITE_INDEXABLE: "1" }, () => {
    assert.equal(proxy(request("/tires")).headers.get("x-robots-tag"), null);
  });
});

test("the matcher skips Next's static assets and files, and covers pages and API routes", () => {
  const [source] = config.matcher;
  const pattern = new RegExp(`^${source}$`);
  for (const path of ["/", "/tires/ABC-123", "/admin", "/api/health"]) assert.ok(pattern.test(path), path);
  for (const path of ["/_next/static/chunks/a.js", "/_next/image", "/favicon.ico", "/backdrop/tread.webp", "/robots.txt"]) {
    assert.equal(pattern.test(path), false, path);
  }
});
