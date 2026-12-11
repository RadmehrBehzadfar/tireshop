import "server-only";

import { chatConfigProblems } from "@/lib/chat/config";
import { legalDocumentProblems } from "@/lib/compliance/legal";
import { emailProblems } from "@/lib/email/outbox";
import { retentionPolicyProblems } from "@/lib/jobs/retention-policy";
import { CRON_SECRET_MIN_LENGTH, cronSecretProblems } from "@/lib/jobs/secret";
import { configProblems as kaissaConfigProblems } from "@/lib/kaissa/config";
import { paymentProviderProblems } from "@/lib/payments";
import { shopParticularsProblems } from "@/components/shop/shop-info";

import { parseDsn } from "./report";
import { appEnvironment, isDemo, isProduction, salesMode, settingsProblems, type AppEnvironment } from "./settings";

/**
 * The production boot check: everything a live shop needs configured, in one
 * list, so a deployment missing any of it refuses to start instead of running
 * wrong.
 *
 * ── WHY REFUSE RATHER THAN WARN ─────────────────────────────────────────────
 * The old build started happily with half its settings missing and quietly
 * filled the gaps with demo behaviour: orders recorded as paid with nothing
 * charged, reset links to localhost, shop alerts to a retired domain. A
 * warning in a log nobody reads is how that ships. A deployment that will not
 * serve a page is noticed in the first minute, before a customer is.
 * ────────────────────────────────────────────────────────────────────────────
 *
 * src/instrumentation.ts calls assertBootable() once per server instance and
 * lets the throw stop it. /api/health/deep reports the same list, so a preview
 * deployment shows what production would refuse.
 *
 * Each problem is a sentence naming the setting and what to do. None contains
 * a secret's value — "set" or "not set" is the whole signal.
 */

export type BootReport = {
  environment: AppEnvironment;
  /** True when problems stop the server: production, and not the self-contained demo. */
  enforced: boolean;
  /** Reasons to refuse. */
  problems: string[];
  /** Worth knowing, not worth refusing over. */
  warnings: string[];
};

/**
 * APP_ENCRYPTION_KEY as 32 bytes, or null. Accepted as 64 hex characters or
 * as base64/base64url of exactly 32 bytes (`openssl rand -base64 32`). Anything
 * that encrypts with the key must decode it with this same rule.
 */
export function decodeEncryptionKey(raw: string | null | undefined): Buffer | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  if (/^[0-9a-f]{64}$/i.test(value)) return Buffer.from(value, "hex");
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) {
    const bytes = Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    if (bytes.length === 32) return bytes;
  }
  return null;
}

/** The shortest CRON_SECRET accepted (src/lib/jobs/secret.ts decides; re-exported for the tests). */
export const MIN_SECRET_LENGTH = CRON_SECRET_MIN_LENGTH;

function encryptionKeyProblems(): string[] {
  const key = (process.env.APP_ENCRYPTION_KEY ?? "").trim();
  if (!key) {
    return [
      "APP_ENCRYPTION_KEY is not set. Staff two-factor secrets and unsubscribe links need it. Generate one with `openssl rand -hex 32`.",
    ];
  }
  if (!decodeEncryptionKey(key)) {
    return ["APP_ENCRYPTION_KEY is not 32 bytes. Use 64 hex characters (`openssl rand -hex 32`) or base64 of 32 bytes."];
  }
  return [];
}

/**
 * The retired business name's domain, anywhere a server-side setting could
 * still carry it. The customer-facing particulars are checked in shop-info.ts;
 * these are the ones only the server reads: where the shop's alerts (which
 * quote customers' names and orders) are delivered, who mail is sent as, and
 * the origin every emailed link is built from.
 */
const RETIRED_DOMAIN = /fahrenheittire\.ca/i;

function retiredDomainProblems(): string[] {
  const problems: string[] = [];
  for (const name of ["SHOP_NOTIFY_EMAIL", "EMAIL_FROM", "EMAIL_REPLY_TO", "SITE_ORIGIN"]) {
    if (RETIRED_DOMAIN.test(process.env[name] ?? "")) {
      problems.push(`${name} still uses fahrenheittire.ca, the domain of the retired business name. Use a domain the shop owns.`);
    }
  }
  return problems;
}

function databaseProblems(): string[] {
  if (isDemo()) return [];
  if ((process.env.DATABASE_URL ?? "").trim()) return [];
  return [
    "DATABASE_URL is not set. Point it at Supabase's transaction pooler (port 6543), or set DEMO_MODE=1 for a self-contained demo.",
  ];
}

/** Runs one source of problems; a source that throws becomes a problem itself, never a crash. */
function collect(label: string, source: () => string[]): string[] {
  try {
    return source();
  } catch {
    return [`The ${label} check could not run. Treat the ${label} settings as unverified.`];
  }
}

/** Everything the current environment is missing. Pure reads of the environment; no database. */
export function checkBoot(): BootReport {
  const environment = appEnvironment();
  const demo = isDemo();
  const hard: string[] = [];
  const soft: string[] = [];

  hard.push(...collect("site", settingsProblems));
  hard.push(...collect("database", databaseProblems));
  // Includes PAYMENT_PROVIDER=simulated, which records payments while no money moves.
  hard.push(...collect("payment", paymentProviderProblems));
  hard.push(...collect("assistant", chatConfigProblems));
  // Kaissa's own checks matter only when Kaissa is what the shop runs on.
  const kaissaRequested = (process.env.SALES_MODE ?? "").trim() === "kaissa" || salesMode() === "kaissa";
  if (kaissaRequested) hard.push(...collect("Kaissa", kaissaConfigProblems));

  /* These describe a real business: its mail, its secrets, its identity and its
     legal terms. The self-contained demo has none of them by design, so for
     the demo they are reported but do not stop it. */
  const realBusiness = [
    ...collect("email", emailProblems),
    ...collect("encryption key", encryptionKeyProblems),
    // Without the scheduler's secret no job runs: no email goes out, no Kaissa order is retried.
    ...collect("scheduler", cronSecretProblems),
    ...collect("retired domain", retiredDomainProblems),
    ...collect("shop particulars", () =>
      shopParticularsProblems(undefined, (process.env.SHOP_HST_NUMBER ?? "").trim() || null),
    ),
    // Privacy policy, terms of sale, storage terms: refused while any is still a draft skeleton.
    ...collect("legal documents", legalDocumentProblems),
  ];
  (demo ? soft : hard).push(...realBusiness);

  if (demo) {
    soft.push(
      "This deployment is a DEMO: seeded fake data, no real email (it lands in /demo/inbox, readable by anyone), two-step sign-in waived for the seeded staff, and no Kaissa connection.",
    );
  }

  // A malformed retention period falls back to its default; worth knowing, not worth refusing.
  soft.push(...collect("retention", retentionPolicyProblems));

  const sentry = (process.env.SENTRY_DSN ?? "").trim();
  if (!sentry) soft.push("SENTRY_DSN is not set. Server errors are logged but nobody is alerted.");
  else if (!parseDsn(sentry)) hard.push("SENTRY_DSN is set but is not a Sentry DSN (https://<key>@<host>/<project>).");

  return {
    environment,
    enforced: isProduction() && !demo,
    problems: [...new Set(hard)],
    warnings: [...new Set(soft)],
  };
}

export class BootRefusedError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(
      `Refusing to start: this production deployment is not configured.\n` +
        problems.map((problem, index) => `  ${index + 1}. ${problem}`).join("\n") +
        "\nSee .env.example for every setting.",
    );
    this.name = "BootRefusedError";
    this.problems = problems;
  }
}

/**
 * Throws BootRefusedError in production when anything is missing; otherwise
 * returns the report so the caller can log the warnings. Development and
 * preview never throw: a laptop without a Kaissa key is normal.
 */
export function assertBootable(): BootReport {
  const report = checkBoot();
  if (report.enforced && report.problems.length > 0) throw new BootRefusedError(report.problems);
  return report;
}
