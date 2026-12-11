import "server-only";

import { createHash } from "node:crypto";

import { and, eq } from "drizzle-orm";

import type { CartView } from "@/components/shop/cart";
import { SHOP } from "@/components/shop/shop-info";
import { db, orders } from "@/db";
import type { SessionUser } from "@/lib/auth/session";
import { currentTermsVersion, LegalDocumentError } from "@/lib/compliance/legal";
import { paymentProvider, type PaymentProvider } from "@/lib/payments";
import { log } from "@/lib/platform/log";
import { isDemo, isProduction, paymentMode, salesMode, type SalesMode } from "@/lib/platform/settings";
import { hashToken, looksLikeToken } from "@/lib/platform/tokens";

/**
 * The rules checkout runs under, shared by the checkout page, the confirmation
 * page and the order action in src/app/(shop)/actions.ts. Server-only, and
 * deliberately not in actions.ts: everything a "use server" module exports is
 * a public endpoint, and none of these may be one.
 */

/* ────────────────────────────────────────────────────────────────────────────
   May this deployment take an order at all? (P-004)
   ──────────────────────────────────────────────────────────────────────────*/

export type CheckoutReadiness =
  | {
      ok: true;
      mode: SalesMode;
      /** Kaissa owns the shelf and the order; the website owns neither. */
      kaissa: boolean;
      provider: PaymentProvider;
      /** orders.terms_version for an order placed now. */
      termsVersion: string;
    }
  | { ok: false; code: string; message: string };

/** What a customer reads when the shop is not set up to sell. Never which setting is missing. */
function unavailable(code: string): CheckoutReadiness {
  log.error("checkout.unavailable", undefined, { code });
  return {
    ok: false,
    code,
    message: `Online ordering is switched off just now, so nothing was ordered and nothing was charged. Call the shop on ${SHOP.phone} and we will take the order over the phone.`,
  };
}

/**
 * Whether checkout may write an order right now, and under which rules.
 *
 * The old build fell back to a demo path whenever a Kaissa variable was
 * missing, and that path recorded every order as PAID with no money taken.
 * Nothing here falls back: a sales mode or payment mode the settings module
 * cannot name, a provider that cannot be built, the card stand-in in
 * production, or terms of sale that cannot be read — each refuses the order.
 */
export function checkoutReadiness(): CheckoutReadiness {
  const mode = salesMode();
  if (mode == null) return unavailable("SALES_MODE_UNUSABLE");
  if (mode === "demo" && isProduction() && !isDemo()) return unavailable("DEMO_IN_PRODUCTION");
  if (paymentMode() == null) return unavailable("PAYMENT_MODE_UNUSABLE");

  let provider: PaymentProvider;
  try {
    provider = paymentProvider();
  } catch {
    return unavailable("PAYMENT_PROVIDER_UNAVAILABLE");
  }
  // payments refuses to build it in production; this is the second lock on the same door.
  if (provider.id === "simulated" && isProduction()) return unavailable("SIMULATED_PROVIDER_IN_PRODUCTION");

  let termsVersion: string;
  try {
    termsVersion = currentTermsVersion();
  } catch (error) {
    if (error instanceof LegalDocumentError) return unavailable("TERMS_UNAVAILABLE");
    throw error;
  }

  return { ok: true, mode, kaissa: mode === "kaissa", provider, termsVersion };
}

/**
 * For copy only: whether an order placed now is paid at the counter. True when
 * the configured provider holds nothing (pay in store), and when no provider
 * can be built at all — checkout then refuses, and saying "nothing is charged
 * online" stays true. Never logs: the cart page renders it on every view.
 */
export function checkoutPaysInStore(): boolean {
  try {
    return !paymentProvider().holdsFunds;
  } catch {
    return true;
  }
}

/* ────────────────────────────────────────────────────────────────────────────
   The total the customer saw (P-040)
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * A digest of everything that decides what the customer is charged: each
 * line's SKU, quantity and unit price, the codes on the cart, the fulfilment
 * and the total. The checkout page renders it into the form; placeOrder
 * recomputes it from the cart it is about to commit and refuses on any
 * difference — another tab edited the basket, an offer ended, a code ran out.
 * It is a change detector, not a signature: the server never charges a number
 * the client sent, so there is nothing for a forger to gain.
 */
export function cartFingerprint(cart: Pick<CartView, "lines" | "couponCodes" | "fulfilment" | "price">): string {
  const lines = cart.lines
    .map((line) => [line.sku, line.qty, line.unitPriceCents] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const payload = JSON.stringify({
    v: 1,
    lines,
    coupons: [...cart.couponCodes].sort(),
    fulfilment: cart.fulfilment,
    totalCents: cart.price?.totalCents ?? null,
  });
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

/* ────────────────────────────────────────────────────────────────────────────
   Who may open a confirmation page (P-080)
   ──────────────────────────────────────────────────────────────────────────*/

/** Query parameter carrying a guest's access token on the confirmation link. */
export const GUEST_KEY_PARAM = "k";

/** Where checkout sends the customer, and what the guest's email links to. */
export function confirmationPath(reference: string, guestToken: string | null): string {
  const base = `/checkout/confirmation/${encodeURIComponent(reference)}`;
  return guestToken ? `${base}?${GUEST_KEY_PARAM}=${encodeURIComponent(guestToken)}` : base;
}

export type ConfirmationViewer = "owner" | "staff" | "guest";

/**
 * Who is asking to see order `reference`, or null when nobody entitled is.
 *
 *   owner  signed in to the account that placed it
 *   staff  signed in as staff or the owner
 *   guest  holding the 256-bit token minted at checkout, whose SHA-256 the
 *          order stores (orders.access_token_hash)
 *
 * The reference is NOT a credential: it is six characters read out over the
 * phone. It used to be enough on its own for any reference starting "FH-",
 * which made the schedule of every guest's car scannable — and a rename of
 * the business would have locked every guest out.
 */
export async function confirmationPermission(input: {
  reference: string;
  key: string | null | undefined;
  session: SessionUser | null;
}): Promise<{ orderId: number; viewer: ConfirmationViewer } | null> {
  const [order] = await db
    .select({ id: orders.id })
    .from(orders)
    .where(eq(orders.reference, input.reference))
    .limit(1);
  if (!order) return null;

  const { session } = input;
  if (session != null) {
    const [owned] = await db
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.id, order.id), eq(orders.userId, session.id)))
      .limit(1);
    if (owned) return { orderId: order.id, viewer: "owner" };
    if (session.role === "staff" || session.role === "owner") return { orderId: order.id, viewer: "staff" };
  }

  const key = input.key;
  if (looksLikeToken(key, 32, 128)) {
    const [guest] = await db
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.id, order.id), eq(orders.accessTokenHash, hashToken(key))))
      .limit(1);
    if (guest) return { orderId: order.id, viewer: "guest" };
  }
  return null;
}
