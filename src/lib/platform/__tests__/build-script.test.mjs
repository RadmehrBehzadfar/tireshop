/**
 * scripts/build.mjs: what `next build` is allowed to see, and when a build
 * migrates. The migration itself is proven against a real Postgres by hand
 * (see the unit report); here the decisions are.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

const { buildEnvironment, migrationPlan } = await import("../../../../scripts/build.mjs");

test("every secret-looking name and every DATABASE_URL* is withheld from next build", () => {
  const { env, removed } = buildEnvironment({
    DATABASE_URL: "postgres://app:pw@pooler:6543/postgres",
    DATABASE_URL_DIRECT: "postgres://app:pw@db:5432/postgres",
    KAISSA_STOREFRONT_KEY: "sk_live_x",
    KAISSA_STOREFRONT_URL: "https://k.example.co/functions/v1/storefront-api",
    CRON_SECRET: "c",
    HEALTH_TOKEN: "h",
    POSTMARK_SERVER_TOKEN: "p",
    SES_ACCESS_KEY_ID: "a",
    SES_SECRET_ACCESS_KEY: "s",
    APP_ENCRYPTION_KEY: "e",
    DEMO_ADMIN_PASSWORD: "d",
    SENTRY_DSN: "https://k@o1.ingest.sentry.io/1",
    GEMINI_API_KEY: "g",
    VERCEL_OIDC_TOKEN: "o",
    NEXT_PUBLIC_SHOP_PHONE: "905-477-2210",
    NEXT_PUBLIC_SHOP_HST_NUMBER: "123456789 RT0001",
    DEMO_MODE: "1",
    NODE_ENV: "production",
    PATH: "/usr/bin",
    UNSET: undefined,
  });
  assert.deepEqual(removed, [
    "APP_ENCRYPTION_KEY",
    "CRON_SECRET",
    "DATABASE_URL",
    "DATABASE_URL_DIRECT",
    "DEMO_ADMIN_PASSWORD",
    "GEMINI_API_KEY",
    "HEALTH_TOKEN",
    "KAISSA_STOREFRONT_KEY",
    "POSTMARK_SERVER_TOKEN",
    "SENTRY_DSN",
    "SES_ACCESS_KEY_ID",
    "SES_SECRET_ACCESS_KEY",
    "VERCEL_OIDC_TOKEN",
  ]);
  // What the build legitimately needs stays: the public particulars it inlines, and the mode.
  assert.deepEqual(Object.keys(env).sort(), [
    "DEMO_MODE",
    "KAISSA_STOREFRONT_URL",
    "NEXT_PUBLIC_SHOP_HST_NUMBER",
    "NEXT_PUBLIC_SHOP_PHONE",
    "NODE_ENV",
    "PATH",
  ]);
  assert.equal(JSON.stringify(env).includes("pw@"), false);
});

test("a build migrates when it has a database, preferring the direct connection", () => {
  assert.deepEqual(migrationPlan({}), { migrate: false, reason: "no DATABASE_URL_DIRECT or DATABASE_URL" });
  assert.deepEqual(migrationPlan({ DATABASE_URL: "postgres://pooler", DATABASE_URL_DIRECT: "postgres://direct" }), {
    migrate: true,
    url: "postgres://direct",
    direct: true,
  });
  assert.deepEqual(migrationPlan({ DATABASE_URL: "postgres://pooler", VERCEL_ENV: "production" }), {
    migrate: true,
    url: "postgres://pooler",
    direct: false,
  });
});

test("a preview build never migrates the database production uses", () => {
  const plan = migrationPlan({ DATABASE_URL_DIRECT: "postgres://direct", VERCEL_ENV: "preview" });
  assert.equal(plan.migrate, false);
  assert.match(plan.reason, /preview/);
});
