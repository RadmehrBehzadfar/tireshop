/**
 * The site's outward surface: robots.txt and the sitemap (P-030), the static
 * security headers (P-050) and the studio guard (P-081). (metadataBase,
 * P-095, lives in layout.tsx, which this loader cannot import as TSX; it is
 * siteOrigin() passed to new URL(), checked in the running app.) Against a real migrated Postgres, because the sitemap reads the
 * catalogue and the studio guard reads the session.
 */

import "../../../test/setup.mjs";

import assert from "node:assert/strict";
import { test } from "node:test";

import { createUser, outcome, runAs, seedProduct, setupTestDatabase, withEnv } from "../../../test/index.mjs";

const { default: robots } = await import("@/app/robots");
const { default: sitemap } = await import("@/app/sitemap");
const { guardStudio } = await import("@/app/studio/guard");
const { default: nextConfig } = await import("../../../../next.config.ts");

setupTestDatabase();

const LIVE_SITE = { APP_ENV: "production", SITE_ORIGIN: "https://www.example-tire.ca" };

/* ─────────────────────────────────────────────────────────────── robots ── */

test("robots: nothing is crawlable until the live site is opened on purpose", async () => {
  const closed = { rules: { userAgent: "*", disallow: "/" } };
  await withEnv({ SITE_INDEXABLE: undefined }, () => assert.deepEqual(robots(), closed));
  await withEnv({ ...LIVE_SITE, SITE_INDEXABLE: undefined }, () => assert.deepEqual(robots(), closed), "production alone is not enough");
  await withEnv({ SITE_INDEXABLE: "1", APP_ENV: "preview", SITE_ORIGIN: "https://preview.example.app" }, () =>
    assert.deepEqual(robots(), closed),
  );
  await withEnv({ SITE_INDEXABLE: "1", APP_ENV: "production", SITE_ORIGIN: undefined }, () => assert.deepEqual(robots(), closed));
});

test("robots: the opened live site allows the shop and keeps private and token-bearing paths out", async () => {
  await withEnv({ ...LIVE_SITE, SITE_INDEXABLE: "1" }, () => {
    const result = robots();
    assert.equal(result.rules.allow, "/");
    for (const path of ["/admin", "/account", "/api/", "/checkout", "/cart", "/reset/", "/invite/", "/verify/", "/email-change/", "/unsubscribe/", "/studio"]) {
      assert.ok(result.rules.disallow.includes(path), path);
    }
    assert.equal(result.sitemap, "https://www.example-tire.ca/sitemap.xml");
  });
});

/* ────────────────────────────────────────────────────────────── sitemap ── */

test("sitemap: empty unless the site is indexable", async () => {
  await seedProduct();
  await withEnv({ ...LIVE_SITE, SITE_INDEXABLE: undefined }, async () => assert.deepEqual(await sitemap(), []));
});

test("sitemap: the public pages and every listed tire, on SITE_ORIGIN", async () => {
  const tire = await seedProduct({ sku: "TRC-SITEMAP 1" });
  await withEnv({ ...LIVE_SITE, SITE_INDEXABLE: "1" }, async () => {
    const urls = (await sitemap()).map((entry) => entry.url);
    for (const path of ["/", "/tires", "/storage", "/services", "/privacy", "/terms"]) {
      assert.ok(urls.includes(`https://www.example-tire.ca${path}`), path);
    }
    assert.ok(urls.includes(`https://www.example-tire.ca/tires/${encodeURIComponent(tire.sku)}`), urls.join(" "));
    assert.ok(urls.every((url) => url.startsWith("https://www.example-tire.ca/")));
    assert.equal(urls.some((url) => /admin|account|checkout/.test(url)), false);
  });
});

/* ───────────────────────────────────────────────────── static headers ── */

test("next.config: security headers on every path, no-referrer on token pages, no X-Powered-By", async () => {
  assert.equal(nextConfig.poweredByHeader, false);
  const entries = await nextConfig.headers();
  const all = entries.find((entry) => entry.source === "/:path*");
  const header = (name) => all.headers.find((h) => h.key === name)?.value;
  assert.equal(header("X-Content-Type-Options"), "nosniff");
  assert.equal(header("Referrer-Policy"), "strict-origin-when-cross-origin");
  assert.equal(header("X-Frame-Options"), "DENY");
  assert.equal(header("Cross-Origin-Opener-Policy"), "same-origin");
  assert.match(header("Permissions-Policy"), /camera=\(\).*geolocation=\(\).*payment=\(\)/);
  // HSTS is decided when the config loads; this process runs as NODE_ENV=test.
  assert.equal(header("Strict-Transport-Security"), undefined, "never from a development server");

  const noReferrer = entries.filter((entry) => entry.headers.some((h) => h.key === "Referrer-Policy" && h.value === "no-referrer"));
  assert.deepEqual(
    noReferrer.map((entry) => entry.source).sort(),
    ["/checkout/confirmation/:path*", "/email-change/:path*", "/invite/:path*", "/reset/:path*", "/unsubscribe/:path*", "/verify/:path*"],
  );
  // Later entries win in Next: the no-referrer overrides come after the catch-all.
  assert.ok(entries.indexOf(all) < entries.indexOf(noReferrer[0]));
  // The lead's data-layer settings are intact.
  assert.deepEqual(nextConfig.serverExternalPackages, ["@electric-sql/pglite"]);
});

/* ─────────────────────────────────────────────────────────────── studio ── */

test("studio: open in development", async () => {
  await withEnv({ APP_ENV: "development", ENABLE_STUDIO: undefined }, async () => {
    assert.deepEqual(await outcome(() => guardStudio()), { value: undefined, redirect: null, status: null });
  });
});

test("studio: a 404 in production unless ENABLE_STUDIO=1 — for everyone, the owner included", async () => {
  const owner = await createUser({ role: "owner" });
  await withEnv({ APP_ENV: "production", ENABLE_STUDIO: undefined }, async () => {
    assert.equal((await outcome(() => guardStudio())).status, 404);
    assert.equal((await runAs(owner, () => outcome(() => guardStudio()))).status, 404);
  });
});

test("studio: with ENABLE_STUDIO=1 in production, the owner only", async () => {
  const { markTotpEnrolled } = await import("@/lib/auth/totp");
  const key = "a".repeat(64);
  const owner = await createUser({ role: "owner" });
  const staff = await createUser({ role: "staff" });
  // Owner and staff reach nothing privileged without their second factor enrolled.
  await markTotpEnrolled(owner.id, { key });
  await markTotpEnrolled(staff.id, { key });
  await withEnv({ APP_ENV: "production", ENABLE_STUDIO: "1", APP_ENCRYPTION_KEY: key }, async () => {
    const anonymous = await outcome(() => guardStudio());
    assert.match(anonymous.redirect ?? "", /^\/login/);
    const asStaff = await runAs(staff, () => outcome(() => guardStudio()));
    assert.ok(asStaff.redirect, "staff are turned away");
    const asOwner = await runAs(owner, () => outcome(() => guardStudio()));
    assert.deepEqual(asOwner, { value: undefined, redirect: null, status: null });
  });
});
