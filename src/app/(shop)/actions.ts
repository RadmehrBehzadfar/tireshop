"use server";

import { and, asc, eq, inArray, isNotNull, isNull, lt, ne, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";

import { cartFingerprint, checkoutReadiness, confirmationPath } from "@/app/(shop)/checkout/policy";
import {
  cancelReservation,
  workNotStarted,
  type ReservationCancellation,
} from "@/app/(shop)/checkout/reservations";
import {
  appointmentMinutes,
  appointmentTypeFor,
  cartIdentityFilter,
  clearCartToken,
  findActiveCart,
  installServiceSku,
  readCart,
  readCartById,
  readCartToken,
  SERVICE_SKU,
  writeCartToken,
  type CartLineView,
  type CartView,
  type FulfilmentChoice,
} from "@/components/shop/cart";
import { formatDateTime } from "@/components/shop/format";
import type { FormState } from "@/components/shop/form-state";
import { getSession, type AppliedDiscount, type PriceResult } from "@/components/shop/integrations";
import {
  availableSlots,
  bookBay,
  bookStorageBay,
  offeredSlot,
  storageSeasonOptions,
  type StorageSeasonOption,
} from "@/components/shop/scheduling";
import { SHOP } from "@/components/shop/shop-info";
import {
  affected,
  appointments,
  brands,
  cartLines,
  carts,
  db,
  inventoryMovements,
  kaissaOrders,
  orderDiscounts,
  orderLines,
  orders,
  payments,
  products,
  vehicles,
  type Tx,
} from "@/db";
import { cancelOrderSideEffects } from "@/lib/admin/order-effects";
import { requestClientIp } from "@/lib/auth/session";
import { orderConfirmationEmail, queueEmail, sellerParticulars } from "@/lib/email/outbox";
import { retentionPolicy } from "@/lib/jobs/retention-policy";
import { availabilityFresh, type LiveAvailability } from "@/lib/kaissa/availability";
import { maxOrderQty } from "@/lib/kaissa/badge";
import { KaissaError, logKaissaFailure } from "@/lib/kaissa/client";
import { shopSettings } from "@/lib/kaissa/config";
import {
  notifyAppointmentRequest,
  notifyCustomerCancelRequest,
  notifyIntegrationAlert,
  notifyKaissaAuthFailure,
  type OrderNotice,
} from "@/lib/kaissa/notify";
import { buildOrderBody, externalOrderIdFor } from "@/lib/kaissa/order-body";
import { submitKaissaOrder } from "@/lib/kaissa/order-sync";
import type { UnfulfillableLine } from "@/lib/kaissa/types";
import { formatCents } from "@/lib/money";
import { capturePaymentById } from "@/lib/payments";
import { log } from "@/lib/platform/log";
import { hit, retryWording } from "@/lib/platform/rate-limit";
import { orderReference } from "@/lib/platform/references";
import { salesMode, siteOrigin } from "@/lib/platform/settings";
import { hashToken, randomToken } from "@/lib/platform/tokens";
import { inspectCode } from "@/lib/promotions/engine";
import { loadPricingCatalog, PromotionRedemptionError, recordRedemptions } from "@/lib/promotions/repository";
import { normaliseCode } from "@/lib/promotions/rules";

/*
 * The storefront's server actions: the cart, coupons, placing an order, and a
 * customer's cancellation. Every export here is a public endpoint that anyone
 * can POST to with any form body, so each one re-derives who is asking and
 * what they may touch from the session and the cart cookie — never from the
 * form — and nothing that is not an action is exported.
 */

/** The most of one SKU a customer can put in a basket from the storefront. */
const MAX_LINE_QTY = 12;
/**
 * Per-tire services (mounting, valve stems, TPMS kits, disposal) follow the
 * tire count exactly, which can pass one line's cap when two sets are bought.
 * Two vehicles' worth is the most one web order carries; past it, the shop
 * takes the order by phone.
 */
const MAX_TIRES_PER_ORDER = 24;
const FULFILMENTS: FulfilmentChoice[] = ["install", "pickup", "storage"];

/** Codes on one cart: enough for a stacking promotion, too few to be a scratchpad (P-042). */
const MAX_COUPONS_PER_CART = 3;
/** Coupon tries per IP and per cart, in the shared store so the limit holds across instances (P-042). */
const COUPON_TRIES = { limit: 10, windowMs: 15 * 60_000 } as const;
/**
 * And across the whole site. Without a trusted IP header (self-hosting with no
 * proxy) and without a cart cookie, a script would meet neither bucket above;
 * this one still bounds it, far above what a small shop's customers use.
 */
const COUPON_TRIES_SITEWIDE = { limit: 200, windowMs: 15 * 60_000 } as const;

const HOUR_MS = 60 * 60_000;
/**
 * How many orders one caller may try to place (A). A real customer places
 * one, perhaps two after a refusal; a script with fresh cookies places as
 * many as the shelf and the bays allow, and makes the shop email whoever it
 * likes. Counted per network and per cart. With no trusted IP header (a
 * self-hosted deployment with no proxy) one sitewide bucket stands in.
 */
const ORDER_TRIES = {
  perIpHour: 5,
  perIpDay: 10,
  perCartHour: 5,
  sitewideWithoutIpHour: 30,
} as const;
/** Unpaid reservations one email address, or one phone number, may hold open at once (A). */
const MAX_OPEN_RESERVATIONS = 2;
/** Adds to cart per network in ten minutes, outside Kaissa mode (Kaissa mode has its own budget). */
const CART_ADDS_PER_IP = { limit: 30, windowMs: 10 * 60_000 } as const;

function refreshShop(): void {
  // The header cart badge lives in the (shop) layout, so the whole tree has to
  // be marked stale, not only the page the action was called from.
  revalidatePath("/", "layout");
}

/** Kaissa owns price, stock and the sale only when the settings module says so. */
function kaissaMode(): boolean {
  return salesMode() === "kaissa";
}

/**
 * The per-tire services, built at call time (P-041): in Kaissa mode the
 * fitting SKU is whatever the shop publishes online, not a constant.
 */
function perTireAddons(): string[] {
  const skus = [installServiceSku(), SERVICE_SKU.install, SERVICE_SKU.valveStem, SERVICE_SKU.tpmsKit, SERVICE_SKU.disposal];
  return [...new Set(skus.filter((sku): sku is string => typeof sku === "string" && sku.length > 0))];
}

/**
 * The network a caller is counted by: an IPv4 address as it is, an IPv6
 * address by its /64 (H). One IPv6 host is normally handed a whole /64, so
 * counting single addresses would let it rotate through billions of them.
 */
function ipBucket(ip: string): string {
  const raw = ip.trim().toLowerCase().split("%")[0];
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(raw);
  if (mapped) return mapped[1];
  if (!raw.includes(":")) return raw;
  const [head, tail] = raw.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = raw.includes("::") ? [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  return `${groups
    .slice(0, 4)
    .map((group) => group.replace(/^0+(?=.)/, "") || "0")
    .join(":")}::/64`;
}

/** A short, stable digest of the caller's network for rate-limit keys: identity, not the address. */
function ipKey(ip: string): string {
  return hashToken(ipBucket(ip)).slice(0, 32);
}

/** Null when this caller may try to place an order now, or the sentence that says why not (A). */
async function orderAttemptRefused(cartId: number): Promise<string | null> {
  const ip = await requestClientIp();
  const verdicts = await Promise.all([
    ip
      ? hit(`order:ip:${ipKey(ip)}`, ORDER_TRIES.perIpHour, HOUR_MS)
      : hit("order:no-ip", ORDER_TRIES.sitewideWithoutIpHour, HOUR_MS),
    ip ? hit(`order:ip-day:${ipKey(ip)}`, ORDER_TRIES.perIpDay, 24 * HOUR_MS) : null,
    hit(`order:cart:${cartId}`, ORDER_TRIES.perCartHour, HOUR_MS),
  ]);
  const refused = verdicts.find((verdict) => verdict != null && !verdict.allowed);
  if (!refused) return null;
  return `Too many orders from here in a short time, so nothing was ordered and nothing was charged. Try again ${retryWording(refused.retryAfterSeconds)}, or call the shop on ${SHOP.phone} and we will take it over the phone.`;
}

/**
 * Outside Kaissa mode an add to cart costs nothing upstream, so nothing else
 * slows a script filling baskets to reserve the shelf; this does, modestly.
 * Kaissa mode is already capped by the shared availability budget (P-052).
 */
async function cartAddRefused(): Promise<string | null> {
  if (kaissaMode()) return null;
  const ip = await requestClientIp();
  if (!ip) return null;
  const verdict = await hit(`cart-add:ip:${ipKey(ip)}`, CART_ADDS_PER_IP.limit, CART_ADDS_PER_IP.windowMs);
  return verdict.allowed ? null : `That is a lot of baskets in a short time. Try again ${retryWording(verdict.retryAfterSeconds)}.`;
}

/* ────────────────────────────────────────────────────────── the Kaissa gate ──
   Nothing goes into a cart without a FRESH `orderable: true` from the shop's
   system (spec sections 6.3 and 8, hard rule 3). The display cache is never
   consulted here, and an unreachable Kaissa refuses rather than guesses.
   Adds and quantity changes are `purpose: "cart"`, so they spend the cart
   share of the key's budget and the per-caller caps, never checkout's (P-052).
   ──────────────────────────────────────────────────────────────────────────*/

const KAISSA_UNREACHABLE =
  "We could not reach the shop's system, so we cannot promise anything is on the shelf. Nothing was added to your cart. Try again in a minute, or call the shop and we will check by hand.";

const KAISSA_BUSY =
  "The shop's system is busy right now. Nothing was added to your cart — try again in a minute.";

/** Live rows for these SKUs, or null outside Kaissa mode. */
type GateResult =
  | { ok: true; rows: Map<string, LiveAvailability> | null }
  | { ok: false; message: string };

async function kaissaGate(skus: (string | null | undefined)[], cartId: number | null): Promise<GateResult> {
  if (!kaissaMode()) return { ok: true, rows: null };
  const wanted = skus.filter((sku): sku is string => typeof sku === "string" && sku.length > 0);
  if (wanted.length === 0) return { ok: true, rows: new Map() };
  try {
    const ip = await requestClientIp();
    return {
      ok: true,
      rows: await availabilityFresh(wanted, { purpose: "cart", caller: { ip: ip ? ipBucket(ip) : null, cartId } }),
    };
  } catch (error) {
    // Over the cart budget (ours, RATE_LOCAL) or Kaissa's own 429: busy, not broken.
    if (error instanceof KaissaError && error.status === 429) return { ok: false, message: KAISSA_BUSY };
    logKaissaFailure(error, "availability at add to cart");
    return { ok: false, message: KAISSA_UNREACHABLE };
  }
}

/** The subset Kaissa will sell right now. Null outside Kaissa mode: sell anything active. */
type Sellable = Set<string> | null;

function sellableFrom(rows: Map<string, LiveAvailability> | null): Sellable {
  if (rows == null) return null;
  const out = new Set<string>();
  for (const [sku, row] of rows) if (row.orderable) out.add(sku);
  return out;
}

function allows(sellable: Sellable, sku: string | null): sku is string {
  if (sku == null || sku.length === 0) return false;
  return sellable === null || sellable.has(sku);
}

/** Kaissa's live web price for each SKU it published one for (P-098). Empty outside Kaissa mode. */
function livePrices(rows: Map<string, LiveAvailability> | null): Map<string, number> {
  const out = new Map<string, number>();
  for (const [sku, row] of rows ?? []) if (row.webPriceCents != null) out.set(sku, row.webPriceCents);
  return out;
}

/* ────────────────────────────────────────────────────────── cart plumbing ── */

type CartRow = typeof carts.$inferSelect;

/**
 * A checkout claim older than any checkout can run belongs to one that died
 * after claiming the cart (P-035): handed back to the customer, or — when the
 * order it made still stands — finished as converted, so the basket is never
 * offered for a second order. The nightly retention job does the same for
 * carts nobody comes back to.
 */
async function releaseStaleClaim(token: string, customerId: number | null): Promise<void> {
  const now = Date.now();
  const stale = and(
    eq(carts.token, token),
    eq(carts.status, "checking_out"),
    cartIdentityFilter(customerId),
    lt(sql`coalesce(${carts.checkoutClaimedAt}, ${carts.updatedAt})`, now - retentionPolicy().checkoutClaimStaleMs),
  );
  const finished = await db
    .update(carts)
    .set({ status: "converted", checkoutClaimedAt: null, updatedAt: now })
    .where(
      and(
        stale,
        isNotNull(carts.convertedOrderId),
        sql`exists (select 1 from ${orders} where ${orders.id} = ${carts.convertedOrderId} and ${orders.status} <> 'cancelled')`,
      ),
    )
    .returning({ orderId: carts.convertedOrderId });
  await db
    .update(carts)
    .set({ status: "active", checkoutClaimedAt: null, convertedOrderId: null, updatedAt: now })
    .where(stale);

  /* G: the checkout that died may have done so after the order committed and
     before the customer's written copy was queued. Where that copy is the
     checkout's to send, send it now; the outbox dedupes per order. */
  for (const { orderId } of finished) {
    if (orderId != null && (await checkoutOwesConfirmation(orderId))) await queueConfirmation(orderId, null);
  }
}

/**
 * Whether the written copy of this order is checkout's to send: a website
 * order, or a Kaissa pay-in-store reservation the shop writes up at the till.
 * A Kaissa card order's copy is order-sync's, sent once Kaissa confirms it.
 */
async function checkoutOwesConfirmation(orderId: number): Promise<boolean> {
  const [row] = await db
    .select({ paymentMethod: orders.paymentMethod, state: kaissaOrders.state, paymentId: kaissaOrders.paymentId })
    .from(orders)
    .leftJoin(kaissaOrders, eq(kaissaOrders.orderId, orders.id))
    .where(eq(orders.id, orderId))
    .limit(1);
  if (!row) return false;
  if (row.state == null) return true;
  return row.state === "pending" && row.paymentId == null && row.paymentMethod === "pay_in_store";
}

/**
 * The active cart this browser may open, or null. Never creates one.
 *
 * Looked up by cookie AND identity (P-047): a signed-in customer opens an
 * unowned cart or their own; a guest opens only an unowned one. So a browser
 * still holding the cookie of a customer who signed out sees nothing.
 */
async function currentCart(): Promise<CartRow | null> {
  const token = await readCartToken();
  if (!token) return null;
  const customerId = (await getSession())?.id ?? null;
  let cart = await findActiveCart(token, customerId);
  if (!cart) {
    await releaseStaleClaim(token, customerId);
    cart = await findActiveCart(token, customerId);
  }
  if (cart && customerId != null && cart.userId == null) {
    /* I: a signed-in customer working in an unowned basket makes it theirs —
       every sign-in path should adopt it, but one that did not must not leave
       it open to the next signed-out visitor on this browser (P-047). Only
       ever from unowned: someone else's cart is never reassigned. */
    const [claimed] = await db
      .update(carts)
      .set({ userId: customerId, updatedAt: Date.now() })
      .where(and(eq(carts.id, cart.id), isNull(carts.userId)))
      .returning();
    cart = claimed ?? (await findActiveCart(token, customerId));
  }
  return cart;
}

async function currentCartId(): Promise<number | null> {
  return (await currentCart())?.id ?? null;
}

/** The cart row for this browser, creating it and the cookie on first write. */
async function ensureCart(): Promise<number> {
  const existing = await currentCartId();
  if (existing != null) return existing;

  const session = await getSession();
  const token = randomToken(24);
  const [created] = await db
    .insert(carts)
    .values({ token, userId: session?.id ?? null, status: "active", fulfilment: "install" })
    .returning({ id: carts.id });

  await writeCartToken(token);
  return created.id;
}

type ProductRow = typeof products.$inferSelect;

async function productBySku(sku: string): Promise<ProductRow | null> {
  if (sku.length === 0 || sku.length > 64) return null;
  const [row] = await db.select().from(products).where(eq(products.sku, sku)).limit(1);
  return row ?? null;
}

async function brandSlugFor(brandId: number | null): Promise<string | null> {
  if (brandId == null) return null;
  const [row] = await db.select({ slug: brands.slug }).from(brands).where(eq(brands.id, brandId)).limit(1);
  return row?.slug ?? null;
}

/**
 * Add `qty` of a product, folding into the existing line if there is one.
 *
 * `cap` is the most the shop will sell of this SKU today (Kaissa's figure, or
 * the shelf in standalone mode). It is applied to the folded total in the same
 * statement, so adding two and two to a shelf of three leaves three, and two
 * adds racing each other cannot both insert. An inactive product never enters
 * a cart (P-079).
 */
async function upsertLine(
  cartId: number,
  product: ProductRow,
  qty: number,
  cap: number | null,
  priceCents: number,
): Promise<void> {
  if (!product.active || qty <= 0) return;
  const ceiling = cap == null ? MAX_LINE_QTY : Math.min(MAX_LINE_QTY, cap);
  if (ceiling <= 0) return;
  const now = Date.now();

  await db
    .insert(cartLines)
    .values({
      cartId,
      productId: product.id,
      sku: product.sku,
      kind: product.kind,
      category: product.category,
      brandSlug: await brandSlugFor(product.brandId),
      qty: Math.min(qty, ceiling),
      unitPriceCents: priceCents,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [cartLines.cartId, cartLines.sku],
      set: {
        qty: sql`least(${cartLines.qty} + ${Math.min(qty, ceiling)}, ${ceiling})`,
        unitPriceCents: priceCents,
        updatedAt: now,
      },
    });
}

/**
 * Set an absolute quantity. Zero removes the line. A new line is written only
 * for an active product, at `priceCents` when the shop gave a live price and
 * the catalogue price otherwise (P-079, P-098).
 */
async function setLineQty(
  cartId: number,
  sku: string,
  qty: number,
  options: { priceCents?: number; cap?: number } = {},
): Promise<void> {
  const cap = options.cap ?? MAX_LINE_QTY;
  const [existing] = await db
    .select({ id: cartLines.id })
    .from(cartLines)
    .where(and(eq(cartLines.cartId, cartId), eq(cartLines.sku, sku)))
    .limit(1);

  if (qty <= 0) {
    if (existing) await db.delete(cartLines).where(eq(cartLines.id, existing.id));
    return;
  }
  if (existing) {
    await db
      .update(cartLines)
      .set({ qty: Math.min(qty, cap), updatedAt: Date.now() })
      .where(eq(cartLines.id, existing.id));
    return;
  }
  const product = await productBySku(sku);
  if (product?.active) {
    await upsertLine(cartId, product, Math.min(qty, cap), cap, options.priceCents ?? product.priceCents);
  }
}

async function tireCountOf(cartId: number): Promise<number> {
  const rows = await db
    .select({ qty: cartLines.qty })
    .from(cartLines)
    .where(and(eq(cartLines.cartId, cartId), eq(cartLines.kind, "tire")));
  return rows.reduce((total, row) => total + row.qty, 0);
}

/**
 * Keep the per-tire services honest (P-041): four tires means four
 * mount-and-balance and four valve stems, after EVERY change to the tire
 * count — a stepper, a merge, a shelf that turned out short. When the change
 * took the last tire out, they go too. A valve stem bought on its own, with no
 * tires ever in the basket, is left exactly as the customer set it.
 */
async function syncPerTireAddons(cartId: number, tiresBefore: number | null = null): Promise<void> {
  const addons = perTireAddons();
  const tireQty = await tireCountOf(cartId);
  if (tireQty === 0) {
    if (tiresBefore != null && tiresBefore > 0) {
      await db.delete(cartLines).where(and(eq(cartLines.cartId, cartId), inArray(cartLines.sku, addons)));
    }
    return;
  }
  await db
    .update(cartLines)
    .set({ qty: Math.min(tireQty, MAX_TIRES_PER_ORDER), updatedAt: Date.now() })
    .where(
      and(
        eq(cartLines.cartId, cartId),
        inArray(cartLines.sku, addons),
        ne(cartLines.qty, Math.min(tireQty, MAX_TIRES_PER_ORDER)),
      ),
    );
}

/**
 * Fulfilment is a decision about the whole basket, so it also owns the service
 * lines that decision implies: fitting when we are fitting, a storage season
 * when we are also racking the set that comes off.
 */
async function applyFulfilment(
  cartId: number,
  fulfilment: FulfilmentChoice,
  sellable: Sellable,
  prices: Map<string, number>,
): Promise<void> {
  await db.update(carts).set({ fulfilment, updatedAt: Date.now() }).where(eq(carts.id, cartId));

  const lines = await db
    .select({ sku: cartLines.sku, kind: cartLines.kind, qty: cartLines.qty })
    .from(cartLines)
    .where(eq(cartLines.cartId, cartId));

  const tireQty = lines.filter((line) => line.kind === "tire").reduce((total, line) => total + line.qty, 0);
  const hasChangeover = lines.some((line) => line.sku === SERVICE_SKU.changeover);

  // In Kaissa mode the shop names the fitting service it sells online; without
  // one, we do not invent a line the shop's system would refuse.
  const installSku = installServiceSku();

  if (fulfilment === "pickup") {
    await setLineQty(cartId, SERVICE_SKU.install, 0);
    if (installSku) await setLineQty(cartId, installSku, 0);
    await setLineQty(cartId, SERVICE_SKU.storage, 0);
    return;
  }

  // A changeover is already a fitting job; do not also charge for mounting.
  if (tireQty > 0 && !hasChangeover && allows(sellable, installSku)) {
    await setLineQty(cartId, installSku, tireQty, { priceCents: prices.get(installSku), cap: MAX_TIRES_PER_ORDER });
  }

  if (fulfilment === "storage") {
    const hasStorage = lines.some(
      (line) => line.sku === SERVICE_SKU.storage || line.sku === SERVICE_SKU.storageBundle,
    );
    if (!hasStorage && allows(sellable, SERVICE_SKU.storage)) {
      await setLineQty(cartId, SERVICE_SKU.storage, 1, { priceCents: prices.get(SERVICE_SKU.storage) });
    }
  } else {
    await setLineQty(cartId, SERVICE_SKU.storage, 0);
  }
}

function readFulfilment(value: FormDataEntryValue | null): FulfilmentChoice {
  const raw = typeof value === "string" ? value : "";
  return (FULFILMENTS as string[]).includes(raw) ? (raw as FulfilmentChoice) : "install";
}

function readQty(value: FormDataEntryValue | null, fallback = 1): number {
  const parsed = Number.parseInt(typeof value === "string" ? value : "", 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.min(parsed, MAX_LINE_QTY));
}

function readSku(value: FormDataEntryValue | null): string {
  return typeof value === "string" ? value.trim().slice(0, 64) : "";
}

/* ─────────────────────────────────────────────────────────── cart actions ── */

/**
 * The cart page's "bring the basket back", for a basket a dead checkout left
 * claimed (P-035). Takes no input: it acts only on this browser's own cart,
 * and only once the claim is past the point any checkout could still be
 * running. A claim whose order stands is finished as converted instead.
 */
export async function restoreStrandedCart(): Promise<void> {
  const token = await readCartToken();
  if (!token) return;
  await releaseStaleClaim(token, (await getSession())?.id ?? null);
  refreshShop();
}

/** Product page: a set of tires plus whichever add-ons were ticked. */
export async function addTireToCart(_prev: FormState, formData: FormData): Promise<FormState> {
  const sku = readSku(formData.get("sku"));
  const qty = readQty(formData.get("qty"), 4);
  const fulfilment = readFulfilment(formData.get("fulfilment"));

  const product = await productBySku(sku);
  if (!product || product.kind !== "tire" || !product.active) {
    return { ok: false, message: "That tire is no longer in the catalogue." };
  }
  if (qty < 1) return { ok: false, message: "Choose at least one tire." };
  const slowDown = await cartAddRefused();
  if (slowDown) return { ok: false, message: slowDown };

  const addons = [
    ...new Set(
      formData
        .getAll("addon")
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim().slice(0, 64))
        .filter((value) => value.length > 0),
    ),
  ].slice(0, 8);

  /* One availability call for everything this submit could touch: the tire,
     the ticked add-ons and the service lines the fulfilment choice implies. */
  const installSku = installServiceSku();
  const gate = await kaissaGate(
    [
      sku,
      ...addons,
      fulfilment === "pickup" ? null : installSku,
      fulfilment === "storage" ? SERVICE_SKU.storage : null,
    ],
    await currentCartId(),
  );
  if (!gate.ok) return { ok: false, message: gate.message };

  const live = gate.rows?.get(sku) ?? null;
  let cap: number | null;
  let priceCents = product.priceCents;

  if (gate.rows) {
    if (live == null || !live.known || !live.orderable) {
      return {
        ok: false,
        message: "The shop is not selling that one online right now. Call us and we will sort it.",
      };
    }
    cap = maxOrderQty(live);
    priceCents = live.webPriceCents ?? product.priceCents;
  } else {
    // Standalone: the website's own shelf is the cap.
    cap = product.stock;
  }
  if (cap !== null && cap <= 0) {
    return {
      ok: false,
      message: "That size is off the shelf right now. Call the shop and we will price a backorder.",
    };
  }
  if (cap !== null && qty > cap) {
    return {
      ok: false,
      message: `We have ${cap} of that size in stock. Take what we have, or call the shop about the rest.`,
    };
  }

  const sellable = sellableFrom(gate.rows);
  const prices = livePrices(gate.rows);
  const cartId = await ensureCart();
  const tiresBefore = await tireCountOf(cartId);
  await upsertLine(cartId, product, qty, cap, priceCents);

  for (const addonSku of addons) {
    if (!allows(sellable, addonSku)) continue;
    const addon = await productBySku(addonSku);
    if (!addon || addon.kind !== "service" || !addon.active) continue;
    await setLineQty(cartId, addon.sku, addon.unit === "per tire" ? qty : 1, {
      priceCents: prices.get(addon.sku),
      cap: MAX_TIRES_PER_ORDER,
    });
  }

  await applyFulfilment(cartId, fulfilment, sellable, prices);
  await syncPerTireAddons(cartId, tiresBefore);
  refreshShop();

  return {
    ok: true,
    message: `${qty} × ${product.name} ${product.sizeCode ?? ""} is in your cart.`.replace(/\s+/g, " ").trim(),
  };
}

/** Services and storage pages: one service, one quantity. */
export async function addServiceToCart(_prev: FormState, formData: FormData): Promise<FormState> {
  const sku = readSku(formData.get("sku"));
  const qty = readQty(formData.get("qty"), 1);

  const product = await productBySku(sku);
  if (!product || product.kind !== "service" || !product.active) {
    return { ok: false, message: "We do not book that one online. Call the shop." };
  }
  const slowDown = await cartAddRefused();
  if (slowDown) return { ok: false, message: slowDown };

  const gate = await kaissaGate([sku], await currentCartId());
  if (!gate.ok) return { ok: false, message: gate.message };
  const live = gate.rows?.get(sku) ?? null;
  if (gate.rows && (live == null || !live.orderable)) {
    return {
      ok: false,
      message: "We still do that job, we just cannot book it online today. Call the shop.",
    };
  }

  const cartId = await ensureCart();
  await upsertLine(
    cartId,
    product,
    Math.max(1, qty),
    live ? maxOrderQty(live) : null,
    live?.webPriceCents ?? product.priceCents,
  );
  // A per-tire service added from the price list still follows the tires already in the basket.
  await syncPerTireAddons(cartId);
  refreshShop();

  return { ok: true, message: `${product.name} added to your cart.` };
}

/** Cart row stepper and remove button. Only ever changes a line already in this browser's cart. */
export async function updateCartLine(formData: FormData): Promise<void> {
  const sku = readSku(formData.get("sku"));
  const qty = readQty(formData.get("qty"), 1);
  const cartId = await currentCartId();
  if (cartId == null || sku.length === 0) return;

  // P-079: a stepper edits a line; it is not a way to add an arbitrary SKU.
  const [current] = await db
    .select({ qty: cartLines.qty, kind: cartLines.kind, productId: cartLines.productId })
    .from(cartLines)
    .where(and(eq(cartLines.cartId, cartId), eq(cartLines.sku, sku)))
    .limit(1);
  if (!current) return;

  // Only an increase needs permission; taking one out never does, so a
  // customer can always fix a blocked cart even with Kaissa unreachable.
  let wanted = qty;
  if (qty > current.qty) {
    if (kaissaMode()) {
      const gate = await kaissaGate([sku], cartId);
      const live = gate.ok ? (gate.rows?.get(sku) ?? null) : null;
      if (live == null || !live.orderable) {
        // Nothing to say from a bare form post; the reloaded row says it instead.
        wanted = current.qty;
      } else {
        const cap = maxOrderQty(live);
        if (cap !== null) wanted = Math.min(wanted, cap);
      }
    } else if (current.kind === "tire") {
      const [product] = await db
        .select({ stock: products.stock, active: products.active })
        .from(products)
        .where(eq(products.id, current.productId))
        .limit(1);
      wanted = product?.active ? Math.min(wanted, Math.max(product.stock, current.qty)) : current.qty;
    }
  }

  const tiresBefore = await tireCountOf(cartId);
  await setLineQty(cartId, sku, wanted, { cap: perTireAddons().includes(sku) ? MAX_TIRES_PER_ORDER : MAX_LINE_QTY });
  await syncPerTireAddons(cartId, tiresBefore);
  refreshShop();
}

export async function setFulfilmentAction(formData: FormData): Promise<void> {
  const fulfilment = readFulfilment(formData.get("fulfilment"));
  const cartId = await currentCartId();
  if (cartId == null) return;

  // The choice may pull a service line in, so the same gate applies. With no
  // answer, the choice is recorded and nothing is added.
  const gate = await kaissaGate([installServiceSku(), SERVICE_SKU.storage], cartId);
  await applyFulfilment(
    cartId,
    fulfilment,
    gate.ok ? sellableFrom(gate.rows) : new Set<string>(),
    gate.ok ? livePrices(gate.rows) : new Map(),
  );
  await syncPerTireAddons(cartId);
  refreshShop();
}

/* ───────────────────────────────────────────────────────────────── coupons ── */

function parseCodes(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Replace the cart's codes, but only if nobody changed them since `before`
 * was read: two tabs applying codes at once must not drop one silently.
 */
async function writeCoupons(cartId: number, before: string | null, codes: string[]): Promise<boolean> {
  const next = codes.length > 0 ? JSON.stringify(codes) : null;
  const written = await db
    .update(carts)
    .set({ couponCodes: next, updatedAt: Date.now() })
    .where(
      and(
        eq(carts.id, cartId),
        eq(carts.status, "active"),
        before == null ? isNull(carts.couponCodes) : eq(carts.couponCodes, before),
      ),
    )
    .returning({ id: carts.id });
  return affected(written) === 1;
}

/** Said for every code we will not apply, real or not, so the form cannot be used to find codes (P-042). */
const COUPON_REFUSED = "We cannot apply that code to this order.";

export async function applyCoupon(_prev: FormState, formData: FormData): Promise<FormState> {
  const raw = typeof formData.get("code") === "string" ? String(formData.get("code")) : "";
  const code = normaliseCode(raw);
  if (code.length === 0) return { ok: false, message: "Type a code first." };
  if (code.length > 32 || !/^[A-Z0-9_-]+$/.test(code)) return { ok: false, message: COUPON_REFUSED };

  /* Throttled before anything is read, per IP and per cart, in the shared
     store: one copy of the app per request would otherwise each grant its own
     allowance, and a script could walk the code space at full speed. */
  const ip = await requestClientIp();
  const existingCart = await currentCart();
  const callerVerdicts = await Promise.all([
    ip ? hit(`coupon:ip:${ipKey(ip)}`, COUPON_TRIES.limit, COUPON_TRIES.windowMs) : null,
    existingCart ? hit(`coupon:cart:${existingCart.id}`, COUPON_TRIES.limit, COUPON_TRIES.windowMs) : null,
  ]);
  /* H: the sitewide bucket counts only tries the caller's own buckets let
     through, so one address hammering the form exhausts its own allowance,
     never everybody's. */
  const callerRefused = callerVerdicts.find((verdict) => verdict != null && !verdict.allowed);
  const refused =
    callerRefused ??
    (await hit("coupon:sitewide", COUPON_TRIES_SITEWIDE.limit, COUPON_TRIES_SITEWIDE.windowMs).then((verdict) =>
      verdict.allowed ? undefined : verdict,
    ));
  if (refused) {
    return {
      ok: false,
      message: `Too many codes tried. Try again ${retryWording(refused.retryAfterSeconds)}.`,
    };
  }

  const session = await getSession();
  const catalog = await loadPricingCatalog({ couponCodes: [code], customerId: session?.id ?? null });
  const verdict = inspectCode(code, catalog);
  if (!verdict.eligible) {
    // A live code that only needs an account says so; every other refusal reads the same.
    return verdict.requiresSignIn
      ? { ok: false, message: `Sign in to use ${code}. Your cart comes with you.` }
      : { ok: false, message: COUPON_REFUSED };
  }

  // Only a code the engine accepts is ever stored (P-042).
  const cartId = existingCart?.id ?? (await ensureCart());
  for (let attempt = 0; attempt < 3; attempt++) {
    const [row] = await db
      .select({ couponCodes: carts.couponCodes })
      .from(carts)
      .where(eq(carts.id, cartId))
      .limit(1);
    const stored = row?.couponCodes ?? null;
    const existing = parseCodes(stored);
    if (existing.includes(code)) return { ok: false, message: `${code} is already on this order.` };
    if (existing.length >= MAX_COUPONS_PER_CART) {
      return { ok: false, message: `One order can carry ${MAX_COUPONS_PER_CART} codes. Remove one first.` };
    }
    if (await writeCoupons(cartId, stored, [...existing, code])) break;
    if (attempt === 2) return { ok: false, message: "Your cart changed while we were checking. Try again." };
  }
  refreshShop();

  // A live code the basket does not qualify for yet is kept: it starts working
  // when the second tire goes in, and the engine says what is missing.
  const priced = await readCartById(cartId);
  const rejection = priced.price?.rejectedCodes.find((entry) => entry.code === code);
  if (rejection) return { ok: true, message: `${code} saved. ${rejection.reason}` };

  const applied = priced.price?.discounts.find((discount) => discount.code === code);
  return applied
    ? { ok: true, message: `${code} applied — ${applied.label}.` }
    : { ok: true, message: `${code} accepted.` };
}

export async function removeCoupon(formData: FormData): Promise<void> {
  const raw = typeof formData.get("code") === "string" ? String(formData.get("code")) : "";
  const code = normaliseCode(raw);
  const cartId = await currentCartId();
  if (cartId == null || code.length === 0) return;

  for (let attempt = 0; attempt < 3; attempt++) {
    const [row] = await db
      .select({ couponCodes: carts.couponCodes })
      .from(carts)
      .where(eq(carts.id, cartId))
      .limit(1);
    const stored = row?.couponCodes ?? null;
    const remaining = parseCodes(stored).filter((entry) => entry !== code);
    if (await writeCoupons(cartId, stored, remaining)) break;
  }
  refreshShop();
}

/* ────────────────────────────────────────────────────────────── quick book ── */

/**
 * One service straight into the cart and on to the basket — the single primary
 * button on the storage and services pages.
 */
export async function bookAndGoToCart(formData: FormData): Promise<void> {
  const sku = readSku(formData.get("sku")) || SERVICE_SKU.storageBundle;
  const qty = readQty(formData.get("qty"), 1);
  const product = await productBySku(sku);
  if (!product || product.kind !== "service" || !product.active) redirect("/services");
  if (await cartAddRefused()) redirect("/services");

  // Kaissa has to agree before anything reaches a cart. With no answer, the
  // customer lands back on the page that describes the job rather than in a
  // basket we cannot sell from.
  const gate = await kaissaGate([sku], await currentCartId());
  if (!gate.ok) redirect("/services");
  const live = gate.rows?.get(sku) ?? null;
  if (gate.rows && live?.orderable !== true) redirect("/services");

  const cartId = await ensureCart();
  await upsertLine(
    cartId,
    product,
    Math.max(1, qty),
    live ? maxOrderQty(live) : null,
    live?.webPriceCents ?? product.priceCents,
  );
  await syncPerTireAddons(cartId);
  refreshShop();
  redirect("/cart");
}

/* ──────────────────────────────────────────────────────────────── checkout ── */

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const CheckoutSchema = z.object({
  name: z.string().trim().min(2, "Tell us who to ask for").max(80),
  email: z.string().trim().max(160).regex(EMAIL, "That does not look like an email address"),
  phone: z
    .string()
    .trim()
    .max(30)
    .refine((value) => value.replace(/\D/g, "").length >= 7, "We need a number to text when the car is ready"),
  vehicleYear: z.string().trim().max(4).optional(),
  vehicleMake: z.string().trim().max(40).optional(),
  vehicleModel: z.string().trim().max(40).optional(),
  vehicleTrim: z.string().trim().max(40).optional(),
  slot: z.string().trim().max(20).optional(),
  storageSeason: z.string().trim().max(20).optional(),
  notes: z.string().trim().max(500).optional(),
  terms: z.string().max(20).optional(),
  fingerprint: z.string().trim().max(128).optional(),
  seenTotalCents: z.string().trim().max(12).optional(),
});

/** The value the terms checkbox posts. Anything else, including nothing, is not consent. */
const TERMS_ACCEPTED = "accepted";

class CheckoutError extends Error {
  readonly errors?: Record<string, string>;
  constructor(message: string, errors?: Record<string, string>) {
    super(message);
    this.name = "CheckoutError";
    this.errors = errors;
  }
}

/** The handle on a written order. */
type Committed = {
  reference: string;
  orderId: number;
  vehicleId: number | null;
  discounts: AppliedDiscount[];
  /** The guest's confirmation token, in the clear, for the redirect only. Null for an account. */
  accessToken: string | null;
  booked: boolean;
  /** Kaissa mode: the pending record and the amount to authorise. */
  kaissa: { rowId: number; externalOrderId: string; channelTotalCents: number } | null;
  /** Standalone with a provider that holds funds: the hold to capture after commit. */
  heldPaymentId: number | null;
};

/* ──────────────────────────────────────────── Kaissa checkout, section 6.4 ──
   The order of operations is not negotiable:

     1. fresh availability for every SKU
     2. price the cart (recycling fee in store)
     3. write the local order, its bookings and its coupon uses — no stock
        movement, Kaissa owns the shelf
     4. build the request body and the external_order_id, once (hard rule 6)
     5. save the pending record with that exact body, BEFORE any payment
        (3 to 5 are one transaction)
     6. authorise the payment for channel_total, without capturing
     7. POST /orders
     8. capture, void, or hand it to the retry job

   Steps 7 and 8 belong to src/lib/kaissa/order-sync.ts, which owns the state
   machine and the capture/void rules (hard rule 11: never capture an order
   Kaissa refused). A pay-in-store reservation stops at 7: Kaissa has no way
   to record a web order as unpaid, so the shop writes it up at the till.
   ──────────────────────────────────────────────────────────────────────────*/

const KAISSA_CHECKOUT_UNREACHABLE =
  "We could not reach the shop's system, so we could not confirm your tires are on the shelf. Nothing has been charged and your cart is exactly as you left it. Try again in a minute, or call the shop.";

const KAISSA_CHECKOUT_FAILED =
  "Something went wrong sending your order to the shop. Nothing has been charged and your cart is untouched. Please try again, or call the shop and we will take it over the phone.";

const KAISSA_CHECKOUT_PAUSED =
  "Online ordering is switched off at the shop just now. Nothing has been charged and your cart is exactly as you left it — call the shop and we will take the order over the phone.";

const CHECKOUT_ALREADY_RUNNING =
  "This cart is already being placed — one order is on its way to the shop. Give it a moment and watch for the confirmation. Nothing extra has been charged, and if no confirmation arrives, call the shop before ordering again.";

const CART_CHANGED =
  "Your cart changed while you were checking out. Nothing has been charged — check the cart and place the order again.";

/**
 * True once the shop's system holds this order, or is about to: anything
 * unreadable counts as yes. Guessing "no" would invite a second order for the
 * same basket; guessing "yes" only costs a phone call.
 */
async function orderReachedKaissa(orderId: number): Promise<boolean> {
  try {
    const [row] = await db
      .select({ state: kaissaOrders.state })
      .from(kaissaOrders)
      .where(eq(kaissaOrders.orderId, orderId))
      .limit(1);
    if (row == null) return false;
    // `pending` is the retry job's (or a reservation the shop has been told
    // about): either way the order is still on its way.
    return row.state === "sent" || row.state === "pending";
  } catch (error) {
    log.error("checkout.kaissa_state_unreadable", error, { orderId });
    return true;
  }
}

/** The order stands: the claimed cart is finished. Conditional, so it runs once. */
async function convertClaimedCart(cartId: number, orderId: number): Promise<void> {
  try {
    await db
      .update(carts)
      .set({ status: "converted", convertedOrderId: orderId, checkoutClaimedAt: null, updatedAt: Date.now() })
      .where(and(eq(carts.id, cartId), eq(carts.status, "checking_out")));
  } catch (error) {
    // The retention job finishes a stale claim whose converted order stands.
    log.error("checkout.convert_cart_failed", error, { cartId, orderId });
  }
}

type AbandonOutcome = "released" | "moved_on" | "failed";

/**
 * Nothing was taken for this order and it is not going ahead (F, P-037,
 * P-018). In ONE transaction:
 *
 *   - the Kaissa record is closed, when the caller says it must never be sent
 *     (an authorisation that failed or never became ready);
 *   - the order is cancelled — only from `pending`: an order that has moved on
 *     was confirmed and paid by another path, and no late failure unwinds it.
 *     order-sync may already have cancelled it for a refusal it handled;
 *   - its bay, rack and coupon uses are given back;
 *   - and only then is the cart handed back to the customer.
 *
 * Either all of it lands or none does, so a basket is never handed back for a
 * second order while the first still holds a bay and a coupon use. A
 * transient failure (a deadlock, a dropped connection) is retried once; if it
 * still fails, the cart stays claimed, the shop is alerted to cancel the order
 * by hand, and the customer is told to call rather than to try again.
 */
async function abandonCheckout(input: {
  orderId: number;
  cartId: number;
  reference: string;
  reason: string;
  closeRecord?: { rowId: number; code: string; userMessage: string };
}): Promise<AbandonOutcome> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const at = Date.now();
    try {
      return await db.transaction(async (tx): Promise<AbandonOutcome> => {
        const [order] = await tx
          .select({ status: orders.status })
          .from(orders)
          .where(eq(orders.id, input.orderId))
          .limit(1)
          .for("update");
        if (!order) return "moved_on";
        if (order.status === "pending") {
          const moved = await tx
            .update(orders)
            .set({ status: "cancelled", cancelledAt: at, updatedAt: at })
            .where(and(eq(orders.id, input.orderId), eq(orders.status, "pending")))
            .returning({ id: orders.id });
          if (affected(moved) === 0) return "moved_on";
        } else if (order.status !== "cancelled") {
          return "moved_on";
        }
        await cancelOrderSideEffects(tx, input.orderId, at);
        if (input.closeRecord) {
          await tx
            .update(kaissaOrders)
            .set({
              state: "failed",
              nextAttemptAt: null,
              lastErrorCode: input.closeRecord.code,
              lastUserMessage: input.closeRecord.userMessage,
              updatedAt: at,
            })
            .where(and(eq(kaissaOrders.id, input.closeRecord.rowId), eq(kaissaOrders.state, "pending")));
        }
        await tx
          .update(carts)
          .set({ status: "active", checkoutClaimedAt: null, convertedOrderId: null, updatedAt: at })
          .where(and(eq(carts.id, input.cartId), eq(carts.status, "checking_out")));
        return "released";
      });
    } catch (error) {
      lastError = error;
    }
  }
  log.error("checkout.abandon_failed", lastError, { orderId: input.orderId, cartId: input.cartId, reason: input.reason });
  await notifyIntegrationAlert({
    subject: `Web order ${input.reference} could not be cancelled after a failed checkout`,
    text: [
      "A checkout failed after the order was written, and the website could not cancel it.",
      "Nothing was charged. The order still holds its bay booking and any coupon use, and the",
      "customer's basket is locked so it cannot be ordered twice.",
      "",
      "Cancel the order in the admin; the customer has been asked to call the shop.",
      `Reason: ${input.reason}`,
    ].join("\n"),
    orderId: input.orderId,
    relatedRef: input.reference,
    dedupeKey: `checkout:abandon-failed:${input.orderId}`,
  });
  return "failed";
}

/** What the customer reads when abandonCheckout could not finish. */
function abandonFailedMessage(reference: string): string {
  return `Your order did not go through, and nothing has been charged — but we could not tidy it away. Please call the shop on ${SHOP.phone} before trying again, and quote ${reference}.`;
}

/**
 * order-sync moves a confirmed order to `paid` once the authorisation is
 * captured, and it alone decides that. All the storefront adds is the bay: a
 * paid order with a slot is `scheduled`. Conditional on `paid`, so an order
 * whose capture failed stays `pending`.
 */
async function markOrderScheduled(orderId: number, from: "paid" | "pending"): Promise<void> {
  try {
    await db
      .update(orders)
      .set({ status: "scheduled", updatedAt: Date.now() })
      .where(and(eq(orders.id, orderId), eq(orders.status, from)));
  } catch (error) {
    log.error("checkout.mark_scheduled_failed", error, { orderId });
  }
}

/** 422: put the cart back to what Kaissa says it can actually fill. */
async function applyUnfulfillable(cartId: number, lines: UnfulfillableLine[]): Promise<void> {
  const tiresBefore = await tireCountOf(cartId);
  for (const line of Array.isArray(lines) ? lines : []) {
    if (typeof line?.sku !== "string" || line.sku.length === 0) continue;
    const available =
      typeof line.available === "number" && Number.isFinite(line.available)
        ? Math.max(0, Math.floor(line.available))
        : 0;
    await setLineQty(cartId, line.sku, line.reason === "insufficient_stock" ? available : 0);
  }
  await syncPerTireAddons(cartId, tiresBefore);
}

/**
 * Kaissa has no field for an appointment and does not store a phone number
 * (spec section 8), so the shop gets both by email. The body is read back
 * from the order and the booking row, which exist by now. Never throws.
 */
async function queueAppointmentRequest(notice: OrderNotice): Promise<void> {
  try {
    await notifyAppointmentRequest(notice);
  } catch (error) {
    log.error("checkout.appointment_request_failed", error, { orderId: notice.orderId });
  }
}

/**
 * The customer's written copy of the order (CPA 2002 s.39; P-010), built from
 * the committed rows with their FULL name. A guest's copy links back to their
 * confirmation with the token only their checkout held; an account holder's
 * links to the account. Deduped per order, so whichever path reaches it first
 * — this one, or order-sync's for a confirmed Kaissa order — sends it.
 *
 * Runs after the commit and never throws: the order stands whether or not the
 * letter could be queued, and a failure is logged for the shop to follow up.
 */
async function queueConfirmation(orderId: number, accessToken: string | null): Promise<void> {
  try {
    const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!order || order.personalDataErasedAt != null || !order.email.includes("@")) return;

    const [lines, discounts, booking, paymentRows] = await Promise.all([
      db.select().from(orderLines).where(eq(orderLines.orderId, orderId)).orderBy(asc(orderLines.id)),
      db.select().from(orderDiscounts).where(eq(orderDiscounts.orderId, orderId)).orderBy(asc(orderDiscounts.id)),
      db
        .select()
        .from(appointments)
        .where(and(eq(appointments.orderId, orderId), ne(appointments.status, "cancelled")))
        .orderBy(asc(appointments.startsAt))
        .limit(1),
      db
        .select({ state: payments.state, amountCents: payments.amountCents })
        .from(payments)
        .where(eq(payments.orderId, orderId)),
    ]);

    const sum = (state: string) =>
      paymentRows.filter((row) => row.state === state).reduce((total, row) => total + row.amountCents, 0);
    const payment =
      order.paymentMethod === "pay_in_store"
        ? ({ method: "pay_in_store" } as const)
        : order.paymentMethod === "demo"
          ? ({ method: "demo" } as const)
          : ({ method: "card", last4: order.paymentLast4, capturedCents: sum("captured"), authorisedCents: sum("authorised") } as const);

    const origin = siteOrigin();
    const orderUrl = !origin
      ? null
      : order.userId != null
        ? `${origin}/account/orders/${order.id}`
        : accessToken
          ? `${origin}${confirmationPath(order.reference, accessToken)}`
          : null;
    const seller = sellerParticulars();
    const appointment = booking[0];

    const template = orderConfirmationEmail({
      orderId,
      reference: order.reference,
      placedAt: order.placedAt,
      customerName: order.name,
      lines: lines.map((line) => ({
        name: line.name,
        sku: line.sku,
        sizeCode: line.sizeCode,
        loadIndex: line.loadIndex,
        speedRating: line.speedRating,
        qty: line.qty,
        unitPriceCents: line.unitPriceCents,
        lineTotalCents: line.lineTotalCents,
      })),
      discounts: discounts.map((discount) => ({
        label: discount.label,
        code: discount.code,
        amountCents: discount.amountCents,
      })),
      subtotalCents: order.subtotalCents,
      installationCents: order.installationCents,
      ecoFeeCents: order.ecoFeeCents,
      tireCount: lines.filter((line) => line.kind === "tire").reduce((total, line) => total + line.qty, 0),
      taxCents: order.taxCents,
      taxRateBps: shopSettings().taxRateBps,
      totalCents: order.totalCents,
      payment,
      fulfilment: {
        mode: order.fulfilment as "install" | "pickup" | "ship" | "storage",
        appointment: appointment
          ? {
              reference: appointment.reference,
              type: appointment.type,
              startsAt: appointment.startsAt,
              endsAt: appointment.endsAt,
              bay: appointment.bay,
            }
          : null,
      },
      orderUrl,
      termsVersion: order.termsVersion,
      termsUrl: origin ? `${origin}/terms` : null,
      // P-065: the receipt carries the GST/HST number wherever it is configured.
      seller: { ...seller, hstNumber: seller.hstNumber ?? SHOP.hstNumber },
    });
    await queueEmail({ ...template, to: order.email });
  } catch (error) {
    log.error("checkout.confirmation_not_queued", error, { orderId });
  }
}

/** "Fitting appointment Thu 11 Sep 10:00 a.m. Toronto" — what Kaissa staff read on the service line. */
const APPOINTMENT_WHAT: Record<"install" | "changeover" | "storage_dropoff", string> = {
  install: "Fitting appointment",
  changeover: "Changeover appointment",
  storage_dropoff: "Storage drop-off",
};

function fieldErrors(issues: z.ZodIssue[]): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const issue of issues) {
    const key = String(issue.path[0] ?? "form");
    if (!errors[key]) errors[key] = issue.message;
  }
  return errors;
}

export async function placeOrder(_prev: FormState, formData: FormData): Promise<FormState> {
  /* ── 0. may this deployment take an order at all (P-004) ── */
  const readiness = checkoutReadiness();
  if (!readiness.ok) return { ok: false, message: readiness.message };
  const { kaissa, provider, termsVersion } = readiness;

  const parsed = CheckoutSchema.safeParse(Object.fromEntries(formData.entries()));
  if (!parsed.success) {
    return { ok: false, message: "Check the highlighted fields.", errors: fieldErrors(parsed.error.issues) };
  }
  const input = {
    name: parsed.data.name,
    email: parsed.data.email,
    phone: parsed.data.phone,
    vehicleYear: parsed.data.vehicleYear ?? "",
    vehicleMake: parsed.data.vehicleMake ?? "",
    vehicleModel: parsed.data.vehicleModel ?? "",
    vehicleTrim: parsed.data.vehicleTrim ?? "",
    slot: parsed.data.slot ?? "",
    storageSeason: parsed.data.storageSeason ?? "",
    notes: parsed.data.notes ?? "",
    fingerprint: parsed.data.fingerprint ?? "",
    seenTotalCents: Number.parseInt(parsed.data.seenTotalCents ?? "", 10),
  };

  // CPA 2002 s.38(2): an express step to accept the terms before the agreement.
  if (parsed.data.terms !== TERMS_ACCEPTED) {
    return {
      ok: false,
      message: "Tick the box to agree to the terms of sale before placing the order.",
      errors: { terms: "Agree to the terms of sale to place the order" },
    };
  }

  /* ── the cart, by cookie and identity (P-047) ── */
  const live = await currentCart();
  const cart = live ? await readCart() : null;
  if (!live || !cart || cart.id == null || cart.lines.length === 0 || cart.price == null) {
    const token = await readCartToken();
    if (token) {
      const [claimed] = await db
        .select({ status: carts.status })
        .from(carts)
        .where(and(eq(carts.token, token), cartIdentityFilter((await getSession())?.id ?? null)))
        .limit(1);
      // A second press of Place order, after the first has claimed or converted the cart.
      if (claimed?.status === "checking_out" || claimed?.status === "converted") {
        return { ok: false, message: CHECKOUT_ALREADY_RUNNING };
      }
    }
    return { ok: false, message: "Your cart is empty." };
  }
  /* Bound to non-null consts before the helpers below close over them: a
     hoisted declaration cannot see a narrowing that happened above it. */
  const basket: CartView = cart;
  const cartId: number = cart.id;
  const price: PriceResult = cart.price;
  if (cart.degraded) {
    return {
      ok: false,
      message: "We could not confirm today's offers. Reload the page and try again.",
    };
  }

  /* ── per-tire services match the tires (P-041) ── */
  const addons = perTireAddons();
  if (cart.tireCount > MAX_TIRES_PER_ORDER) {
    return {
      ok: false,
      message: `One web order can carry up to ${MAX_TIRES_PER_ORDER} tires. Call the shop on ${SHOP.phone} and we will set up the larger order.`,
    };
  }
  if (cart.tireCount > 0 && cart.lines.some((line) => addons.includes(line.sku) && line.qty !== cart.tireCount)) {
    await syncPerTireAddons(cartId);
    refreshShop();
    return {
      ok: false,
      message: `We matched the fitting and per-tire parts to your ${cart.tireCount} tires. Nothing has been charged — check the total and place the order again.`,
    };
  }

  /* ── the total the customer saw (P-040) ── */
  if (input.fingerprint !== cartFingerprint(cart)) {
    const seen = Number.isSafeInteger(input.seenTotalCents) ? input.seenTotalCents : null;
    return {
      ok: false,
      message:
        seen != null && seen !== price.totalCents
          ? `Your total changed from ${formatCents(seen)} to ${formatCents(price.totalCents)} since this page loaded. Nothing has been charged — check the order and place it again.`
          : "Your order changed since this page loaded. Nothing has been charged — reload the page, check the order and place it again.",
    };
  }

  /* ── nothing that has left the catalogue, at today's price (P-040, P-079).
        A cart line freezes the price it was added at, so a tab left open
        through a price change would charge yesterday's number. In Kaissa
        mode the live web price decides — a null there means the catalogue
        price stands (6.2); in standalone mode the catalogue is the price.
        Either way the cart is rewritten and the order stops: nobody is
        charged a price they were not shown. ── */
  const catalogue = new Map(
    (
      await db
        .select({ sku: products.sku, priceCents: products.priceCents, active: products.active })
        .from(products)
        .where(inArray(products.sku, cart.lines.map((line) => line.sku)))
    ).map((row) => [row.sku, row] as const),
  );

  const retired = cart.lines.filter((line) => catalogue.get(line.sku)?.active !== true);
  if (retired.length > 0) {
    for (const line of retired) await setLineQty(cartId, line.sku, 0);
    await syncPerTireAddons(cartId, cart.tireCount);
    refreshShop();
    return {
      ok: false,
      message: `${retired.map((line) => line.name).join(", ")} ${retired.length === 1 ? "is" : "are"} no longer sold online, so we took ${retired.length === 1 ? "it" : "them"} out of your cart. Nothing has been charged — check the total and place the order again.`,
    };
  }

  /** Rewrites any line not at `today`'s price and stops the order, telling the customer what moved. */
  async function repriceTo(todayFor: (line: CartLineView, listed: number) => number): Promise<FormState | null> {
    const repriced: string[] = [];
    for (const line of basket.lines) {
      const listed = catalogue.get(line.sku)?.priceCents ?? line.unitPriceCents;
      const today = todayFor(line, listed);
      if (today === line.unitPriceCents) continue;
      await db
        .update(cartLines)
        .set({ unitPriceCents: today, updatedAt: Date.now() })
        .where(and(eq(cartLines.cartId, cartId), eq(cartLines.sku, line.sku)));
      repriced.push(
        `${line.name} is now ${formatCents(today)}, ${today > line.unitPriceCents ? "up" : "down"} from ${formatCents(line.unitPriceCents)}`,
      );
    }
    if (repriced.length > 0) {
      refreshShop();
      return {
        ok: false,
        message: `The shop's price changed while you were checking out: ${repriced.join(", ")}. Your cart has been updated to today's price. Nothing has been charged — check the total and place the order again.`,
      };
    }
    return null;
  }

  // Standalone: the catalogue is the price, so this needs nothing from Kaissa.
  if (!kaissa) {
    const changed = await repriceTo((_line, listed) => listed);
    if (changed) return changed;
  }

  const now = Date.now();
  const session = await getSession();
  const apptType = appointmentTypeFor(cart.lines);
  const wantsStorage = cart.lines.some((line) => line.kind === "service" && line.category === "storage");

  /* ── the slot: only one this shop would offer right now (P-039) ── */
  let slotStartsAt: number | null = null;
  let noSlotsOffered = false;
  if (apptType != null) {
    if (input.slot === "") {
      // The form tells a customer with every bay booked that the shop will
      // call them; that promise is honoured, not refused.
      const offered = await availableSlots(undefined, new Date(now));
      if (offered.length > 0) {
        return {
          ok: false,
          message: "Pick a time for the car to be in the bay.",
          errors: { slot: "Choose an appointment slot" },
        };
      }
      noSlotsOffered = true;
    } else {
      const slot = await offeredSlot(input.slot, new Date(now));
      if (!slot) {
        return {
          ok: false,
          message: "That time is not available any more. Pick another one.",
          errors: { slot: "Choose one of the times listed" },
        };
      }
      slotStartsAt = slot.startsAt;
    }
  }

  let storageSeason: StorageSeasonOption | undefined;
  if (wantsStorage) {
    storageSeason = storageSeasonOptions(new Date(now)).find((option) => option.key === input.storageSeason);
    if (!storageSeason) {
      return {
        ok: false,
        message: "Choose which season we are racking your set for.",
        errors: { storageSeason: "Choose a storage season" },
      };
    }
  }

  /* ── A: how often this caller may place an order. Counted only for a
        submit that passed every local check above, and before anything costs
        a Kaissa request or writes a row (B). ── */
  const limited = await orderAttemptRefused(cartId);
  if (limited) return { ok: false, message: limited };

  /* ── 6.4 step 1: fresh availability for every SKU, before anything is
        written. The cart page's read may be up to 30 seconds old; nothing is
        sold on it (section 8). A SKU Kaissa will not fill stops the checkout
        here, with the cart corrected and nothing written. Checkout reads are
        not throttled by the Kaissa budget — it exists to keep them working —
        so every cheap local refusal and the caller's own limit come first. ── */
  let liveRows: Map<string, LiveAvailability> | null = null;
  if (kaissa) {
    try {
      liveRows = await availabilityFresh(
        cart.lines.map((line) => line.sku),
        { purpose: "checkout" },
      );
    } catch (error) {
      logKaissaFailure(error, "availability at checkout");
      /* A refused key is not a passing outage: the shop cannot sell at all
         until someone fixes it, so the developer is told (section 5). Deduped
         by the hour inside the notifier, and it never throws. */
      if (error instanceof KaissaError && (error.status === 401 || error.status === 403)) {
        await notifyKaissaAuthFailure("a customer's checkout", {
          code: error.code,
          status: error.status,
          requestId: error.requestId,
        });
      }
      return { ok: false, message: KAISSA_CHECKOUT_UNREACHABLE };
    }

    const dropped: string[] = [];
    const trimmed: string[] = [];
    const tiresBefore = cart.tireCount;
    for (const line of cart.lines) {
      const row = liveRows.get(line.sku);
      if (row == null || !row.known || !row.orderable) {
        await setLineQty(cartId, line.sku, 0);
        dropped.push(line.name);
        continue;
      }
      const cap = maxOrderQty(row);
      if (cap !== null && line.qty > cap) {
        await setLineQty(cartId, line.sku, cap);
        trimmed.push(cap === 0 ? line.name : `${line.name} (${cap} left)`);
      }
    }

    if (dropped.length > 0 || trimmed.length > 0) {
      await syncPerTireAddons(cartId, tiresBefore);
      refreshShop();
      const parts = [
        dropped.length > 0
          ? `${dropped.join(", ")} ${dropped.length === 1 ? "is" : "are"} no longer available`
          : null,
        trimmed.length > 0 ? `we have fewer of ${trimmed.join(", ")} than you asked for` : null,
      ].filter((part): part is string => part != null);
      return {
        ok: false,
        message: `Your cart changed while you were typing: ${parts.join(", and ")}. Nothing has been charged — check the cart and place the order again.`,
      };
    }
    // And at today's price (6.2): Kaissa's live web price, or the catalogue's when it has none.
    const live = liveRows;
    const changed = await repriceTo((line, listed) => live.get(line.sku)?.webPriceCents ?? listed);
    if (changed) return changed;
  }

  // A storage contract belongs to a customer account, so it is only written
  // for a signed-in shopper. A guest still gets the drop-off appointment and
  // the season on the order; the rack is assigned at the counter.
  const writeStorageContract = wantsStorage && session?.id != null;

  const vehicleLabel = [input.vehicleYear, input.vehicleMake, input.vehicleModel, input.vehicleTrim]
    .filter((part) => part.length > 0)
    .join(" ");

  const noteParts = [
    vehicleLabel ? `Vehicle: ${vehicleLabel}` : null,
    wantsStorage && storageSeason ? `Storage: ${storageSeason.label}` : null,
    noSlotsOffered ? "No bay free in the next two weeks: call the customer to book a time." : null,
    input.notes || null,
  ].filter((part): part is string => part != null && part.length > 0);

  /**
   * Kaissa has no appointment field, so the time rides on the service line's
   * description, where the staff who do the job will see it (section 8).
   */
  function appointmentDescriptions(): Record<string, string> | undefined {
    if (slotStartsAt == null || apptType == null) return undefined;
    const serviceLine =
      basket.lines.find((line) => line.kind === "service" && line.category !== "storage") ??
      basket.lines.find((line) => line.kind === "service");
    if (!serviceLine) return undefined;
    return {
      [serviceLine.sku]: `${APPOINTMENT_WHAT[apptType]} ${formatDateTime(slotStartsAt)} Toronto${
        vehicleLabel ? ` · ${vehicleLabel}` : ""
      }`,
    };
  }

  /* ── the write: one transaction (P-034, P-036, P-058).

     Claims the cart, decrements the shelf (standalone), writes the order, its
     lines and discounts, books the bay and the rack, takes the coupon uses
     and — in Kaissa mode — saves the pending record. Any refusal rolls all of
     it back, the claim included, so a refused order leaves nothing behind. ── */
  async function commitOrder(tx: Tx): Promise<Committed> {
    /* ── A: a reservation nobody pays for until they turn up is free to make,
          so one address or phone number may hold only so many open at once.
          Counted under a transaction-scoped advisory lock per address and per
          number (namespace 1, then 2, always in that order), so two
          checkouts for the same person queue here instead of both counting
          the same total. ── */
    if (!provider.holdsFunds) {
      const emailKey = input.email.trim().toLowerCase();
      const phoneKey = input.phone.replace(/\D/g, "");
      await tx.execute(sql`select pg_advisory_xact_lock(1, hashtext(${emailKey}))`);
      await tx.execute(sql`select pg_advisory_xact_lock(2, hashtext(${phoneKey}))`);
      const [open] = await tx
        .select({
          byEmail: sql<number>`count(*) filter (where lower(${orders.email}) = ${emailKey})::int`,
          byPhone: sql<number>`count(*) filter (where regexp_replace(coalesce(${orders.phone}, ''), '\\D', '', 'g') = ${phoneKey})::int`,
        })
        .from(orders)
        .where(and(eq(orders.paymentStatus, "unpaid"), inArray(orders.status, ["pending", "scheduled"])));
      if ((open?.byEmail ?? 0) >= MAX_OPEN_RESERVATIONS || (open?.byPhone ?? 0) >= MAX_OPEN_RESERVATIONS) {
        throw new CheckoutError(
          `There are already ${MAX_OPEN_RESERVATIONS} reservations waiting to be paid at the counter under this email address or phone number. Pay for or cancel one of them first, or call the shop on ${SHOP.phone}. Nothing has been charged.`,
        );
      }
    }

    /* ── claim the cart. Exactly one submit moves the row off `active`; the
          other stops here with nothing written, nothing authorised and no
          second order (hard rule 6 in Kaissa mode; P-031 in both). ── */
    const claimed = await tx
      .update(carts)
      .set({ status: "checking_out", checkoutClaimedAt: now, updatedAt: now })
      .where(and(eq(carts.id, cartId), eq(carts.status, "active")))
      .returning({ id: carts.id });
    if (affected(claimed) !== 1) throw new CheckoutError(CHECKOUT_ALREADY_RUNNING);

    /* ── the lines being committed are the lines that were priced. Another
          tab may have edited them between the read above and the claim; the
          claim now holds them still. ── */
    const held = await tx
      .select({ sku: cartLines.sku, qty: cartLines.qty, unitPriceCents: cartLines.unitPriceCents })
      .from(cartLines)
      .where(eq(cartLines.cartId, cartId));
    const priced = new Map(basket.lines.map((line) => [line.sku, line] as const));
    if (
      held.length !== priced.size ||
      held.some((row) => {
        const line = priced.get(row.sku);
        return !line || line.qty !== row.qty || line.unitPriceCents !== row.unitPriceCents;
      })
    ) {
      throw new CheckoutError(CART_CHANGED);
    }

    /* ── D: Kaissa mode, paid at the counter. Kaissa holds no stock for a
          reservation it never receives, so its live count still includes
          every set already reserved here. Lock the products first (id order:
          checkout's lock order, and two checkouts for the same SKU queue
          here), then promise only what is left once the open, unsent
          pay-in-store reservations are taken off. ── */
    if (kaissa && !provider.holdsFunds && liveRows) {
      const rows = liveRows;
      const capped = basket.lines.filter((line) => {
        const row = rows.get(line.sku);
        return row != null && maxOrderQty(row) !== null;
      });
      if (capped.length > 0) {
        await tx
          .select({ id: products.id })
          .from(products)
          .where(inArray(products.id, capped.map((line) => line.productId)))
          .orderBy(asc(products.id))
          .for("update");
        const held = new Map(
          (
            await tx
              .select({ sku: orderLines.sku, qty: sql<number>`sum(${orderLines.qty})::int` })
              .from(orderLines)
              .innerJoin(orders, eq(orders.id, orderLines.orderId))
              .innerJoin(kaissaOrders, eq(kaissaOrders.orderId, orders.id))
              .where(
                and(
                  inArray(orderLines.sku, capped.map((line) => line.sku)),
                  eq(kaissaOrders.state, "pending"),
                  isNull(kaissaOrders.paymentId),
                  eq(orders.paymentMethod, "pay_in_store"),
                  inArray(orders.status, ["pending", "scheduled"]),
                ),
              )
              .groupBy(orderLines.sku)
          ).map((row) => [row.sku, Number(row.qty)] as const),
        );
        for (const line of capped) {
          const cap = maxOrderQty(rows.get(line.sku) as LiveAvailability) ?? 0;
          const left = Math.max(0, cap - (held.get(line.sku) ?? 0));
          if (line.qty > left) {
            throw new CheckoutError(
              left === 0
                ? `${line.name} has just been reserved by another customer. Take it out of your cart, or call the shop and we will price a backorder. Nothing has been charged.`
                : `We can promise ${left} of ${line.name}: the rest are reserved for customers paying at the counter. Bring the quantity down and place the order again. Nothing has been charged.`,
            );
          }
        }
      }
    }

    /* ── stock (standalone): a conditional decrement per tire, in product id
          order so two baskets never lock the same rows in opposite orders.
          The running balance comes back from RETURNING (P-034). Kaissa mode
          skips it: the shop's system owns the shelf and was asked a moment
          ago. ── */
    const decremented: { line: CartLineView; balanceAfter: number; unitCostCents: number | null }[] = [];
    if (!kaissa) {
      const tires = basket.lines.filter((line) => line.kind === "tire").sort((a, b) => a.productId - b.productId);
      for (const line of tires) {
        const [row] = await tx
          .update(products)
          .set({ stock: sql`${products.stock} - ${line.qty}`, updatedAt: now })
          .where(and(eq(products.id, line.productId), eq(products.active, true), sql`${products.stock} >= ${line.qty}`))
          .returning({ stock: products.stock, costCents: products.costCents });
        if (!row) {
          const [shelf] = await tx
            .select({ stock: products.stock })
            .from(products)
            .where(eq(products.id, line.productId))
            .limit(1);
          const left = shelf?.stock ?? 0;
          throw new CheckoutError(
            left > 0
              ? `We only have ${left} of ${line.name} left. Bring the quantity down in your cart and place the order again. Nothing has been charged.`
              : `${line.name} has just sold out. Take it out of your cart, or call the shop and we will price a backorder. Nothing has been charged.`,
          );
        }
        decremented.push({ line, balanceAfter: row.stock, unitCostCents: row.costCents });
      }
    }

    /* ── save the vehicle, but only against a real account ── */
    let vehicleId: number | null = null;
    const vehicleYear = Number.parseInt(input.vehicleYear, 10);
    if (
      session?.id != null &&
      Number.isFinite(vehicleYear) &&
      vehicleYear >= 1950 &&
      vehicleYear <= new Date(now).getUTCFullYear() + 2 &&
      input.vehicleMake.length > 0 &&
      input.vehicleModel.length > 0
    ) {
      const [existing] = await tx
        .select({ id: vehicles.id })
        .from(vehicles)
        .where(
          and(
            eq(vehicles.userId, session.id),
            eq(vehicles.year, vehicleYear),
            eq(vehicles.make, input.vehicleMake),
            eq(vehicles.model, input.vehicleModel),
          ),
        )
        .limit(1);
      if (existing) {
        vehicleId = existing.id;
      } else {
        const [created] = await tx
          .insert(vehicles)
          .values({
            userId: session.id,
            year: vehicleYear,
            make: input.vehicleMake,
            model: input.vehicleModel,
            trim: input.vehicleTrim || null,
            sizeCode: basket.lines.find((line) => line.sizeCode)?.sizeCode ?? null,
          })
          .returning({ id: vehicles.id });
        vehicleId = created?.id ?? null;
      }
    }

    /* ── the order. Every figure comes straight from priceCart. A guest gets
          a 256-bit token for the confirmation link; only its hash is stored
          (P-080). The reference is drawn until one is free — ON CONFLICT
          keeps the transaction usable through a collision. ── */
    const accessToken = session?.id == null ? randomToken() : null;
    let orderId: number | null = null;
    let reference = "";
    for (let attempt = 0; attempt < 6 && orderId == null; attempt++) {
      reference = orderReference();
      const [row] = await tx
        .insert(orders)
        .values({
          reference,
          userId: session?.id ?? null,
          email: input.email,
          name: input.name,
          phone: input.phone,
          // Kaissa holds the order at pending until it has answered. Here, a
          // reservation with a bay is scheduled and one without is pending —
          // never paid: no money has moved (P-004, P-031).
          status: !kaissa && slotStartsAt != null ? "scheduled" : "pending",
          fulfilment: basket.fulfilment,
          vehicleId,
          subtotalCents: price.subtotalCents,
          discountTotalCents: price.discountTotalCents,
          ecoFeeCents: price.ecoFeeCents,
          installationCents: price.installationCents,
          taxCents: price.taxCents,
          totalCents: price.totalCents,
          currency: "CAD",
          paymentMethod: provider.method,
          paymentStatus: "unpaid",
          notes: noteParts.length > 0 ? noteParts.join("\n") : null,
          termsVersion,
          termsAcceptedAt: now,
          accessTokenHash: accessToken ? hashToken(accessToken) : null,
          placedAt: now,
          paidAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: orders.id });
      if (row) orderId = row.id;
    }
    if (orderId == null) throw new Error("no free order reference after six draws");

    /* ── lines ── */
    const productRows = await tx
      .select()
      .from(products)
      .where(inArray(products.sku, price.lines.map((line) => line.sku)));
    const productBySkuMap = new Map(productRows.map((row) => [row.sku, row]));
    for (const pricedLine of price.lines) {
      const product = productBySkuMap.get(pricedLine.sku);
      const cartLine = basket.lines.find((line) => line.sku === pricedLine.sku);
      const lineDiscount = pricedLine.discounts.reduce((total, discount) => total + discount.amountCents, 0);
      await tx.insert(orderLines).values({
        orderId,
        productId: product?.id ?? null,
        sku: pricedLine.sku,
        name: product?.name ?? pricedLine.sku,
        kind: pricedLine.kind,
        category: pricedLine.category,
        brandSlug: cartLine?.brandSlug ?? null,
        sizeCode: product?.sizeCode ?? null,
        loadIndex: product?.loadIndex ?? null,
        speedRating: product?.speedRating ?? null,
        qty: pricedLine.qty,
        unitPriceCents: pricedLine.unitPriceCents,
        lineSubtotalCents: pricedLine.lineSubtotalCents,
        lineDiscountCents: lineDiscount,
        lineTotalCents: pricedLine.lineTotalCents,
        unitCostCents: product?.costCents ?? null,
      });
    }

    /* ── discounts. The engine may report line discounts only on the lines,
          so reconcile against discountTotalCents rather than assuming. ── */
    const applied = [...price.discounts];
    const appliedTotal = applied.reduce((total, discount) => total + discount.amountCents, 0);
    if (appliedTotal !== price.discountTotalCents) {
      for (const pricedLine of price.lines) applied.push(...pricedLine.discounts);
    }
    for (const discount of applied) {
      await tx.insert(orderDiscounts).values({
        orderId,
        promotionId: discount.promotionId,
        code: discount.code,
        label: discount.label,
        amountCents: discount.amountCents,
        scope: discount.scope,
        sku: discount.sku,
      });
    }

    /* ── the ledger: one sale movement per tire line, balance from RETURNING ── */
    for (const { line, balanceAfter, unitCostCents } of decremented) {
      await tx.insert(inventoryMovements).values({
        productId: line.productId,
        sku: line.sku,
        delta: -line.qty,
        reason: "sale",
        balanceAfter,
        orderId,
        reference,
        unitCostCents,
        occurredAt: now,
        createdAt: now,
        updatedAt: now,
      });
    }

    /* ── the bay and the rack, allocated here so a concurrent checkout cannot
          take them between the check above and this write (P-019) ── */
    let booked = false;
    if (slotStartsAt != null && apptType != null) {
      const minutes = appointmentMinutes(apptType);
      const serviceLine = basket.lines.find((line) => line.kind === "service" && line.category !== "storage");
      const bay = await bookBay(
        tx,
        {
          userId: session?.id ?? null,
          vehicleId,
          orderId,
          serviceProductId: serviceLine?.productId ?? null,
          type: apptType,
          startsAt: slotStartsAt,
          endsAt: slotStartsAt + minutes * 60_000,
          durationMinutes: minutes,
          customerNote: noteParts.length > 0 ? noteParts.join(" — ") : null,
          createdAt: now,
          updatedAt: now,
        },
        now,
      );
      if (!bay) {
        throw new CheckoutError("That slot filled up while you were typing. Pick another one. Nothing has been charged.", {
          slot: "No bay free at that time",
        });
      }
      booked = true;
    }

    if (writeStorageContract && storageSeason && session?.id != null) {
      const storageLine = basket.lines.find((line) => line.category === "storage");
      const rack = await bookStorageBay(
        tx,
        {
          userId: session.id,
          vehicleId,
          orderId,
          season: storageSeason.season,
          tireCount: 4,
          tireDescription:
            storageSeason.season === "summer"
              ? "Summer set, off the car at changeover"
              : "Winter set, off the car at changeover",
          sizeCode: basket.lines.find((line) => line.kind === "tire")?.sizeCode ?? null,
          startsAt: storageSeason.startsAt,
          endsAt: storageSeason.endsAt,
          priceCents: storageLine?.unitPriceCents ?? 0,
          autoRenew: false,
          createdAt: now,
          updatedAt: now,
        },
        now,
      );
      if (!rack) {
        throw new CheckoutError(
          `Every storage rack is spoken for this season. Call the shop on ${SHOP.phone} and we will find room. Nothing has been charged.`,
        );
      }
    }

    /* ── coupon uses, counted against every cap INSIDE this transaction
          (P-036). A cap reached by a concurrent checkout throws
          PromotionRedemptionError and the whole order rolls back. ── */
    await recordRedemptions(tx, { orderId, userId: session?.id ?? null, discounts: applied });

    /* ── Kaissa: the body and the id, built once and never rebuilt (hard rule
          6), saved as the pending record in the same transaction as the
          order — before any payment exists. ── */
    let kaissaRecord: Committed["kaissa"] = null;
    if (kaissa) {
      const settings = shopSettings();
      const externalOrderId = externalOrderIdFor(reference);
      const built = buildOrderBody({
        externalOrderId,
        placedAt: new Date(now),
        // Hard rule 8: Kaissa stores only these two. The phone goes by email.
        customer: { name: input.name, email: input.email },
        priced: price,
        // The shop does not ship. Fulfilment is install, pickup or storage.
        shippingCents: 0,
        taxRateBps: settings.taxRateBps,
        taxShipping: settings.taxShipping,
        lineDescriptions: appointmentDescriptions(),
      });
      const [row] = await tx
        .insert(kaissaOrders)
        .values({
          orderId,
          externalOrderId,
          requestBody: JSON.stringify(built.body),
          state: "pending",
          attempts: 0,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: kaissaOrders.id });
      kaissaRecord = { rowId: row.id, externalOrderId, channelTotalCents: built.totals.channelTotalCents };
    }

    /* ── standalone: the payment, in this transaction. Pay in store records
          nothing and the order stays `unpaid`; a provider that holds funds
          records its hold here and is captured once this commits. ── */
    let heldPaymentId: number | null = null;
    if (!kaissa) {
      const authorisation = await provider.authorize(
        { amountCents: price.totalCents, orderId, orderReference: reference, customerEmail: input.email },
        tx,
      );
      if (authorisation.paymentStatus !== "unpaid") {
        await tx
          .update(orders)
          .set({
            paymentStatus: authorisation.paymentStatus,
            paidAt: authorisation.paymentStatus === "paid" ? now : null,
            updatedAt: now,
          })
          .where(eq(orders.id, orderId));
      }
      if (authorisation.paymentStatus === "authorised") heldPaymentId = authorisation.paymentId;
    }

    /* ── the cart. Standalone converts it here; Kaissa mode keeps the claim
          until Kaissa answers, but records the order now so a checkout that
          dies is finished as converted rather than handed back next to a
          live order (P-058). ── */
    const closed = await tx
      .update(carts)
      .set(
        kaissa
          ? { convertedOrderId: orderId, updatedAt: now }
          : { status: "converted", convertedOrderId: orderId, checkoutClaimedAt: null, updatedAt: now },
      )
      .where(and(eq(carts.id, cartId), eq(carts.status, "checking_out")))
      .returning({ id: carts.id });
    if (affected(closed) !== 1) throw new CheckoutError(CHECKOUT_ALREADY_RUNNING);

    return {
      reference,
      orderId,
      vehicleId,
      discounts: applied,
      accessToken,
      booked,
      kaissa: kaissaRecord,
      heldPaymentId,
    };
  }

  /* ────────────────────────────────────── the Kaissa half of the checkout ── */

  /**
   * The customer's answer once a Kaissa checkout is given up. An order that
   * moved on under us (another path confirmed it) stands: its cart is
   * finished and the customer is told it went through.
   */
  async function abandonedFor(
    order: Committed,
    result: AbandonOutcome,
    message: string,
  ): Promise<{ ok: false; message: string }> {
    if (result === "failed") return { ok: false, message: abandonFailedMessage(order.reference) };
    if (result === "moved_on") {
      await convertClaimedCart(cartId, order.orderId);
      return {
        ok: false,
        message: `The shop has your order — reference ${order.reference}. Do not send it again; watch for the confirmation email, or call the shop and quote that reference.`,
      };
    }
    return { ok: false, message };
  }


  /** Steps 6 to 8. Returns `ok` only when the customer should see the confirmation. */
  async function sendToKaissa(
    order: Committed,
    record: NonNullable<Committed["kaissa"]>,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    const notice: OrderNotice = { orderId: order.orderId, externalOrderId: record.externalOrderId };

    /* ── 6. authorise channel_total without capturing it ── */
    try {
      const authorisation = await provider.authorize({
        amountCents: record.channelTotalCents,
        orderId: order.orderId,
        orderReference: order.reference,
        customerEmail: input.email,
      });
      const at = Date.now();
      /* The payment and the row's first due time land in ONE update (P-018):
         a row without its payment is never sent, and once it has one the
         retry job still leaves it to this checkout for a minute. */
      await db
        .update(kaissaOrders)
        .set({
          paymentId: authorisation.paymentId,
          nextAttemptAt: authorisation.paymentId != null ? at + 60_000 : null,
          updatedAt: at,
        })
        .where(eq(kaissaOrders.id, record.rowId));
      if (authorisation.paymentStatus !== "unpaid") {
        await db
          .update(orders)
          .set({
            paymentStatus: authorisation.paymentStatus,
            ...(authorisation.paymentStatus === "paid" ? { paidAt: at } : {}),
            updatedAt: at,
          })
          .where(and(eq(orders.id, order.orderId), eq(orders.status, "pending")));
      }
    } catch (error) {
      log.error("checkout.authorise_failed", error, { orderId: order.orderId });
      /* The retry job sends anything left `pending`. This one must never go:
         an order that could not be authorised was never a sale. Closing the
         row here is also what makes it safe to hand the cart back. */
      return abandonedFor(
        order,
        await abandonCheckout({
          orderId: order.orderId,
          cartId,
          reference: order.reference,
          reason: "authorisation",
          closeRecord: {
            rowId: record.rowId,
            code: "PAYMENT_NOT_AUTHORISED",
            userMessage: "The payment could not be authorised, so the order was never sent.",
          },
        }),
        KAISSA_CHECKOUT_FAILED,
      );
    }

    /* ── 7 and 8. order-sync sends the saved body and applies the 6.4 table,
          including the capture or the void and the shop's email. ── */
    const outcome = await submitKaissaOrder(record.rowId, { attempts: 2 });

    switch (outcome.kind) {
      case "confirmed": {
        if (order.booked) await markOrderScheduled(order.orderId, "paid");
        await convertClaimedCart(cartId, order.orderId);
        if (order.booked) await queueAppointmentRequest({ ...notice, orderNumber: outcome.orderNumber });
        return { ok: true };
      }

      case "deferred": {
        // Includes IN_FLIGHT: the retry job is sending this very order. Either
        // way it is received and being confirmed, and if it ends in a refusal
        // the job emails the customer itself.
        await convertClaimedCart(cartId, order.orderId);
        if (order.booked) await queueAppointmentRequest(notice);
        return { ok: true };
      }

      case "held": {
        if (outcome.code === "PAY_IN_STORE") {
          /* A reservation, paid at the counter. Kaissa has no way to record a
             web order as unpaid, so order-sync has emailed the shop to write
             it up at the till. The customer's order stands, and they get
             their written copy now: nobody else will send it. */
          if (order.booked) await markOrderScheduled(order.orderId, "pending");
          await convertClaimedCart(cartId, order.orderId);
          await queueConfirmation(order.orderId, order.accessToken);
          return { ok: true };
        }
        // PAYMENT_NOT_READY: nothing was posted and nothing can be. An
        // authorisation failure in all but name.
        return abandonedFor(
          order,
          await abandonCheckout({
            orderId: order.orderId,
            cartId,
            reference: order.reference,
            reason: outcome.code,
            closeRecord: { rowId: record.rowId, code: "PAYMENT_NOT_READY", userMessage: outcome.userMessage },
          }),
          KAISSA_CHECKOUT_FAILED,
        );
      }

      case "unconfirmed": {
        /* Kaissa answered success in an API version we do not know. It
           probably HOLDS the order: nothing is voided, cancelled or released,
           the shop has been asked to check, and the confirmation page tells
           the customer it is being checked. */
        await convertClaimedCart(cartId, order.orderId);
        return { ok: true };
      }

      case "refused": {
        await applyUnfulfillable(cartId, outcome.lines);
        refreshShop();
        return abandonedFor(
          order,
          await abandonCheckout({ orderId: order.orderId, cartId, reference: order.reference, reason: "refused" }),
          // Kaissa's own words, rendered as text by the form (hard rule 9).
          `${outcome.userMessage} Nothing has been charged. Your cart has been updated to what the shop can fill.`,
        );
      }

      case "paused": {
        return abandonedFor(
          order,
          await abandonCheckout({ orderId: order.orderId, cartId, reference: order.reference, reason: "channel inactive" }),
          KAISSA_CHECKOUT_PAUSED,
        );
      }

      case "failed": {
        return abandonedFor(
          order,
          await abandonCheckout({ orderId: order.orderId, cartId, reference: order.reference, reason: outcome.code }),
          KAISSA_CHECKOUT_FAILED,
        );
      }
    }
  }

  let committed: Committed;
  try {
    committed = await db.transaction(commitOrder);
  } catch (error) {
    if (error instanceof CheckoutError) return { ok: false, message: error.message, errors: error.errors };
    if (error instanceof PromotionRedemptionError) {
      // The offer cannot be honoured; the cart reprices without it on reload.
      refreshShop();
      return { ok: false, message: error.message };
    }
    log.error("checkout.commit_failed", error, { cartId });
    return {
      ok: false,
      message: "Something went wrong writing that order. Nothing was charged — try again.",
    };
  }

  if (committed.kaissa) {
    let outcome: { ok: true } | { ok: false; message: string };
    try {
      outcome = await sendToKaissa(committed, committed.kaissa);
    } catch (error) {
      /* Every step in there handles its own failure, so this is the case
         nobody planned for. The cart is claimed and an order row exists, so
         the one thing that must not happen is a second order for the same
         basket: the claim is handed back only when the shop's system
         demonstrably does not have this one. */
      log.error("checkout.kaissa_handoff_threw", error, { orderId: committed.orderId });
      if (await orderReachedKaissa(committed.orderId)) {
        await convertClaimedCart(cartId, committed.orderId);
        outcome = {
          ok: false,
          message: `The shop has your order — reference ${committed.reference} — but this page could not finish. Do not send it again. Watch for the confirmation email, or call the shop and quote that reference.`,
        };
      } else {
        outcome = await abandonedFor(
          committed,
          await abandonCheckout({
            orderId: committed.orderId,
            cartId,
            reference: committed.reference,
            reason: "unexpected checkout failure",
          }),
          KAISSA_CHECKOUT_FAILED,
        );
      }
    }
    if (!outcome.ok) return { ok: false, message: outcome.message };
  } else {
    if (committed.heldPaymentId != null) await settleHold(committed.orderId, committed.heldPaymentId);
    await queueConfirmation(committed.orderId, committed.accessToken);
  }

  // Only once the order is committed: the cookie is what ties this browser to
  // the cart row, and dropping it early would orphan a live basket.
  await clearCartToken();
  refreshShop();
  redirect(confirmationPath(committed.reference, committed.accessToken));
}

/**
 * Standalone with a provider that holds funds (the card stand-in in
 * development): there is no Kaissa to wait for, so the hold is captured as
 * soon as the order commits, and the order reads paid only once it was.
 */
async function settleHold(orderId: number, paymentId: number): Promise<void> {
  try {
    await capturePaymentById(paymentId);
    const at = Date.now();
    await db
      .update(orders)
      .set({ paymentStatus: "paid", paidAt: at, updatedAt: at })
      .where(and(eq(orders.id, orderId), eq(orders.paymentStatus, "authorised")));
  } catch (error) {
    log.error("checkout.capture_failed", error, { orderId, paymentId });
    await notifyIntegrationAlert({
      subject: `Payment hold not captured for order #${orderId}`,
      text: "The order was placed and the card hold exists, but capturing it failed. Take the money at the counter, or release the hold.",
      orderId,
      dedupeKey: `checkout:capture-failed:${orderId}`,
    });
  }
}

/* ──────────────────────────────────────────────── customer cancellation ── */

/**
 * A customer cancels their own order (P-037).
 *
 * Where the website owns the order — standalone, or a pay-in-store
 * reservation Kaissa never received — an unpaid order whose work has not
 * started (every booking still booked or confirmed and in the future, no set
 * on a rack) is cancelled here, and in the same transaction its tires, its
 * bay, its rack and its coupon uses are handed back (cancelReservation, in
 * checkout's lock order). Anything else is a request to the shop: an order
 * Kaissa holds is cancelled at the till (spec 6.5), money already taken comes
 * back only through a refund, which is the owner's call, and a car already in
 * the bay is a conversation, not a button.
 *
 * Only the signed-in owner of the order can do either; anyone else's attempt
 * changes nothing and says nothing.
 */
export async function requestOrderCancellation(formData: FormData): Promise<void> {
  const user = await getSession();
  if (!user) return;

  const orderId = Number.parseInt(String(formData.get("orderId") ?? ""), 10);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) return;
  const rawReason = formData.get("reason");
  const reason = typeof rawReason === "string" && rawReason.trim() !== "" ? rawReason.trim().slice(0, 300) : null;

  const [order] = await db
    .select({ id: orders.id, reference: orders.reference, status: orders.status })
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.userId, user.id)))
    .limit(1);
  if (!order) return;

  const [kaissaRow] = await db
    .select({
      state: kaissaOrders.state,
      paymentId: kaissaOrders.paymentId,
      orderNumber: kaissaOrders.kaissaOrderNumber,
      externalOrderId: kaissaOrders.externalOrderId,
    })
    .from(kaissaOrders)
    .where(eq(kaissaOrders.orderId, order.id))
    .limit(1);

  const refresh = () => {
    revalidatePath(`/account/orders/${order.id}`);
    revalidatePath("/account");
  };

  // Kaissa has it, or is about to (a card hold the retry job may send at any
  // moment): only the counter can cancel it there.
  if (kaissaRow && (kaissaRow.state === "sent" || (kaissaRow.state === "pending" && kaissaRow.paymentId != null))) {
    try {
      await notifyCustomerCancelRequest(
        { orderId: order.id, externalOrderId: kaissaRow.externalOrderId, orderNumber: kaissaRow.orderNumber },
        reason,
      );
    } catch (error) {
      log.error("checkout.cancel_request_not_queued", error, { orderId: order.id });
    }
    refresh();
    return;
  }

  const at = Date.now();
  let outcome: ReservationCancellation | null = null;
  try {
    outcome = await db.transaction((tx) =>
      cancelReservation(tx, {
        orderId: order.id,
        ownerId: user.id,
        mayCancel: (_order, bookings, racks) => workNotStarted(bookings, racks, at),
        kaissaCode: "CUSTOMER_CANCELLED",
        kaissaMessage: "The customer cancelled this reservation online before it reached Kaissa.",
        note: "Cancelled by the customer online",
        now: at,
      }),
    );
  } catch (error) {
    log.error("checkout.customer_cancel_failed", error, { orderId: order.id });
  }

  if (outcome?.kind === "cancelled") {
    await tellShop(order, reason, outcome.heldForTill ? "reservation_cancelled" : "cancelled");
  } else if (outcome?.kind === "refused" && outcome.reason !== "settled") {
    // Paid, already in hand, or held by Kaissa: a person decides. Tell the shop once.
    await tellShop(order, reason, "request");
  }
  refresh();
}

/** One email to the shop about a customer's cancellation, deduped per order. Never throws. */
async function tellShop(
  order: { id: number; reference: string },
  reason: string | null,
  what: "request" | "cancelled" | "reservation_cancelled",
): Promise<void> {
  const opening = {
    request: [
      `The customer asked to cancel order ${order.reference} on the website.`,
      "It is paid, the work has started, or the shop's system holds it, so the website did not cancel it: a person has to decide, and any refund is the owner's.",
    ],
    cancelled: [
      `The customer cancelled order ${order.reference} on the website. Nothing had been paid.`,
      "Its bay booking and any storage rack were released, any coupon use was reversed and the tires were put back in stock.",
    ],
    reservation_cancelled: [
      `The customer cancelled pay-in-store reservation ${order.reference} on the website. Nothing had been paid.`,
      "It was never sent to Kaissa: do NOT write it up at the till. Its bay booking and any storage rack were released.",
    ],
  }[what];
  try {
    await queueEmail({
      kind: "customer_cancel_request",
      to: shopSettings().notifyEmail,
      subject:
        what === "request"
          ? `Customer asked to cancel order ${order.reference}`
          : `Customer cancelled order ${order.reference}`,
      text: [...opening, reason ? `\nWhat they said: ${reason.replace(/\s+/g, " ")}` : "", "", `Website order: ${order.reference}`].join("\n"),
      orderId: order.id,
      relatedRef: order.reference,
      dedupeKey: `customer-cancel:${order.id}:${what}`,
    });
  } catch (error) {
    log.error("checkout.cancel_notice_not_queued", error, { orderId: order.id });
  }
}
