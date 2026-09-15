"use server";

import { randomInt } from "node:crypto";

import { and, eq, inArray, like } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";

import {
  appointments,
  brands,
  cartLines,
  carts,
  db,
  inventoryMovements,
  orderDiscounts,
  orderLines,
  orders,
  posOutbox,
  products,
  schema,
  storageContracts,
  vehicles,
} from "@/db";
import { recordRedemptions } from "@/lib/promotions/repository";
import {
  appointmentMinutes,
  appointmentTypeFor,
  clearCartToken,
  installServiceSku,
  readCart,
  readCartById,
  readCartToken,
  SERVICE_SKU,
  writeCartToken,
  type FulfilmentChoice,
} from "@/components/shop/cart";
import { formatDateTime } from "@/components/shop/format";
import type { FormState } from "@/components/shop/form-state";
import {
  getSession,
  type AppliedDiscount,
  type PriceResult,
} from "@/components/shop/integrations";
import {
  firstFreeBay,
  nextStorageBay,
  storageSeasonOptions,
  type StorageSeasonOption,
} from "@/components/shop/scheduling";
import { availabilityFresh, type LiveAvailability } from "@/lib/kaissa/availability";
import { maxOrderQty } from "@/lib/kaissa/badge";
import { KaissaError, logKaissaFailure } from "@/lib/kaissa/client";
import { isKaissaEnabled, shopSettings } from "@/lib/kaissa/config";
import {
  notifyAppointmentRequest,
  notifyCustomerCancelRequest,
  notifyKaissaAuthFailure,
  type OrderNotice,
} from "@/lib/kaissa/notify";
import { buildOrderBody, externalOrderIdFor } from "@/lib/kaissa/order-body";
import { submitKaissaOrder } from "@/lib/kaissa/order-sync";
import type { UnfulfillableLine } from "@/lib/kaissa/types";
import { formatCents } from "@/lib/money";
import { paymentProvider } from "@/lib/payments";

/** Per-tire services whose quantity always tracks the number of tires bought. */
const PER_TIRE_ADDONS: string[] = [
  SERVICE_SKU.install,
  SERVICE_SKU.valveStem,
  SERVICE_SKU.tpmsKit,
  SERVICE_SKU.disposal,
];

const MAX_LINE_QTY = 12;
const FULFILMENTS: FulfilmentChoice[] = ["install", "pickup", "storage"];

function refreshShop(): void {
  // The header cart badge lives in the (shop) layout, so the whole tree has to
  // be marked stale, not only the page the action was called from.
  revalidatePath("/", "layout");
}

/* ────────────────────────────────────────────────────────── the Kaissa gate ──
   Nothing goes into a cart without a FRESH `orderable: true` from the shop's
   system (spec sections 6.3 and 8, hard rule 3). The display cache is never
   consulted here, and an unreachable Kaissa refuses rather than guesses.
   ──────────────────────────────────────────────────────────────────────────*/

const KAISSA_UNREACHABLE =
  "We could not reach the shop's system, so we cannot promise anything is on the shelf. Nothing was added to your cart. Try again in a minute, or call the shop and we will check by hand.";

/** Live rows for these SKUs, or null in demo mode. */
type GateResult =
  | { ok: true; rows: Map<string, LiveAvailability> | null }
  | { ok: false; message: string };

async function kaissaGate(skus: (string | null | undefined)[]): Promise<GateResult> {
  if (!isKaissaEnabled()) return { ok: true, rows: null };
  const wanted = skus.filter((sku): sku is string => typeof sku === "string" && sku.length > 0);
  if (wanted.length === 0) return { ok: true, rows: new Map() };
  try {
    return { ok: true, rows: await availabilityFresh(wanted) };
  } catch (error) {
    logKaissaFailure(error, "availability at add to cart");
    return { ok: false, message: KAISSA_UNREACHABLE };
  }
}

/** The subset Kaissa will sell right now. Null means demo mode: sell anything active. */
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

/* ────────────────────────────────────────────────────────── cart plumbing ── */

function newToken(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let token = "";
  for (let i = 0; i < 32; i++) token += alphabet[randomInt(alphabet.length)];
  return token;
}

/** The cart row for this browser, creating it and the cookie on first write. */
async function ensureCart(): Promise<number> {
  const existing = await readCartToken();
  if (existing) {
    const [cart] = await db
      .select({ id: carts.id })
      .from(carts)
      .where(and(eq(carts.token, existing), eq(carts.status, "active")))
      .limit(1);
    if (cart) return cart.id;
  }

  const session = await getSession();
  const token = newToken();
  const [created] = await db
    .insert(carts)
    .values({
      token,
      userId: session?.id ?? null,
      status: "active",
      fulfilment: "install",
    })
    .returning({ id: carts.id });

  await writeCartToken(token);
  return created.id;
}

/** The active cart id without creating one. */
async function currentCartId(): Promise<number | null> {
  const token = await readCartToken();
  if (!token) return null;
  const [cart] = await db
    .select({ id: carts.id })
    .from(carts)
    .where(and(eq(carts.token, token), eq(carts.status, "active")))
    .limit(1);
  return cart?.id ?? null;
}

type ProductRow = typeof products.$inferSelect;

async function productBySku(sku: string): Promise<ProductRow | null> {
  const [row] = await db.select().from(products).where(eq(products.sku, sku)).limit(1);
  return row ?? null;
}

async function brandSlugFor(brandId: number | null): Promise<string | null> {
  if (brandId == null) return null;
  const [row] = await db
    .select({ slug: brands.slug })
    .from(brands)
    .where(eq(brands.id, brandId))
    .limit(1);
  return row?.slug ?? null;
}

/**
 * Add `qty` of a SKU, folding into the existing line if there is one.
 *
 * `cap` is the most the shop will sell of this SKU today (Kaissa mode). It is
 * applied to the folded total, so adding two and two to a shelf of three
 * leaves three, not four.
 */
async function upsertLine(
  cartId: number,
  product: ProductRow,
  qty: number,
  cap: number | null = null,
  priceCents: number = product.priceCents,
): Promise<void> {
  if (qty <= 0) return;
  const ceiling = cap == null ? MAX_LINE_QTY : Math.min(MAX_LINE_QTY, cap);
  if (ceiling <= 0) return;

  const [existing] = await db
    .select({ id: cartLines.id, qty: cartLines.qty })
    .from(cartLines)
    .where(and(eq(cartLines.cartId, cartId), eq(cartLines.sku, product.sku)))
    .limit(1);

  if (existing) {
    await db
      .update(cartLines)
      .set({
        qty: Math.min(existing.qty + qty, ceiling),
        unitPriceCents: priceCents,
        updatedAt: Date.now(),
      })
      .where(eq(cartLines.id, existing.id));
    return;
  }

  await db.insert(cartLines).values({
    cartId,
    productId: product.id,
    sku: product.sku,
    kind: product.kind,
    category: product.category,
    brandSlug: await brandSlugFor(product.brandId),
    qty: Math.min(qty, ceiling),
    unitPriceCents: priceCents,
  });
}

/** Set an absolute quantity. Zero removes the line. */
async function setLineQty(cartId: number, sku: string, qty: number): Promise<void> {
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
      .set({ qty: Math.min(qty, MAX_LINE_QTY), updatedAt: Date.now() })
      .where(eq(cartLines.id, existing.id));
    return;
  }
  const product = await productBySku(sku);
  if (product) await upsertLine(cartId, product, qty);
}

/**
 * Keep the per-tire services honest: four tires means four mount-and-balance
 * and four valve stems. Only runs while there are tires in the basket, so a
 * flat repair bought on its own is left exactly as the customer set it.
 */
async function syncPerTireAddons(cartId: number): Promise<void> {
  const lines = await db
    .select({ id: cartLines.id, sku: cartLines.sku, kind: cartLines.kind, qty: cartLines.qty })
    .from(cartLines)
    .where(eq(cartLines.cartId, cartId));

  const tireQty = lines
    .filter((line) => line.kind === "tire")
    .reduce((total, line) => total + line.qty, 0);
  if (tireQty === 0) return;

  for (const line of lines) {
    if (!PER_TIRE_ADDONS.includes(line.sku) || line.qty === tireQty) continue;
    await db
      .update(cartLines)
      .set({ qty: Math.min(tireQty, MAX_LINE_QTY), updatedAt: Date.now() })
      .where(eq(cartLines.id, line.id));
  }
}

/**
 * Fulfilment is a decision about the whole basket, so it also owns the service
 * lines that decision implies: fitting when we are fitting, a storage season
 * when we are also racking the set that comes off.
 */
async function applyFulfilment(
  cartId: number,
  fulfilment: FulfilmentChoice,
  sellable: Sellable = null,
): Promise<void> {
  await db.update(carts).set({ fulfilment, updatedAt: Date.now() }).where(eq(carts.id, cartId));

  const lines = await db
    .select({ sku: cartLines.sku, kind: cartLines.kind, qty: cartLines.qty })
    .from(cartLines)
    .where(eq(cartLines.cartId, cartId));

  const tireQty = lines
    .filter((line) => line.kind === "tire")
    .reduce((total, line) => total + line.qty, 0);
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
    await setLineQty(cartId, installSku, tireQty);
  }

  if (fulfilment === "storage") {
    const hasStorage = lines.some(
      (line) => line.sku === SERVICE_SKU.storage || line.sku === SERVICE_SKU.storageBundle,
    );
    if (!hasStorage && allows(sellable, SERVICE_SKU.storage)) {
      await setLineQty(cartId, SERVICE_SKU.storage, 1);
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

/* ─────────────────────────────────────────────────────────── cart actions ── */

/** Product page: a set of tires plus whichever add-ons were ticked. */
export async function addTireToCart(_prev: FormState, formData: FormData): Promise<FormState> {
  const sku = String(formData.get("sku") ?? "");
  const qty = readQty(formData.get("qty"), 4);
  const fulfilment = readFulfilment(formData.get("fulfilment"));

  const product = await productBySku(sku);
  if (!product || product.kind !== "tire" || !product.active) {
    return { ok: false, message: "That tire is no longer in the catalogue." };
  }
  if (qty < 1) return { ok: false, message: "Choose at least one tire." };

  const addons = formData
    .getAll("addon")
    .filter((value): value is string => typeof value === "string");

  /* One availability call for everything this submit could touch: the tire,
     the ticked add-ons and the service lines the fulfilment choice implies. */
  const installSku = installServiceSku();
  const gate = await kaissaGate([
    sku,
    ...addons,
    fulfilment === "pickup" ? null : installSku,
    fulfilment === "storage" ? SERVICE_SKU.storage : null,
  ]);
  if (!gate.ok) return { ok: false, message: gate.message };

  const live = gate.rows?.get(sku) ?? null;
  let cap: number | null = null;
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
    if (cap !== null && cap <= 0) {
      return {
        ok: false,
        message:
          "That size is off the shelf right now. Call the shop and we will price a backorder.",
      };
    }
    if (cap !== null && qty > cap) {
      return {
        ok: false,
        message: `We have ${cap} of that size in stock. Take what we have, or call the shop about the rest.`,
      };
    }
  } else {
    if (product.stock <= 0) {
      return {
        ok: false,
        message:
          "That size is off the shelf right now. Call the shop and we will price a backorder.",
      };
    }
    if (qty > product.stock) {
      return {
        ok: false,
        message: `We have ${product.stock} of that size in stock. Take what we have, or call the shop about the rest.`,
      };
    }
  }

  const sellable = sellableFrom(gate.rows);
  const cartId = await ensureCart();
  await upsertLine(cartId, product, qty, cap, priceCents);

  for (const addonSku of addons) {
    if (!allows(sellable, addonSku)) continue;
    const addon = await productBySku(addonSku);
    if (!addon || addon.kind !== "service") continue;
    await setLineQty(cartId, addon.sku, addon.unit === "per tire" ? qty : 1);
  }

  await applyFulfilment(cartId, fulfilment, sellable);
  await syncPerTireAddons(cartId);
  refreshShop();

  return {
    ok: true,
    message: `${qty} × ${product.name} ${product.sizeCode ?? ""} is in your cart.`.replace(/\s+/g, " ").trim(),
  };
}

/** Services and storage pages: one service, one quantity. */
export async function addServiceToCart(_prev: FormState, formData: FormData): Promise<FormState> {
  const sku = String(formData.get("sku") ?? "");
  const qty = readQty(formData.get("qty"), 1);

  const product = await productBySku(sku);
  if (!product || product.kind !== "service" || !product.active) {
    return { ok: false, message: "We do not book that one online. Call the shop." };
  }

  const gate = await kaissaGate([sku]);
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
  refreshShop();

  return { ok: true, message: `${product.name} added to your cart.` };
}

/** Cart row stepper and remove button. */
export async function updateCartLine(formData: FormData): Promise<void> {
  const sku = String(formData.get("sku") ?? "");
  const qty = readQty(formData.get("qty"), 1);
  const cartId = await currentCartId();
  if (cartId == null || sku.length === 0) return;

  // Only an increase needs the shop's permission; taking one out never does,
  // so a customer can always fix a blocked cart even with Kaissa unreachable.
  const [current] = await db
    .select({ qty: cartLines.qty })
    .from(cartLines)
    .where(and(eq(cartLines.cartId, cartId), eq(cartLines.sku, sku)))
    .limit(1);

  let wanted = qty;
  if (isKaissaEnabled() && qty > (current?.qty ?? 0)) {
    const gate = await kaissaGate([sku]);
    const live = gate.ok ? (gate.rows?.get(sku) ?? null) : null;
    if (live == null || !live.orderable) {
      // Nothing to say from a bare form post; the reloaded row says it instead.
      wanted = current?.qty ?? 0;
    } else {
      const cap = maxOrderQty(live);
      if (cap !== null) wanted = Math.min(wanted, cap);
    }
  }

  await setLineQty(cartId, sku, wanted);
  // Removing the last tire should not leave four valve stems behind.
  const remaining = await db
    .select({ kind: cartLines.kind })
    .from(cartLines)
    .where(eq(cartLines.cartId, cartId));
  if (!remaining.some((line) => line.kind === "tire")) {
    for (const addon of PER_TIRE_ADDONS) await setLineQty(cartId, addon, 0);
  } else {
    await syncPerTireAddons(cartId);
  }
  refreshShop();
}

export async function setFulfilmentAction(formData: FormData): Promise<void> {
  const fulfilment = readFulfilment(formData.get("fulfilment"));
  const cartId = await currentCartId();
  if (cartId == null) return;

  // The choice may pull a service line in, so the same gate applies.
  const gate = await kaissaGate([installServiceSku(), SERVICE_SKU.storage]);
  await applyFulfilment(cartId, fulfilment, gate.ok ? sellableFrom(gate.rows) : new Set<string>());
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

async function writeCoupons(cartId: number, codes: string[]): Promise<void> {
  await db
    .update(carts)
    .set({ couponCodes: codes.length > 0 ? JSON.stringify(codes) : null, updatedAt: Date.now() })
    .where(eq(carts.id, cartId));
}

export async function applyCoupon(_prev: FormState, formData: FormData): Promise<FormState> {
  const code = String(formData.get("code") ?? "").trim().toUpperCase();
  if (code.length === 0) return { ok: false, message: "Type a code first." };
  if (code.length > 32) return { ok: false, message: "That is not one of our codes." };

  const cartId = await ensureCart();
  const [row] = await db
    .select({ couponCodes: carts.couponCodes })
    .from(carts)
    .where(eq(carts.id, cartId))
    .limit(1);
  const existing = parseCodes(row?.couponCodes ?? null);

  if (existing.includes(code)) return { ok: false, message: `${code} is already on this order.` };

  await writeCoupons(cartId, [...existing, code]);
  refreshShop();

  // The engine is the authority on whether a code is any good. Re-price and
  // report back exactly what it said, rejection reason and all.
  const priced = await readCartById(cartId);
  const rejection = priced.price?.rejectedCodes.find((entry) => entry.code === code);
  if (rejection) return { ok: false, message: rejection.reason };

  const applied = priced.price?.discounts.find((discount) => discount.code === code);
  return applied
    ? { ok: true, message: `${code} applied — ${applied.label}.` }
    : { ok: true, message: `${code} accepted.` };
}

export async function removeCoupon(formData: FormData): Promise<void> {
  const code = String(formData.get("code") ?? "").trim().toUpperCase();
  const cartId = await currentCartId();
  if (cartId == null || code.length === 0) return;

  const [row] = await db
    .select({ couponCodes: carts.couponCodes })
    .from(carts)
    .where(eq(carts.id, cartId))
    .limit(1);

  await writeCoupons(
    cartId,
    parseCodes(row?.couponCodes ?? null).filter((entry) => entry !== code),
  );
  refreshShop();
}

/* ────────────────────────────────────────────────────────────── quick book ── */

/**
 * One service straight into the cart and on to the basket — the single primary
 * button on the storage and services pages.
 */
export async function bookAndGoToCart(formData: FormData): Promise<void> {
  const sku = String(formData.get("sku") ?? SERVICE_SKU.storageBundle);
  const qty = readQty(formData.get("qty"), 1);
  const product = await productBySku(sku);
  if (!product || product.kind !== "service") redirect("/services");

  // Kaissa has to agree before anything reaches a cart. With no answer, the
  // customer lands back on the page that describes the job rather than in a
  // basket we cannot sell from.
  const gate = await kaissaGate([sku]);
  if (!gate.ok) redirect("/services");
  if (gate.rows && gate.rows.get(sku)?.orderable !== true) redirect("/services");

  const cartId = await ensureCart();
  await upsertLine(cartId, product, Math.max(1, qty));
  refreshShop();
  redirect("/cart");
}

/* ──────────────────────────────────────────────────────────────── checkout ── */

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const CheckoutSchema = z.object({
  name: z.string().trim().min(2, "Tell us who to ask for").max(80),
  email: z.string().trim().max(160).regex(EMAIL, "That does not look like an email address"),
  phone: z.string().trim().min(7, "We need a number to text when the car is ready").max(30),
  vehicleYear: z.string().trim().max(4).optional(),
  vehicleMake: z.string().trim().max(40).optional(),
  vehicleModel: z.string().trim().max(40).optional(),
  vehicleTrim: z.string().trim().max(40).optional(),
  slot: z.string().trim().max(20).optional(),
  storageSeason: z.string().trim().max(20).optional(),
  notes: z.string().trim().max(500).optional(),
});

const REF_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford: no I, L, O or U

function orderReference(): string {
  let tail = "";
  for (let i = 0; i < 6; i++) tail += REF_ALPHABET[randomInt(REF_ALPHABET.length)];
  return `FH-${tail}`;
}

/** `APT-2026-0417` / `STG-2026-0031`, continuing the series already in the file. */
async function nextSequenceReference(kind: "APT" | "STG", year: number): Promise<string> {
  const prefix = `${kind}-${year}-`;
  const rows =
    kind === "APT"
      ? await db
          .select({ reference: appointments.reference })
          .from(appointments)
          .where(like(appointments.reference, `${prefix}%`))
      : await db
          .select({ reference: storageContracts.reference })
          .from(storageContracts)
          .where(like(storageContracts.reference, `${prefix}%`));

  let highest = 0;
  for (const row of rows) {
    const value = Number.parseInt(row.reference.slice(prefix.length), 10);
    if (Number.isFinite(value) && value > highest) highest = value;
  }
  return `${prefix}${String(highest + 1).padStart(4, "0")}`;
}

class CheckoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckoutError";
  }
}

/** The handle on a written order, shared by the demo and the Kaissa paths. */
type Committed = {
  reference: string;
  orderId: number;
  vehicleId: number | null;
  discounts: AppliedDiscount[];
};

/** The transaction handle drizzle hands a `db.transaction` callback. */
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/* ──────────────────────────────────────────── Kaissa checkout, section 6.4 ──
   The order of operations is not negotiable:

     1. fresh availability for every SKU
     2. price the cart (recycling fee in store)
     3. write the local order — no stock movement, Kaissa owns the shelf
     4. build the request body and the external_order_id, once (hard rule 6)
     5. save the pending record with that exact body, BEFORE any payment
     6. authorise the payment for channel_total, without capturing
     7. POST /orders
     8. capture, void, or hand it to the retry job

   Steps 5 to 8 belong to src/lib/kaissa/order-sync.ts, which owns the state
   machine and the capture/void rules (hard rule 11: never capture an order
   Kaissa refused).
   ──────────────────────────────────────────────────────────────────────────*/

const KAISSA_CHECKOUT_UNREACHABLE =
  "We could not reach the shop's system, so we could not confirm your tires are on the shelf. Nothing has been charged and your cart is exactly as you left it. Try again in a minute, or call the shop.";

const KAISSA_CHECKOUT_FAILED =
  "Something went wrong sending your order to the shop. Nothing has been charged and your cart is untouched. Please try again, or call the shop and we will take it over the phone.";

const KAISSA_CHECKOUT_PAUSED =
  "Online ordering is switched off at the shop just now. Nothing has been charged and your cart is exactly as you left it — call the shop and we will take the order over the phone.";

const CHECKOUT_ALREADY_RUNNING =
  "This cart is already being placed — one order is on its way to the shop. Give it a moment and watch for the confirmation. Nothing extra has been charged, and if no confirmation arrives, call the shop before ordering again.";

/**
 * Hard rule 6: one external_order_id per checkout. In Kaissa mode the cart
 * cannot be converted until Kaissa has answered, so `commitOrder` claims it
 * first — `active` to `checking_out`, conditional on it still being `active`.
 * Two submits in flight would otherwise each build a whole order with its own
 * external_order_id, and Kaissa would take both: idempotency cannot catch a
 * duplicate that carries a different id.
 *
 * This hands the claim back, for every outcome that leaves the cart usable.
 * The status is in the WHERE clause, so a cart that was already converted by
 * the winning submit is left converted.
 */
/**
 * True once the shop's system holds this order. Anything unreadable counts as
 * yes: guessing "no" would invite a second order for the same basket, and
 * guessing "yes" only costs a phone call.
 */
function orderReachedKaissa(orderId: number): boolean {
  try {
    const row = db
      .select({ state: schema.kaissaOrders.state })
      .from(schema.kaissaOrders)
      .where(eq(schema.kaissaOrders.orderId, orderId))
      .get();
    if (row == null) return false;
    // `pending` is the retry job's: it will resend the saved body under the
    // same external_order_id, so that order is still on its way.
    return row.state === "sent" || row.state === "pending";
  } catch (error) {
    console.error("could not read the Kaissa state of order", orderId, error);
    return true;
  }
}

function releaseCartClaim(cartId: number): void {
  try {
    db.update(carts)
      .set({ status: "active", updatedAt: Date.now() })
      .where(and(eq(carts.id, cartId), eq(carts.status, "checking_out")))
      .run();
  } catch (error) {
    console.error("could not release the checkout claim on cart", cartId, error);
  }
}

/** Nothing was captured, so the local row must not sit there looking paid. */
function cancelLocalOrder(orderId: number, reason: string): void {
  const at = Date.now();
  try {
    db.update(orders)
      .set({ status: "cancelled", cancelledAt: at, updatedAt: at })
      .where(eq(orders.id, orderId))
      .run();
  } catch (error) {
    console.error("could not cancel local order", orderId, reason, error);
  }
}

/**
 * order-sync moves a confirmed order to `paid` once the authorisation is
 * captured, and it alone decides that. All the storefront adds is the bay: a
 * paid order with a slot is `scheduled`, exactly as in demo mode. The status
 * is in the WHERE clause, so an order whose capture failed stays `pending`.
 */
function markOrderScheduled(orderId: number): void {
  db.update(orders)
    .set({ status: "scheduled", updatedAt: Date.now() })
    .where(and(eq(orders.id, orderId), eq(orders.status, "paid")))
    .run();
}

/** 422: put the cart back to what Kaissa says it can actually fill. */
async function applyUnfulfillable(cartId: number, lines: UnfulfillableLine[]): Promise<void> {
  for (const line of Array.isArray(lines) ? lines : []) {
    if (typeof line?.sku !== "string" || line.sku.length === 0) continue;
    const available =
      typeof line.available === "number" && Number.isFinite(line.available)
        ? Math.max(0, Math.floor(line.available))
        : 0;
    await setLineQty(cartId, line.sku, line.reason === "insufficient_stock" ? available : 0);
  }
}

/**
 * Kaissa has no field for an appointment and does not store a phone number
 * (spec section 8), so the shop gets both by email. The body is built by
 * src/lib/kaissa/notify.ts, which reads the order, the phone and the booking
 * row back — so this runs AFTER the appointment has been written.
 */
async function queueAppointmentRequest(notice: OrderNotice, reference: string): Promise<void> {
  try {
    await notifyAppointmentRequest(notice);
  } catch (error) {
    // The order stands. A missing email is a follow-up problem, not a reason
    // to tell a customer their booking failed.
    console.error("could not queue the appointment request for", reference, error);
  }
}

export async function placeOrder(_prev: FormState, formData: FormData): Promise<FormState> {
  const parsed = CheckoutSchema.safeParse(Object.fromEntries(formData.entries()));
  if (!parsed.success) {
    const errors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0] ?? "form");
      if (!errors[key]) errors[key] = issue.message;
    }
    return { ok: false, message: "Check the highlighted fields.", errors };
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
  };

  const cart = await readCart();
  if (cart.id == null || cart.lines.length === 0 || cart.price == null) {
    return { ok: false, message: "Your cart is empty." };
  }
  /* Bound to non-null consts before the helpers below close over them: a
     hoisted declaration cannot see a narrowing that happened above it. */
  const cartId: number = cart.id;
  const price: PriceResult = cart.price;
  if (cart.degraded) {
    return {
      ok: false,
      message: "We could not confirm today's offers. Reload the page and try again.",
    };
  }

  const kaissa = isKaissaEnabled();

  /* ── 6.4 step 1: fresh availability for every SKU, before anything else.
        The cart page's read may be up to 30 seconds old; nothing is sold on
        it (section 8). A SKU Kaissa will not fill stops the checkout here,
        with the cart corrected and nothing written. ── */
  if (kaissa) {
    let live: Map<string, LiveAvailability>;
    try {
      live = await availabilityFresh(cart.lines.map((line) => line.sku));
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
    for (const line of cart.lines) {
      const row = live.get(line.sku);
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

    /* ── and at today's price (sections 6.2 and 8).
          A cart line freezes the price it was added at, so a tab left open
          through a price change would send the shop an order at the old
          number and charge the customer for it. Kaissa's live web price
          decides; a null price there is not a missing value, it means the
          catalogue price stands — the same rule add to cart applies. ── */
    const catalogue = new Map(
      (
        await db
          .select({ sku: products.sku, priceCents: products.priceCents })
          .from(products)
          .where(
            inArray(
              products.sku,
              cart.lines.map((line) => line.sku),
            ),
          )
      ).map((row) => [row.sku, row.priceCents] as const),
    );

    const repriced: string[] = [];
    for (const line of cart.lines) {
      const row = live.get(line.sku);
      if (row == null) continue;
      const today = row.webPriceCents ?? catalogue.get(line.sku) ?? line.unitPriceCents;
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
      /* Rewriting the lines re-prices the cart: every total on this site is
         priceCart over these rows, so the basket the customer comes back to
         is costed at today's numbers, discounts and all. The order stops
         here — nobody is charged a price they were not shown. */
      refreshShop();
      return {
        ok: false,
        message: `The shop's price changed while you were checking out: ${repriced.join(", ")}. Your cart has been updated to today's price. Nothing has been charged — check the total and place the order again.`,
      };
    }
  }

  const session = await getSession();
  const apptType = appointmentTypeFor(cart.lines);
  const wantsStorage = cart.lines.some(
    (line) => line.kind === "service" && line.category === "storage",
  );

  let slotStartsAt: number | null = null;
  if (apptType != null) {
    const slot = Number.parseInt(input.slot, 10);
    if (!Number.isFinite(slot) || slot <= 0) {
      return {
        ok: false,
        message: "Pick a time for the car to be in the bay.",
        errors: { slot: "Choose an appointment slot" },
      };
    }
    slotStartsAt = slot;
  }

  let storageSeason: StorageSeasonOption | undefined;
  if (wantsStorage) {
    storageSeason = storageSeasonOptions().find((option) => option.key === input.storageSeason);
    if (!storageSeason) {
      return {
        ok: false,
        message: "Choose which season we are racking your set for.",
        errors: { storageSeason: "Choose a storage season" },
      };
    }
  }

  const bay = slotStartsAt != null ? await firstFreeBay(slotStartsAt) : null;
  if (slotStartsAt != null && bay == null) {
    return {
      ok: false,
      message: "That slot filled up while you were typing. Pick another one.",
      errors: { slot: "No bay free at that time" },
    };
  }

  const now = Date.now();
  const year = new Date(now).getUTCFullYear();

  // A storage contract belongs to a customer account, so it is only written
  // for a signed-in shopper. A guest still gets the drop-off appointment and
  // the season on the order; the bay is assigned at the counter.
  const writeStorageContract = wantsStorage && session?.id != null;

  const appointmentRef = slotStartsAt != null ? await nextSequenceReference("APT", year) : null;
  const storageRef = writeStorageContract ? await nextSequenceReference("STG", year) : null;
  const storageBay = writeStorageContract ? await nextStorageBay() : null;

  const productRows = await db.select().from(products);
  const productById = new Map(productRows.map((row) => [row.id, row]));
  const productBySkuMap = new Map(productRows.map((row) => [row.sku, row]));

  const vehicleLabel = [input.vehicleYear, input.vehicleMake, input.vehicleModel, input.vehicleTrim]
    .filter((part) => part.length > 0)
    .join(" ");

  const noteParts = [
    vehicleLabel ? `Vehicle: ${vehicleLabel}` : null,
    wantsStorage && storageSeason ? `Storage: ${storageSeason.label}` : null,
    input.notes || null,
  ].filter((part): part is string => part != null && part.length > 0);

  /* ── the write.

     In demo mode this is the whole order in one transaction, exactly as it has
     always been. In Kaissa mode it writes only the order, its lines and its
     discounts: Kaissa owns the shelf, so there is no stock movement and no
     inventory ledger entry, the old POS outbox is not used, and the bay, the
     storage contract and the cart itself wait until Kaissa has answered. ── */
  function commitOrder(): Committed {
    return db.transaction((tx) => {
      /* ── claim the cart, before any Kaissa or payment work.

            Demo mode converts the cart at the end of this same transaction,
            so it is already safe. Kaissa mode cannot: the cart has to survive
            a refusal. The conditional update below is the lock — exactly one
            submit moves the row off `active`, and the other stops here with
            nothing written, nothing authorised and no second order. ── */
      if (kaissa) {
        const claimed = tx
          .update(carts)
          .set({ status: "checking_out", updatedAt: now })
          .where(and(eq(carts.id, cartId), eq(carts.status, "active")))
          .run();
        if (claimed.changes !== 1) throw new CheckoutError(CHECKOUT_ALREADY_RUNNING);
      }

      /* ── a reference nobody else holds ── */
      let candidate = orderReference();
      for (let attempt = 0; attempt < 12; attempt++) {
        const clash = tx
          .select({ id: orders.id })
          .from(orders)
          .where(eq(orders.reference, candidate))
          .get();
        if (!clash) break;
        candidate = orderReference();
      }

      /* ── stock, checked before anything is written. Kaissa mode skips it:
            the shop's system is the only authority on the shelf, and it was
            asked a moment ago. ── */
      if (!kaissa) {
        for (const line of cart.lines) {
          if (line.kind !== "tire") continue;
          const product = productById.get(line.productId);
          if (!product) throw new CheckoutError(`${line.sku} is no longer in the catalogue.`);
          if (product.stock < line.qty) {
            throw new CheckoutError(
              `We only have ${product.stock} of ${product.sku} left. Adjust the quantity in your cart.`,
            );
          }
        }
      }

      /* ── save the vehicle, but only against a real account ── */
      let vehicleId: number | null = null;
      const vehicleYear = Number.parseInt(input.vehicleYear, 10);
      if (
        session?.id != null &&
        Number.isFinite(vehicleYear) &&
        input.vehicleMake.length > 0 &&
        input.vehicleModel.length > 0
      ) {
        const existing = tx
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
          .get();
        if (existing) {
          vehicleId = existing.id;
        } else {
          const created = tx
            .insert(vehicles)
            .values({
              userId: session.id,
              year: vehicleYear,
              make: input.vehicleMake,
              model: input.vehicleModel,
              trim: input.vehicleTrim || null,
              sizeCode: cart.lines.find((line) => line.sizeCode)?.sizeCode ?? null,
            })
            .returning({ id: vehicles.id })
            .get();
          vehicleId = created?.id ?? null;
        }
      }

      /* ── the order. Every figure comes straight from priceCart. ── */
      const orderRow = tx
        .insert(orders)
        .values({
          reference: candidate,
          userId: session?.id ?? null,
          email: input.email,
          name: input.name,
          phone: input.phone,
          // Kaissa mode holds the order at pending until the shop's system has
          // it and the authorisation has been captured.
          status: kaissa ? "pending" : slotStartsAt != null ? "scheduled" : "paid",
          fulfilment: cart.fulfilment,
          vehicleId,
          subtotalCents: price.subtotalCents,
          discountTotalCents: price.discountTotalCents,
          ecoFeeCents: price.ecoFeeCents,
          installationCents: price.installationCents,
          taxCents: price.taxCents,
          totalCents: price.totalCents,
          currency: "CAD",
          paymentMethod: kaissa ? paymentProvider().id : "demo",
          notes: noteParts.length > 0 ? noteParts.join("\n") : null,
          placedAt: now,
          paidAt: kaissa ? null : now,
        })
        .returning({ id: orders.id })
        .get();

      if (!orderRow) throw new CheckoutError("The order could not be written. Try again.");
      const orderId = orderRow.id;

      /* ── lines ── */
      for (const priced of price.lines) {
        const product = productBySkuMap.get(priced.sku);
        const cartLine = cart.lines.find((line) => line.sku === priced.sku);
        const lineDiscount = priced.discounts.reduce(
          (total, discount) => total + discount.amountCents,
          0,
        );
        tx.insert(orderLines)
          .values({
            orderId,
            productId: product?.id ?? null,
            sku: priced.sku,
            name: product?.name ?? priced.sku,
            kind: priced.kind,
            category: priced.category,
            brandSlug: cartLine?.brandSlug ?? null,
            sizeCode: product?.sizeCode ?? null,
            loadIndex: product?.loadIndex ?? null,
            speedRating: product?.speedRating ?? null,
            qty: priced.qty,
            unitPriceCents: priced.unitPriceCents,
            lineSubtotalCents: priced.lineSubtotalCents,
            lineDiscountCents: lineDiscount,
            lineTotalCents: priced.lineTotalCents,
            unitCostCents: product?.costCents ?? null,
          })
          .run();
      }

      /* ── discounts. The engine may report line discounts only on the lines,
            so reconcile against discountTotalCents rather than assuming. ── */
      const applied = [...price.discounts];
      const appliedTotal = applied.reduce((total, discount) => total + discount.amountCents, 0);
      if (appliedTotal !== price.discountTotalCents) {
        for (const priced of price.lines) applied.push(...priced.discounts);
      }
      for (const discount of applied) {
        tx.insert(orderDiscounts)
          .values({
            orderId,
            promotionId: discount.promotionId,
            code: discount.code,
            label: discount.label,
            amountCents: discount.amountCents,
            scope: discount.scope,
            sku: discount.sku,
          })
          .run();
      }

      if (!kaissa) {
        /* ── inventory: the ledger is the record, `stock` is its running total ── */
        for (const line of cart.lines) {
          if (line.kind !== "tire") continue;
          const product = productById.get(line.productId);
          if (!product) continue;
          const balanceAfter = product.stock - line.qty;
          tx.insert(inventoryMovements)
            .values({
              productId: product.id,
              sku: product.sku,
              delta: -line.qty,
              reason: "sale",
              balanceAfter,
              orderId,
              reference: candidate,
              unitCostCents: product.costCents,
              occurredAt: now,
            })
            .run();
          tx.update(products)
            .set({ stock: balanceAfter, updatedAt: now })
            .where(eq(products.id, product.id))
            .run();
        }

        writeBookings(tx, orderId, vehicleId);

        /* ── hand the order to the POS outbox for the adapter that comes later ── */
        tx.insert(posOutbox)
          .values({
            entity: "order",
            entityId: orderId,
            operation: "create",
            payload: JSON.stringify({
              reference: candidate,
              totalCents: price.totalCents,
              lines: price.lines.map((line) => ({ sku: line.sku, qty: line.qty })),
            }),
            status: "pending",
            availableAt: now,
            dedupeKey: `order:${orderId}:1`,
          })
          .run();

        /* ── close the cart ── */
        tx.update(carts)
          .set({ status: "converted", convertedOrderId: orderId, updatedAt: now })
          .where(eq(carts.id, cartId))
          .run();
      }

      return { reference: candidate, orderId, vehicleId, discounts: applied };
    });
  }

  /** The bay and the rack. Written once, by whichever path is in charge. */
  function writeBookings(tx: Tx, orderId: number, vehicleId: number | null): void {
    if (slotStartsAt != null && bay != null && apptType != null && appointmentRef != null) {
      const minutes = appointmentMinutes(apptType);
      const serviceLine = cart.lines.find(
        (line) => line.kind === "service" && line.category !== "storage",
      );
      tx.insert(appointments)
        .values({
          reference: appointmentRef,
          userId: session?.id ?? null,
          vehicleId,
          orderId,
          serviceProductId: serviceLine?.productId ?? null,
          type: apptType,
          bay,
          startsAt: slotStartsAt,
          endsAt: slotStartsAt + minutes * 60_000,
          durationMinutes: minutes,
          status: "booked",
          customerNote: noteParts.length > 0 ? noteParts.join(" — ") : null,
        })
        .run();
    }

    if (writeStorageContract && storageSeason && storageBay && storageRef && session?.id != null) {
      const storageLine = cart.lines.find((line) => line.category === "storage");
      tx.insert(storageContracts)
        .values({
          reference: storageRef,
          userId: session.id,
          vehicleId,
          orderId,
          bay: storageBay,
          season: storageSeason.season,
          tireCount: 4,
          tireDescription:
            storageSeason.season === "summer"
              ? "Summer set, off the car at changeover"
              : "Winter set, off the car at changeover",
          sizeCode: cart.lines.find((line) => line.kind === "tire")?.sizeCode ?? null,
          startsAt: storageSeason.startsAt,
          endsAt: storageSeason.endsAt,
          status: "awaiting_dropoff",
          priceCents: storageLine?.unitPriceCents ?? 0,
          autoRenew: false,
        })
        .run();
    }
  }

  /* ────────────────────────────────────── the Kaissa half of the checkout ── */

  /** Steps 4 to 8. Returns `ok` only when the customer should see the confirmation. */
  async function sendToKaissa(
    order: Committed,
  ): Promise<{ ok: true } | { ok: false; message: string }> {
    const settings = shopSettings();

    /* ── 4. the body and the id, built once and never rebuilt (hard rule 6) ── */
    let externalOrderId: string;
    let built: ReturnType<typeof buildOrderBody>;
    try {
      externalOrderId = externalOrderIdFor(order.reference);
      built = buildOrderBody({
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
    } catch (error) {
      console.error("could not build the Kaissa order body for", order.reference, error);
      cancelLocalOrder(order.orderId, "order body");
      releaseCartClaim(cartId);
      return { ok: false, message: KAISSA_CHECKOUT_FAILED };
    }

    /* ── 5. the pending record, with the exact body, before any payment ── */
    let kaissaRowId: number;
    try {
      const row = db
        .insert(schema.kaissaOrders)
        .values({
          orderId: order.orderId,
          externalOrderId,
          requestBody: JSON.stringify(built.body),
          state: "pending",
          attempts: 0,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: schema.kaissaOrders.id })
        .get();
      if (!row) throw new Error("no row returned");
      kaissaRowId = row.id;
    } catch (error) {
      console.error("could not write the pending Kaissa order for", order.reference, error);
      cancelLocalOrder(order.orderId, "pending record");
      releaseCartClaim(cartId);
      return { ok: false, message: KAISSA_CHECKOUT_FAILED };
    }

    /* ── 6. authorise channel_total without capturing it ── */
    try {
      const authorisation = await paymentProvider().authorize({
        amountCents: built.totals.channelTotalCents,
        orderId: order.orderId,
        orderReference: order.reference,
        customerEmail: input.email,
      });
      db.update(schema.kaissaOrders)
        .set({ paymentId: authorisation.paymentId, updatedAt: Date.now() })
        .where(eq(schema.kaissaOrders.id, kaissaRowId))
        .run();
    } catch (error) {
      console.error("could not authorise payment for", order.reference, error);
      /* The retry job sends anything left `pending`. This one must never go:
         the authorisation comes before the POST (section 6.4, steps 6 and 7),
         so an order that could not be authorised was never a sale. Closing
         the row here is also what makes it safe to hand the cart back. */
      try {
        db.update(schema.kaissaOrders)
          .set({
            state: "failed",
            nextAttemptAt: null,
            lastErrorCode: "PAYMENT_NOT_AUTHORISED",
            lastUserMessage: "The payment could not be authorised, so the order was never sent.",
            updatedAt: Date.now(),
          })
          .where(
            and(
              eq(schema.kaissaOrders.id, kaissaRowId),
              eq(schema.kaissaOrders.state, "pending"),
            ),
          )
          .run();
      } catch (closeError) {
        console.error("could not close the pending Kaissa order for", order.reference, closeError);
      }
      cancelLocalOrder(order.orderId, "authorisation");
      releaseCartClaim(cartId);
      return { ok: false, message: KAISSA_CHECKOUT_FAILED };
    }

    /* ── 7 and 8. order-sync sends the saved body and applies the 6.4 table,
          including the capture or the void and the shop's email. ── */
    const outcome = await submitKaissaOrder(kaissaRowId, { attempts: 2 });

    switch (outcome.kind) {
      case "confirmed":
      case "deferred": {
        const orderNumber = outcome.kind === "confirmed" ? outcome.orderNumber : null;
        if (outcome.kind === "confirmed" && slotStartsAt != null) markOrderScheduled(order.orderId);
        try {
          db.transaction((tx) => {
            writeBookings(tx, order.orderId, order.vehicleId);
            tx.update(carts)
              .set({ status: "converted", convertedOrderId: order.orderId, updatedAt: Date.now() })
              .where(eq(carts.id, cartId))
              .run();
          });
        } catch (error) {
          // The order is with Kaissa; a bay we failed to write is something
          // staff fix from the appointment email, not a reason to fail here.
          console.error("could not write the bookings for", order.reference, error);
        }
        if (slotStartsAt != null && apptType != null) {
          await queueAppointmentRequest(
            { orderId: order.orderId, externalOrderId, orderNumber },
            order.reference,
          );
        }
        return { ok: true };
      }

      case "refused": {
        await applyUnfulfillable(cartId, outcome.lines);
        cancelLocalOrder(order.orderId, "refused");
        releaseCartClaim(cartId);
        refreshShop();
        return {
          ok: false,
          // Kaissa's own words, rendered as text by the form (hard rule 9).
          message: `${outcome.userMessage} Nothing has been charged. Your cart has been updated to what the shop can fill.`,
        };
      }

      case "paused": {
        cancelLocalOrder(order.orderId, "channel inactive");
        releaseCartClaim(cartId);
        return { ok: false, message: KAISSA_CHECKOUT_PAUSED };
      }

      default: {
        cancelLocalOrder(order.orderId, outcome.code);
        releaseCartClaim(cartId);
        return { ok: false, message: KAISSA_CHECKOUT_FAILED };
      }
    }
  }

  /**
   * Kaissa has no appointment field, so the time rides on the service line's
   * description, where the staff who do the job will see it (section 8).
   */
  function appointmentDescriptions(): Record<string, string> | undefined {
    if (slotStartsAt == null || apptType == null) return undefined;
    const serviceLine =
      cart.lines.find((line) => line.kind === "service" && line.category !== "storage") ??
      cart.lines.find((line) => line.kind === "service");
    if (!serviceLine) return undefined;
    return {
      [serviceLine.sku]: `${APPOINTMENT_WHAT[apptType]} ${formatDateTime(slotStartsAt)} Toronto${
        vehicleLabel ? ` · ${vehicleLabel}` : ""
      }`,
    };
  }

  let committed: Committed;

  try {
    committed = commitOrder();
  } catch (error) {
    if (error instanceof CheckoutError) return { ok: false, message: error.message };
    console.error("placeOrder failed", error);
    return {
      ok: false,
      message: "Something went wrong writing that order. Nothing was charged — try again.",
    };
  }

  if (kaissa) {
    let outcome: { ok: true } | { ok: false; message: string };
    try {
      outcome = await sendToKaissa(committed);
    } catch (error) {
      /* Every step in there handles its own failure, so this is the case
         nobody planned for. The cart is claimed and an order row exists, so
         the one thing that must not happen is a second order for the same
         basket: the claim is handed back only when the shop's system
         demonstrably does not have this one. */
      console.error("sending the order to the shop's system threw", committed.reference, error);
      if (orderReachedKaissa(committed.orderId)) {
        outcome = {
          ok: false,
          message: `The shop has your order — reference ${committed.reference} — but this page could not finish. Do not send it again. Watch for the confirmation email, or call the shop and quote that reference.`,
        };
      } else {
        cancelLocalOrder(committed.orderId, "unexpected checkout failure");
        releaseCartClaim(cartId);
        outcome = { ok: false, message: KAISSA_CHECKOUT_FAILED };
      }
    }
    if (!outcome.ok) return { ok: false, message: outcome.message };
  }

  // The promotions module owns the redemption ledger and the usage counters
  // the caps are enforced against, and opens its own transaction to write
  // them — so it runs once the order is committed, not inside that write.
  try {
    await recordRedemptions({
      orderId: committed.orderId,
      userId: session?.id ?? null,
      discounts: committed.discounts,
    });
  } catch (error) {
    // The order stands. A missed counter is a reporting problem, not a reason
    // to tell a customer their booking failed.
    console.error("recordRedemptions failed for", committed.reference, error);
  }

  // Only once the transaction has committed: the cookie is what ties this
  // browser to the cart row, and dropping it early would orphan a live basket.
  await clearCartToken();
  refreshShop();
  redirect(`/checkout/confirmation/${committed.reference}`);
}

const APPOINTMENT_WHAT: Record<"install" | "changeover" | "storage_dropoff", string> = {
  install: "Fitting appointment",
  changeover: "Changeover appointment",
  storage_dropoff: "Storage drop-off",
};

/* ──────────────────────────────────────────────── customer cancel request ── */

/**
 * The website cannot cancel an order in Kaissa — staff do that at the till
 * (spec section 6.5). All this does is tell the shop, and say so plainly.
 */
export async function requestOrderCancellation(formData: FormData): Promise<void> {
  const user = await getSession();
  if (!user) return;

  const orderId = Number.parseInt(String(formData.get("orderId") ?? ""), 10);
  if (!Number.isInteger(orderId) || orderId <= 0) return;

  const [order] = await db
    .select({ id: orders.id, reference: orders.reference })
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.userId, user.id)))
    .limit(1);
  if (!order) return;

  // Only an order Kaissa holds can be cancelled at the till; there is nothing
  // for the shop to do about one that never got there.
  const [kaissaRow] = await db
    .select({
      orderNumber: schema.kaissaOrders.kaissaOrderNumber,
      externalOrderId: schema.kaissaOrders.externalOrderId,
    })
    .from(schema.kaissaOrders)
    .where(eq(schema.kaissaOrders.orderId, order.id))
    .limit(1);
  if (!kaissaRow) return;

  try {
    await notifyCustomerCancelRequest(
      {
        orderId: order.id,
        externalOrderId: kaissaRow.externalOrderId,
        orderNumber: kaissaRow.orderNumber,
      },
      typeof formData.get("reason") === "string" ? String(formData.get("reason")) : null,
    );
  } catch (error) {
    console.error("could not queue the cancellation request for", order.reference, error);
  }

  revalidatePath(`/account/orders/${order.id}`);
}
