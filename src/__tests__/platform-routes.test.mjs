/**
 * The platform's small routes and guards: robots and the sitemap (P-030), the
 * studio (P-081), the security headers in next.config.ts (P-050) and the
 * instrumentation hook (P-004, P-025). (layout.tsx is TSX, which plain node
 * cannot load; its metadataBase is siteOrigin(), covered by the settings tests.)
 */

import "../test/setup.mjs";

import assert from "node:assert/strict";
import { test } from "node:test";

import { createUser, outcome, runAs, seedProduct, setupTestDatabase, withEnv } from "../test/index.mjs";

setupTestDatabase();

const robots = (await import("@/app/robots")).default;
const sitemap = (await import("@/app/sitemap")).default;
const { guardStudio } = await import("@/app/studio/guard");
const nextConfig = (await import("../../next.config.ts")).default;
const instrumentation = await import("@/instrumentation");
const { setErrorReporter } = await import("@/lib/platform/log");

const LIVE_SITE = { APP_ENV: "production", SITE_ORIGIN: "https://www.example-tire.ca" };
const OPEN = { value: undefined, redirect: null, status: null };

/* ─────────────────────────────────────────────────────── robots / sitemap ── */

test("robots: nothing is crawlable unless production, SITE_ORIGIN and SITE_INDEXABLE=1 all hold", async () => {
  const closed = { rules: { userAgent: "*", disallow: "/" } };
  assert.deepEqual(robots(), closed, "development");
  await withEnv({ ...LIVE_SITE }, () => assert.deepEqual(robots(), closed, "production without the switch"));
  await withEnv({ VERCEL_ENV: "preview", VERCEL_URL: "x.vercel.app", SITE_INDEXABLE: "1" }, () =>
    assert.deepEqual(robots(), closed, "a preview, even with the switch"),
  );
  await withEnv({ APP_ENV: "production", SITE_INDEXABLE: "1" }, () =>
    assert.deepEqual(robots(), closed, "production without SITE_ORIGIN"),
  );
});

test("robots: open on the live site, private areas excluded, sitemap on the real origin", async () => {
  await withEnv({ ...LIVE_SITE, SITE_INDEXABLE: "1" }, () => {
    const result = robots();
    assert.equal(result.rules.allow, "/");
    for (const path of ["/admin", "/account", "/api/", "/checkout", "/cart", "/reset/", "/studio"]) {
      assert.ok(result.rules.disallow.includes(path), path);
    }
    assert.equal(result.sitemap, "https://www.example-tire.ca/sitemap.xml");
  });
});

test("sitemap: empty unless indexable; then the public pages and every active tire", async () => {
  const listed = await seedProduct({ sku: "TRC-W1-2256517" });
  await seedProduct({ sku: "TRC-GONE-1", active: false });
  assert.deepEqual(await sitemap(), []);
  await withEnv({ ...LIVE_SITE, SITE_INDEXABLE: "1" }, async () => {
    const urls = (await sitemap()).map((entry) => entry.url);
    assert.ok(urls.includes("https://www.example-tire.ca/"));
    assert.ok(urls.includes("https://www.example-tire.ca/tires"));
    assert.ok(urls.includes(`https://www.example-tire.ca/tires/${listed.sku}`), urls.join(" "));
    assert.equal(urls.some((url) => url.includes("TRC-GONE-1")), false, "inactive tires are not listed");
    assert.equal(urls.some((url) => /admin|account|checkout/.test(url)), false);
  });
});

/* ──────────────────────────────────────────────────────────────── studio ── */

test("studio: open in development; a 404 in production unless ENABLE_STUDIO=1", async () => {
  assert.deepEqual(await outcome(() => guardStudio()), OPEN);
  await withEnv({ APP_ENV: "production" }, async () => {
    assert.equal((await outcome(() => guardStudio())).status, 404);
  });
  await withEnv({ NODE_ENV: "production" }, async () => {
    assert.equal((await outcome(() => guardStudio())).status, 404, "`next start` without APP_ENV");
  });
});

test("studio: enabled in production, it is still owner-only", async () => {
  await withEnv({ APP_ENV: "production", ENABLE_STUDIO: "1" }, async () => {
    const anonymous = await runAs(null, () => outcome(() => guardStudio()), { mode: "component" });
    assert.match(anonymous.redirect ?? "", /^\/login/, "signed out: to the login page");

    const staff = await createUser({ role: "staff" });
    const asStaff = await runAs(staff, () => outcome(() => guardStudio()), { mode: "component" });
    assert.notDeepEqual(asStaff, OPEN, "staff are turned away");

    // Staff and owner accounts need two-factor (unit A); an owner who has not enrolled is sent to enrol.
    const unenrolled = await createUser({ role: "owner" });
    const asUnenrolled = await runAs(unenrolled, () => outcome(() => guardStudio()), { mode: "component" });
    assert.notDeepEqual(asUnenrolled, OPEN, "an owner without two-factor does not get in");

    const owner = await createUser({ role: "owner", totpEnabledAt: Date.now() });
    const asOwner = await runAs(owner, () => outcome(() => guardStudio()), { mode: "component" });
    assert.deepEqual(asOwner, OPEN, "the enrolled owner gets in");
  });
});

/* ─────────────────────────────────────────────────────────────── headers ── */

test("next.config: security headers on every path, no-referrer on token URLs, no X-Powered-By", async () => {
  assert.equal(nextConfig.poweredByHeader, false);
  const rules = await nextConfig.headers();
  const all = rules.find((rule) => rule.source === "/:path*");
  const byKey = Object.fromEntries(all.headers.map((h) => [h.key, h.value]));
  assert.equal(byKey["X-Content-Type-Options"], "nosniff");
  assert.equal(byKey["X-Frame-Options"], "DENY");
  assert.equal(byKey["Referrer-Policy"], "strict-origin-when-cross-origin");
  assert.equal(byKey["Cross-Origin-Opener-Policy"], "same-origin");
  assert.match(byKey["Permissions-Policy"], /camera=\(\).*geolocation=\(\).*payment=\(\)/);
  assert.equal(byKey["Content-Security-Policy"], undefined, "the CSP needs a nonce, so the proxy sets it");
  const reset = rules.find((rule) => rule.source === "/reset/:path*");
  assert.deepEqual(reset.headers, [{ key: "Referrer-Policy", value: "no-referrer" }]);
  assert.ok(rules.indexOf(reset) > rules.indexOf(all), "listed after the catch-all, so it wins");
  // The data-layer settings are untouched.
  assert.deepEqual(nextConfig.serverExternalPackages, ["@electric-sql/pglite"]);
});

/* ────────────────────────────────────────────────────────── instrumentation ── */

test("register(): refuses to start an unconfigured production server, and starts anywhere else", async () => {
  await withEnv({ NEXT_RUNTIME: "nodejs" }, async () => {
    await assert.doesNotReject(() => instrumentation.register());
    await withEnv({ APP_ENV: "production" }, async () => {
      await assert.rejects(() => instrumentation.register(), /Refusing to start[\s\S]*CRON_SECRET/);
    });
  });
  // On the edge runtime it does nothing at all.
  await withEnv({ NEXT_RUNTIME: "edge", APP_ENV: "production" }, async () => {
    await assert.doesNotReject(() => instrumentation.register());
  });
});

test("onRequestError: reported by route, never by the path (which can carry a token)", async () => {
  const reports = [];
  setErrorReporter((event, error, fields) => reports.push({ event, error, fields }));
  try {
    await withEnv({ NEXT_RUNTIME: "nodejs" }, () =>
      instrumentation.onRequestError(
        Object.assign(new Error("Failed query: select ...\nparams: amara@example.ca"), { digest: "123456" }),
        { path: "/reset/SECRET-TOKEN-abcdefghijklmnopqrstuvwxyz?email=amara@example.ca", method: "GET", headers: {} },
        {
          routerKind: "App Router",
          routePath: "/reset/[token]",
          routeType: "render",
          renderSource: "react-server-components",
          revalidateReason: undefined,
          renderType: "dynamic",
        },
      ),
    );
  } finally {
    setErrorReporter(null);
  }
  assert.equal(reports.length, 1);
  const [{ event, error, fields }] = reports;
  assert.equal(event, "request.unhandled");
  assert.equal(fields.routePath, "/reset/[token]");
  assert.equal(fields.digest, "123456");
  const text = JSON.stringify(reports);
  assert.equal(text.includes("SECRET-TOKEN"), false);
  assert.equal(text.includes("amara"), false);
  assert.equal(error.message, "query failed");
});
