import "server-only";

import { isKaissaEnabled } from "@/lib/kaissa/config";

import { demoKind } from "./demo-mode";

export { demoKind, type DemoKind } from "./demo-mode";

/**
 * How this deployment is meant to behave, read from the environment in one
 * place.
 *
 * ── THE RULE THIS FILE EXISTS FOR ───────────────────────────────────────────
 * Every question here has an answer that is safe in development and dangerous
 * in production, and the old code answered them independently in a dozen
 * files, each with its own silent default. The result: one missing Kaissa
 * variable and a live site recorded every order as PAID with no money taken.
 *
 * So each setting answers explicitly, and returns `null` — never a guess —
 * when production is missing something. The boot check in
 * src/instrumentation.ts refuses to start on any `null`, and checkout refuses
 * to take an order on one.
 * ────────────────────────────────────────────────────────────────────────────
 */

export type AppEnvironment = "production" | "preview" | "development" | "test";

/**
 * Where we are running. APP_ENV overrides, for self-hosting outside Vercel;
 * on Vercel, VERCEL_ENV is authoritative and cannot be spoofed by a request.
 */
export function appEnvironment(): AppEnvironment {
  const explicit = (process.env.APP_ENV ?? "").trim();
  if (explicit === "production" || explicit === "preview" || explicit === "development" || explicit === "test") {
    return explicit;
  }
  const vercel = (process.env.VERCEL_ENV ?? "").trim();
  if (vercel === "production") return "production";
  if (vercel === "preview") return "preview";
  if (process.env.NODE_ENV === "test") return "test";
  if (process.env.NODE_ENV === "production" && !vercel) {
    /* `next start` on a machine that is not Vercel, with no APP_ENV. Treat it
       as production: assuming a live site is the safe mistake to make. */
    return "production";
  }
  return "development";
}

export function isProduction(): boolean {
  return appEnvironment() === "production";
}

/**
 * The self-contained demo shop (PGlite in memory, resets on restart). Explicit
 * only — never inferred from something being missing.
 */
export function isDemo(): boolean {
  return demoKind() !== null;
}

/**
 * The public origin links are built from: reset links, verification links,
 * confirmation emails, the sitemap. In production it must be set; a link to
 * localhost in a customer's inbox is a support call waiting to happen.
 */
export function siteOrigin(): string | null {
  const explicit = (process.env.SITE_ORIGIN ?? "").trim().replace(/\/+$/, "");
  if (explicit) {
    try {
      const url = new URL(explicit);
      if (url.protocol === "https:" || (!isProduction() && url.protocol === "http:")) return url.origin;
    } catch {
      /* fall through */
    }
    return null;
  }
  if (isProduction()) return null;
  const preview = (process.env.VERCEL_URL ?? "").trim();
  if (preview) return `https://${preview}`;
  return "http://localhost:3000";
}

/**
 * Who owns the truth about price, stock and the sale.
 *
 *   kaissa      the shop's POS. Orders are handed to Kaissa; stock and price
 *               come from it. The intended production mode.
 *   standalone  the website is the system of record: it holds stock and
 *               price itself and every order is a reservation paid in store.
 *   demo        nothing is real. Refused in production unless DEMO_MODE=1.
 */
export type SalesMode = "kaissa" | "standalone" | "demo";

export function salesMode(): SalesMode | null {
  const explicit = (process.env.SALES_MODE ?? "").trim();
  if (explicit === "kaissa") return isKaissaEnabled() ? "kaissa" : null;
  if (explicit === "standalone") return "standalone";
  if (explicit === "demo") return isProduction() && !isDemo() ? null : "demo";
  if (explicit) return null;

  // Unset: allowed to be inferred everywhere EXCEPT production.
  if (isDemo()) return "demo";
  if (isProduction()) return null;
  return isKaissaEnabled() ? "kaissa" : "demo";
}

/**
 * How customers pay.
 *
 *   pay_in_store  reserve online, pay at the counter. Nothing is charged
 *                 online and the order says so everywhere it appears.
 *   card          a real card processor. Not built yet: needs the owner's
 *                 processor account (see docs/OPERATIONS.md).
 */
export type PaymentMode = "pay_in_store" | "card";

export function paymentMode(): PaymentMode | null {
  const explicit = (process.env.PAYMENT_MODE ?? "").trim();
  if (explicit === "pay_in_store") return "pay_in_store";
  if (explicit === "card") return null; // not implemented: refuse rather than pretend
  if (explicit) return null;
  return "pay_in_store";
}

/** Everything above that production is missing, as sentences an operator can act on. */
export function settingsProblems(): string[] {
  const problems: string[] = [];
  if (!siteOrigin()) {
    problems.push(
      "SITE_ORIGIN is not set to an https:// origin. Reset, verification and order emails would link nowhere useful.",
    );
  }
  if (!salesMode()) {
    problems.push(
      "SALES_MODE is not set to a working value. Use `kaissa` (with KAISSA_STOREFRONT_URL and KAISSA_STOREFRONT_KEY) or `standalone`.",
    );
  }
  if (!paymentMode()) {
    problems.push(
      "PAYMENT_MODE is not usable. `pay_in_store` is the only mode built so far; `card` needs a processor account.",
    );
  }
  return problems;
}
