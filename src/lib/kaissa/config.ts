import { demoKind } from "@/lib/platform/demo-mode";
import "server-only";

/**
 * Kaissa and shop settings, read from the server environment at call time.
 *
 * Never import this from a client component, and never prefix any of these
 * variables with NEXT_PUBLIC_: the storefront key can create orders. The
 * `server-only` import above turns an accidental client import into a build
 * error rather than a leaked key.
 *
 * Kaissa is enabled only when BOTH the URL and the key are set. With either
 * missing, the website runs on its own demo catalogue exactly as before.
 */

import { cronSecret, cronSecretProblems } from "@/lib/jobs/secret";

export { CRON_SECRET_MIN_LENGTH, cronSecret } from "@/lib/jobs/secret";

export type KaissaConnection = {
  /** Base URL, no trailing slash, ending in /functions/v1/storefront-api */
  url: string;
  key: string;
};

export type ShopSettings = {
  /** Integer basis points: 0.13 -> 1300. Integer maths keeps tax exact. */
  taxRateBps: number;
  /** Whether shipping is taxed. The shop does not ship today, so this is moot until it does. */
  taxShipping: boolean;
  /** Badge for a tire with none on the shelf that the shop can order in. */
  backorderText: string;
  /** Where order problems, delays, cancellations and appointment requests go. */
  notifyEmail: string;
  /** The Kaissa website SKU of the mount-and-balance service, if the shop lists it. */
  installServiceSku: string | null;
  /**
   * The bearer secret the scheduler sends to /api/cron/* (CRON_SECRET, the
   * variable Vercel Cron reads), or null when it is unset or shorter than
   * CRON_SECRET_MIN_LENGTH — in which case every scheduled job, the Kaissa
   * ones included, answers 503 and does nothing. Only ever compared against;
   * never render it.
   */
  jobsSecret: string | null;
};

function read(name: string): string | null {
  const value = process.env[name];
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function kaissaConnection(): KaissaConnection | null {
  /* A demo takes fake orders from strangers. It must never be able to reach
     the shop's real till, so a demo has no Kaissa connection at all. */
  if (demoKind()) return null;
  const url = read("KAISSA_STOREFRONT_URL");
  const key = read("KAISSA_STOREFRONT_KEY");
  if (!url || !key) return null;
  return { url: url.replace(/\/+$/, ""), key };
}

export function isKaissaEnabled(): boolean {
  return kaissaConnection() !== null;
}

/** Rate as basis points, rejecting anything that is not a plausible sales-tax rate. */
function parseRateBps(raw: string | null, fallbackBps: number): number {
  if (raw == null) return fallbackBps;
  const rate = Number(raw);
  if (!Number.isFinite(rate) || rate < 0 || rate >= 1) return fallbackBps;
  return Math.round(rate * 10_000);
}

export function shopSettings(): ShopSettings {
  return {
    taxRateBps: parseRateBps(read("SHOP_TAX_RATE"), 1300),
    taxShipping: read("SHOP_TAX_SHIPPING") === "true",
    backorderText: read("SHOP_BACKORDER_TEXT") ?? "Usually 2–3 business days",
    /* No real default. The old one was a mailbox on a domain the business no
       longer uses, which would have carried customers' names and phones to
       whoever holds it next (P-004). `.invalid` can never deliver; production
       refuses to boot without SHOP_NOTIFY_EMAIL (emailProblems). */
    notifyEmail: read("SHOP_NOTIFY_EMAIL") ?? "shop-notifications@example.invalid",
    installServiceSku: read("SHOP_INSTALL_SERVICE_SKU"),
    jobsSecret: cronSecret(),
  };
}

/**
 * Settings that are set but wrong enough to break the integration. Shown on
 * the admin integrations page; never includes a secret's value.
 */
export function configProblems(): string[] {
  const problems: string[] = [];
  const url = read("KAISSA_STOREFRONT_URL");
  const key = read("KAISSA_STOREFRONT_KEY");
  if (url && !key) problems.push("KAISSA_STOREFRONT_URL is set but KAISSA_STOREFRONT_KEY is not.");
  if (key && !url) problems.push("KAISSA_STOREFRONT_KEY is set but KAISSA_STOREFRONT_URL is not.");
  if (url && !/\/functions\/v1\/storefront-api\/?$/.test(url)) {
    problems.push("KAISSA_STOREFRONT_URL should end in /functions/v1/storefront-api.");
  }
  if (url && /^http:\/\//.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost)(:|\/)/.test(url)) {
    problems.push("KAISSA_STOREFRONT_URL uses plain http for a non-local host; the key would travel unencrypted.");
  }
  for (const name of Object.keys(process.env)) {
    if (/^(NEXT_PUBLIC_|VITE_|PUBLIC_|NUXT_PUBLIC_).*KAISSA/i.test(name)) {
      problems.push(`${name} exposes a Kaissa setting to the browser. Rename it without the public prefix.`);
    }
  }
  // Kaissa's order retries, status reads and nightly sync only ever run from the scheduler.
  if (url && key) problems.push(...cronSecretProblems());
  if (read("KAISSA_JOBS_SECRET") != null) {
    problems.push(
      "KAISSA_JOBS_SECRET is no longer read. The scheduled jobs authenticate with CRON_SECRET; remove the old variable.",
    );
  }
  const rate = read("SHOP_TAX_RATE");
  if (rate != null && parseRateBps(rate, -1) === -1) {
    problems.push("SHOP_TAX_RATE is not a rate between 0 and 1, e.g. 0.13.");
  }
  if (rate != null && parseRateBps(rate, 1300) !== 1300) {
    problems.push(
      "SHOP_TAX_RATE differs from the storefront's HST rate (0.13). Prices shown and orders sent would disagree.",
    );
  }
  return problems;
}
