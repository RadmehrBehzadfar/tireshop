/**
 * scripts/build.mjs: what reaches `next build`, and when a build migrates.
 */

import "../test/isolate-env.mjs";

import assert from "node:assert/strict";
import { test } from "node:test";

const { buildEnvironment, deploymentProblem, migrationPlan } = await import("../../scripts/build.mjs");

test("every secret and every database URL is withheld from next build; the rest passes", () => {
  const { env, removed } = buildEnvironment({
    PATH: "/usr/bin",
    NODE_ENV: "production",
    DEMO_MODE: "1",
    SALES_MODE: "kaissa",
    NEXT_PUBLIC_SHOP_PHONE: "905-477-2210",
    DATABASE_URL: "postgres://u:p@h:6543/db",
    DATABASE_URL_DIRECT: "postgres://u:p@h:5432/db",
    KAISSA_STOREFRONT_KEY: "sk_live_x",
    KAISSA_JOBS_SECRET: "s",
    CRON_SECRET: "s",
    APP_ENCRYPTION_KEY: "k",
    POSTMARK_SERVER_TOKEN: "t",
    SES_ACCESS_KEY_ID: "a",
    SES_SECRET_ACCESS_KEY: "b",
    GEMINI_API_KEY: "g",
    DEMO_ADMIN_PASSWORD: "p",
    HEALTH_TOKEN: "h",
    SENTRY_DSN: "https://k@o1.ingest.sentry.io/1",
    VERCEL_OIDC_TOKEN: "oidc",
  });
  assert.deepEqual(Object.keys(env).sort(), ["DEMO_MODE", "NEXT_PUBLIC_SHOP_PHONE", "NODE_ENV", "PATH", "SALES_MODE"]);
  assert.equal(removed.length, 14);
  assert.ok(removed.includes("DATABASE_URL_DIRECT"));
  assert.ok(removed.includes("SENTRY_DSN"));
});

test("migrates with DATABASE_URL_DIRECT, falling back to DATABASE_URL", () => {
  assert.deepEqual(migrationPlan({ DATABASE_URL: "postgres://a", DATABASE_URL_DIRECT: "postgres://direct" }), {
    migrate: true,
    url: "postgres://direct",
    direct: true,
  });
  assert.deepEqual(migrationPlan({ DATABASE_URL: "postgres://a" }), { migrate: true, url: "postgres://a", direct: false });
});

test("does not migrate without a database, or on a Vercel preview", () => {
  assert.equal(migrationPlan({}).migrate, false);
  assert.equal(migrationPlan({ DEMO_MODE: "1" }).migrate, false);
  const preview = migrationPlan({ VERCEL_ENV: "preview", DATABASE_URL_DIRECT: "postgres://prod" });
  assert.equal(preview.migrate, false);
  assert.match(preview.reason, /preview/);
  assert.equal(migrationPlan({ VERCEL_ENV: "production", DATABASE_URL_DIRECT: "postgres://prod" }).migrate, true);
});

test("a Vercel build with no database and no demo stops, so it cannot replace a working deployment", () => {
  assert.match(deploymentProblem({ VERCEL: "1" }), /neither DATABASE_URL nor DEMO_MODE=1/);
  assert.match(deploymentProblem({ VERCEL: "1", DEMO_MODE: "shared" }), /DEMO_MODE=1/, "shared needs its database");
  assert.equal(deploymentProblem({ VERCEL: "1", DEMO_MODE: "1" }), null);
  assert.equal(deploymentProblem({ VERCEL: "1", DATABASE_URL: "postgres://u:p@h:6543/db" }), null);
  // Off Vercel (CI, a laptop) the build is not deploying anything.
  assert.equal(deploymentProblem({}), null);
});
