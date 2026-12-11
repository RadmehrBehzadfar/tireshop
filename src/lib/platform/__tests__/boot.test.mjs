/**
 * The production boot check (P-004, P-008): a production deployment missing
 * any setting it needs refuses to start, naming every problem; development
 * and preview never refuse; the self-contained demo is held only to what a
 * demo can have.
 *
 * The shop's particulars are inlined at build time, so they are set here
 * BEFORE shop-info is imported, as a configured build would have them.
 */

import "../../../test/setup.mjs";

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { withEnv } from "../../../test/index.mjs";

Object.assign(process.env, {
  NEXT_PUBLIC_SHOP_PRIVACY_OFFICER: "Jane Example, Owner",
  NEXT_PUBLIC_SHOP_PRIVACY_EMAIL: "privacy@example-tire.ca",
  NEXT_PUBLIC_SHOP_LEGAL_NAME: "Example Tire Service Inc.",
  NEXT_PUBLIC_SHOP_STREET: "12 Example Road",
  NEXT_PUBLIC_SHOP_CITY: "Markham",
  NEXT_PUBLIC_SHOP_POSTAL_CODE: "L3R 1A1",
  NEXT_PUBLIC_SHOP_PHONE: "905-477-2210",
  NEXT_PUBLIC_SHOP_EMAIL: "hello@example-tire.ca",
  NEXT_PUBLIC_SHOP_HST_NUMBER: "123456789 RT0001",
});

const { BootRefusedError, assertBootable, checkBoot, decodeEncryptionKey } = await import("../boot.ts");
const { SHOP } = await import("@/components/shop/shop-info");
const { useLegalDirectory } = await import("@/lib/compliance/legal");

/* Final, lawyer-approved legal documents, as a live shop would ship them. The
   drafts in content/legal are refused, which one test below relies on. */
const FINAL_LEGAL = mkdtempSync(path.join(tmpdir(), "legal-final-"));
for (const [file, title] of [["privacy.md", "Privacy policy"], ["terms.md", "Terms of sale"], ["storage-terms.md", "Storage terms"]]) {
  writeFileSync(
    path.join(FINAL_LEGAL, file),
    `---
title: ${title}
version: 2026-10-01
effective: 2026-10-01
status: final
---

## ${title}

The text.
`,
  );
}
after(() => rmSync(FINAL_LEGAL, { recursive: true, force: true }));

/** A production deployment with everything it needs, in standalone mode. */
const LIVE = {
  APP_ENV: "production",
  SITE_ORIGIN: "https://www.example-tire.ca",
  SALES_MODE: "standalone",
  PAYMENT_MODE: "pay_in_store",
  DATABASE_URL: "postgres://app:pw@db.example.supabase.co:6543/postgres",
  EMAIL_PROVIDER: "postmark",
  POSTMARK_SERVER_TOKEN: "pm-token",
  EMAIL_FROM: "Example Tire <orders@mail.example-tire.ca>",
  SHOP_NOTIFY_EMAIL: "counter@example-tire.ca",
  APP_ENCRYPTION_KEY: "a".repeat(64),
  CRON_SECRET: "c".repeat(40),
  SENTRY_DSN: "https://abc123@o1.ingest.sentry.io/42",
};

test("the build's particulars are the configured ones, not the placeholders", () => {
  assert.equal(SHOP.phone, "905-477-2210");
  assert.equal(SHOP.phoneHref, "tel:+19054772210");
  assert.equal(SHOP.operatingName, "Example Tire Service Inc.");
});

test("a fully configured production deployment boots with no problems", async () => {
  useLegalDirectory(FINAL_LEGAL);
  try {
    await withEnv(LIVE, () => {
    const report = checkBoot();
    assert.equal(report.environment, "production");
    assert.equal(report.enforced, true);
    assert.deepEqual(report.problems, []);
    assert.doesNotThrow(() => assertBootable());
    });
  } finally {
    useLegalDirectory(null);
  }
});

test("draft legal documents stop production", async () => {
  // content/legal ships as lawyer's skeletons marked `status: draft`.
  await withEnv(LIVE, () => {
    const { problems } = checkBoot();
    assert.ok(problems.some((p) => /terms\.md is still marked `status: draft`/.test(p)), problems.join(" | "));
    assert.throws(() => assertBootable(), BootRefusedError);
  });
});

test("an unconfigured production deployment refuses, listing every problem at once", async () => {
  await withEnv({ APP_ENV: "production" }, () => {
    const report = checkBoot();
    const joined = report.problems.join("\n");
    for (const expected of [
      /SITE_ORIGIN/,
      /SALES_MODE/,
      /DATABASE_URL/,
      /EMAIL_PROVIDER/,
      /EMAIL_FROM/,
      /SHOP_NOTIFY_EMAIL/,
      /APP_ENCRYPTION_KEY/,
      /CRON_SECRET/,
    ]) {
      assert.match(joined, expected);
    }
    assert.throws(
      () => assertBootable(),
      (error) => error instanceof BootRefusedError && /Refusing to start/.test(error.message) && error.problems.length === report.problems.length,
    );
  });
});

test("each production requirement on its own is enough to refuse", async () => {
  const cases = [
    [{ SITE_ORIGIN: undefined }, /SITE_ORIGIN/],
    [{ SITE_ORIGIN: "http://www.example-tire.ca" }, /SITE_ORIGIN/],
    [{ SALES_MODE: "demo" }, /SALES_MODE/],
    [{ SALES_MODE: "kaissa" }, /SALES_MODE/], // kaissa without its URL and key
    [{ PAYMENT_MODE: "card" }, /PAYMENT_MODE/],
    [{ PAYMENT_PROVIDER: "simulated" }, /PAYMENT_PROVIDER/],
    [{ DATABASE_URL: undefined }, /DATABASE_URL/],
    [{ EMAIL_PROVIDER: "log" }, /EMAIL_PROVIDER/],
    [{ SHOP_NOTIFY_EMAIL: undefined }, /SHOP_NOTIFY_EMAIL/],
    [{ APP_ENCRYPTION_KEY: "too-short" }, /APP_ENCRYPTION_KEY/],
    [{ CRON_SECRET: "x".repeat(31) }, /CRON_SECRET/],
    [{ SENTRY_DSN: "not a dsn" }, /SENTRY_DSN/],
    [{ CHAT_PROVIDER: "gemini" }, /GEMINI_API_KEY/],
    [{ PAYMENT_PROVIDER: "stripe" }, /PAYMENT_PROVIDER/],
    [{ SHOP_NOTIFY_EMAIL: "shop@fahrenheittire.ca" }, /SHOP_NOTIFY_EMAIL still uses fahrenheittire\.ca/],
    [{ EMAIL_FROM: "Fahrenheit Tire <orders@mail.fahrenheittire.ca>" }, /EMAIL_FROM still uses fahrenheittire\.ca/],
    [{ SITE_ORIGIN: "https://fahrenheittire.ca" }, /SITE_ORIGIN still uses fahrenheittire\.ca/],
    [{ KAISSA_JOBS_SECRET: "k".repeat(40), SALES_MODE: "kaissa", KAISSA_STOREFRONT_URL: "https://k.example.co/functions/v1/storefront-api", KAISSA_STOREFRONT_KEY: "sk" }, /KAISSA_JOBS_SECRET/],
    [{ NEXT_PUBLIC_GEMINI_API_KEY: "leaked" }, /NEXT_PUBLIC_GEMINI_API_KEY/],
  ];
  useLegalDirectory(FINAL_LEGAL);
  after(() => useLegalDirectory(null));
  for (const [change, expected] of cases) {
    await withEnv({ ...LIVE, ...change }, () => {
      const { problems } = checkBoot();
      assert.ok(problems.some((p) => expected.test(p)), `${JSON.stringify(change)} -> ${problems.join(" | ")}`);
      assert.throws(() => assertBootable(), BootRefusedError);
    });
  }
});

test("Kaissa's own configuration problems are part of the check in Kaissa mode", async () => {
  await withEnv(
    {
      ...LIVE,
      SALES_MODE: "kaissa",
      KAISSA_STOREFRONT_URL: "http://kaissa.example.com/wrong-path",
      KAISSA_STOREFRONT_KEY: "sk_test",
    },
    () => {
      const { problems } = checkBoot();
      assert.ok(problems.some((p) => /storefront-api/.test(p)), problems.join(" | "));
      assert.ok(problems.some((p) => /plain http/.test(p)), problems.join(" | "));
    },
  );
});

test("a malformed retention period is a warning, never a refusal", async () => {
  useLegalDirectory(FINAL_LEGAL);
  try {
    await withEnv({ ...LIVE, CHAT_RETENTION_DAYS: "forever" }, () => {
      const report = checkBoot();
      assert.deepEqual(report.problems, []);
      assert.ok(report.warnings.some((w) => /CHAT_RETENTION_DAYS/.test(w)), report.warnings.join(" | "));
      assert.doesNotThrow(() => assertBootable());
    });
  } finally {
    useLegalDirectory(null);
  }
});

test("no problem text carries a secret's value", async () => {
  const secrets = { APP_ENCRYPTION_KEY: "s3cr3t-value-not-32-bytes", CRON_SECRET: "short-cron-secret-value" };
  await withEnv({ APP_ENV: "production", ...secrets }, () => {
    const text = JSON.stringify(checkBoot());
    for (const value of Object.values(secrets)) assert.equal(text.includes(value), false);
  });
});

test("development and preview report but never refuse", async () => {
  for (const env of [{ APP_ENV: "development" }, { VERCEL_ENV: "preview" }, {}]) {
    await withEnv(env, () => {
      const report = checkBoot();
      assert.equal(report.enforced, false);
      assert.doesNotThrow(() => assertBootable());
    });
  }
});

test("the demo deployment is held to the site settings only; the rest are warnings", async () => {
  await withEnv({ APP_ENV: "production", DEMO_MODE: "1", SITE_ORIGIN: "https://demo.example.app" }, () => {
    const report = checkBoot();
    assert.equal(report.enforced, false, "a demo is not the live shop");
    assert.deepEqual(report.problems, []);
    assert.ok(report.warnings.some((w) => /CRON_SECRET/.test(w)));
    assert.ok(report.warnings.some((w) => /EMAIL_PROVIDER/.test(w)));
  });
  // DEMO_MODE with a real database URL is not a demo: the full check applies.
  await withEnv({ ...LIVE, DEMO_MODE: "1" }, () => {
    assert.equal(checkBoot().enforced, true);
  });
});

test("APP_ENCRYPTION_KEY: 64 hex characters or base64 of exactly 32 bytes", () => {
  assert.equal(decodeEncryptionKey("ab".repeat(32))?.length, 32);
  assert.equal(decodeEncryptionKey(Buffer.alloc(32, 7).toString("base64"))?.length, 32);
  assert.equal(decodeEncryptionKey(Buffer.alloc(32, 250).toString("base64url"))?.length, 32);
  assert.equal(decodeEncryptionKey(Buffer.alloc(16).toString("base64")), null);
  assert.equal(decodeEncryptionKey("ab".repeat(31)), null);
  assert.equal(decodeEncryptionKey(""), null);
  assert.equal(decodeEncryptionKey(undefined), null);
});
