/**
 * src/proxy.ts (P-050, P-093): the renamed middleware keeps its two old jobs
 * and adds the Content-Security-Policy, with a fresh nonce per request.
 */

import "../test/setup.mjs";

import assert from "node:assert/strict";
import { test } from "node:test";

import { withEnv } from "../test/index.mjs";

const { NextRequest } = await import("next/server");
const { config, contentSecurityPolicy, proxy } = await import("@/proxy");

function request(path, { cookie, headers = {} } = {}) {
  return new NextRequest(`https://shop.example${path}`, {
    headers: { ...(cookie ? { cookie } : {}), ...headers },
  });
}

/** The value Next would see on the request it renders: set via x-middleware-request-*. */
function forwarded(response, name) {
  return response.headers.get(`x-middleware-request-${name}`);
}

test("/admin and /account without a session cookie go to /login, keeping where they were headed", () => {
  for (const path of ["/admin", "/admin/orders?status=pending", "/account/storage"]) {
    const response = proxy(request(path));
    assert.equal(response.status, 307, path);
    const location = new URL(response.headers.get("location"));
    assert.equal(location.pathname, "/login");
    assert.equal(location.searchParams.get("next"), path);
  }
});

test("Next's _rsc cache-buster is not carried into ?next=", () => {
  const response = proxy(request("/account?_rsc=abc123&tab=orders"));
  assert.equal(new URL(response.headers.get("location")).searchParams.get("next"), "/account?tab=orders");
});

test("with the cookie present the request goes through, stamped with its path", () => {
  const response = proxy(request("/admin/orders?page=2", { cookie: "fh_session=anything" }));
  assert.equal(response.status, 200);
  assert.equal(forwarded(response, "x-fh-pathname"), "/admin/orders?page=2");
});

test("look-alike paths are not protected", () => {
  for (const path of ["/administrator", "/accounts-help", "/tires"]) {
    assert.equal(proxy(request(path)).status, 200, path);
  }
});

test("every response carries a CSP whose nonce is on the request too, and fresh each time", () => {
  const first = proxy(request("/"));
  const second = proxy(request("/"));
  const policy = first.headers.get("content-security-policy");
  assert.ok(policy, "policy set");
  const nonce = /'nonce-([A-Za-z0-9+/=]+)'/.exec(policy)?.[1];
  assert.ok(nonce && nonce.length >= 22, "a 128-bit nonce");
  assert.equal(forwarded(first, "content-security-policy"), policy, "Next reads the nonce from the request header");
  assert.notEqual(second.headers.get("content-security-policy"), policy, "a new nonce per request");
  assert.equal(first.headers.get("content-security-policy-report-only"), null);
});

test("the production policy: nonce + strict-dynamic, no eval, nothing may frame the site", () => {
  const policy = contentSecurityPolicy({ nonce: "abc", development: false });
  const directives = Object.fromEntries(policy.split("; ").map((d) => [d.split(" ")[0], d.slice(d.indexOf(" ") + 1)]));
  assert.equal(directives["script-src"], "'self' 'nonce-abc' 'strict-dynamic'");
  assert.equal(directives["frame-ancestors"], "'none'");
  assert.equal(directives["object-src"], "'none'");
  assert.equal(directives["base-uri"], "'none'");
  assert.equal(directives["form-action"], "'self'");
  assert.equal(directives["connect-src"], "'self'");
  assert.equal(directives["img-src"], "'self' data: blob:");
  assert.ok(policy.includes("upgrade-insecure-requests"));
  assert.equal(policy.includes("unsafe-eval"), false);
  // Development only: React's dev build needs eval; HMR needs a websocket.
  const dev = contentSecurityPolicy({ nonce: "abc", development: true });
  assert.match(dev, /script-src 'self' 'nonce-abc' 'strict-dynamic' 'unsafe-eval'/);
  assert.match(dev, /connect-src 'self' ws: wss:/);
  assert.equal(dev.includes("upgrade-insecure-requests"), false);
});

test("CSP_REPORT_ONLY sends Report-Only, reporting to Sentry — except from pages whose URL is a secret", async () => {
  await withEnv({ CSP_REPORT_ONLY: "1", SENTRY_DSN: "https://pub@o1.ingest.sentry.io/77" }, () => {
    const response = proxy(request("/tires"));
    assert.equal(response.headers.get("content-security-policy"), null);
    const policy = response.headers.get("content-security-policy-report-only");
    assert.match(policy, /report-uri https:\/\/o1\.ingest\.sentry\.io\/api\/77\/security\/\?sentry_key=pub/);
    assert.ok(forwarded(response, "content-security-policy-report-only"), "Next reads the nonce from report-only too");

    const reset = proxy(request("/reset/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"));
    const resetPolicy = reset.headers.get("content-security-policy-report-only");
    assert.ok(resetPolicy);
    assert.equal(resetPolicy.includes("report-uri"), false, "a report would carry the reset token in document-uri");
  });
});

test("noindex on every response until SITE_INDEXABLE=1", async () => {
  assert.equal(proxy(request("/")).headers.get("x-robots-tag"), "noindex, nofollow");
  await withEnv({ SITE_INDEXABLE: "1" }, () => {
    assert.equal(proxy(request("/")).headers.get("x-robots-tag"), null);
  });
});

test("the matcher skips Next's assets and files, and covers pages and API routes", () => {
  const pattern = new RegExp(`^${config.matcher[0]}$`);
  for (const path of ["/", "/admin", "/tires/abc-123", "/api/health"]) assert.ok(pattern.test(path), path);
  for (const path of ["/_next/static/chunks/a.js", "/favicon.ico", "/robots.txt", "/backdrop/tread.jpg"]) {
    assert.equal(pattern.test(path), false, path);
  }
});
