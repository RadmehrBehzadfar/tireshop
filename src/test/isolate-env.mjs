/**
 * The test process never inherits the shell's configuration.
 *
 * Imported first by src/test/setup.mjs (every database-backed test) and by
 * src/lib/promotions/__tests__/ts-loader.mjs (the loader-only tests: email,
 * promotions, Kaissa client). A test file with neither can import it directly:
 *
 *   import "<relative>/src/test/isolate-env.mjs";
 *
 * Never import it from a script: db:migrate and friends need DATABASE_URL.
 */

/* Every setting the app reads is removed on import, and NODE_ENV is forced
   to "test", so the suite behaves the same on a laptop with a loaded .env, in
   a Docker image with NODE_ENV=production, and in CI. Without this:
     - NODE_ENV=production, APP_ENV or VERCEL_ENV makes appEnvironment()
       (src/lib/platform/settings.ts) answer "production";
     - DEMO_MODE=1 with DATABASE_URL removed makes isDemo() true;
     - EMAIL_PROVIDER plus SES_ or POSTMARK_ credentials make an after() drain
       in runAs() send real mail;
     - KAISSA_STOREFRONT_ points order hand-off at a real POS;
     - SHOP_TAX_RATE and friends change the totals a test asserts;
     - DATABASE_URL would point the suite at Supabase instead of the in-memory
       database src/test/db.mjs installs; anything that slipped past that
       should fail rather than write there.
   A test that needs a setting sets it itself, at module top level (after the
   imports, which run first) or with withEnv() from ./env.mjs.
   Keep the lists in step with the variables the app reads: .env.example and
   the process.env reads under src/. src/test/__tests__/harness.test.mjs
   fails, naming the variable, when a read is not covered. */
export const SCRUBBED_ENV_NAMES = Object.freeze([
  "APP_ENV",
  "APP_ENCRYPTION_KEY",
  "SALES_MODE",
  "PAYMENT_MODE",
  "PAYMENT_PROVIDER",
  "SITE_ORIGIN",
  "SITE_INDEXABLE",
  "ORDER_REFERENCE_PREFIX",
  "STOREFRONT_ECO_FEE_MODE",
  "CRON_SECRET",
  "HEALTH_TOKEN",
  "SENTRY_DSN",
  "ENABLE_STUDIO",
  "ALLOW_SEED",
  "SEED_DATA_DIR",
  "CSP_REPORT_ONLY",
  "NEXT_RUNTIME", // set by Next inside its own runtime; never inherited by a test
]);
export const SCRUBBED_ENV_PREFIXES = Object.freeze([
  "DATABASE_", // DATABASE_URL, DATABASE_URL_DIRECT, DATABASE_POOL_MAX, and the old SQLite file path
  "VERCEL", // VERCEL, VERCEL_ENV, VERCEL_URL, VERCEL_PROJECT_PRODUCTION_URL
  "DEMO_", // DEMO_MODE, DEMO_ADMIN_PASSWORD
  "KAISSA_",
  "SHOP_",
  "EMAIL_",
  "SES_",
  "POSTMARK_",
  "AWS_", // an SDK credential chain must not find a real account either
  "CHAT_",
  "GEMINI_",
  "POS_",
  "SUPABASE_",
  "NEXT_PUBLIC_",
]);

for (const name of Object.keys(process.env)) {
  if (SCRUBBED_ENV_NAMES.includes(name) || SCRUBBED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    delete process.env[name];
  }
}
/* `node --test` does not set NODE_ENV, and a shell may have set it to
   "production". Always "test": a test that wants production behaviour sets
   APP_ENV=production explicitly with withEnv(). */
process.env.NODE_ENV = "test";
