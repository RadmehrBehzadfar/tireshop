/**
 * The server-side cart.
 *
 * The cart lives in SQLite, keyed by an httpOnly `ft_cart` cookie, so an
 * anonymous shopper can fill a basket, close the tab, come back, and still
 * have it — and so nothing about pricing is ever decided in the browser.
 * `mergeCartOnLogin()` folds that anonymous basket into the account's cart at
 * sign-in.
 *
 * Two rules worth knowing before editing this file:
 *
 *   1. Reads never write. A server component may call `getCart()`; Next only
 *      allows `cookies().set()` inside a server action or route handler, so
 *      the cart row and its cookie are created lazily on the first *mutation*.
 *      Until then `getCart()` returns an empty, correctly-priced view.
 *
 *   2. Money is not computed here. Every figure on `CartView.pricing` comes
 *      from `priceCart()`. This module's only job is to decide what is in the
 *      basket.
 */

import { randomUUID } from "node:crypto";

import { and, desc, eq } from "drizzle-orm";
import { cookies } from "next/headers";

import {
  brands,
  cartLines,
  carts,
  coupons,
  db,
  parseJsonArray,
  products,
  toJsonArray,
  type Cart,
  type FulfilmentMode,
} from "@/db";
import {
  emptyPriceResult,
  inspectCode,
  priceCart,
  type CartLineInput,
  type PriceResult,
} from "@/lib/promotions/engine";
import { normaliseCode } from "@/lib/promotions/rules";
import { loadPricingCatalog } from "@/lib/promotions/repository";

export const CART_COOKIE = "ft_cart";
const CART_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 90; // a full changeover season

/** Nobody buys thirteen of one tire. A cap keeps a stuck button from hurting. */
export const MAX_LINE_QTY = 12;

/**
 * Mount and balance. When the shopper chooses "we install", this line is kept
 * in lockstep with the tire count rather than being something they have to
 * remember to add — that is the whole promise on the front page.
 */
export const INSTALLATION_SKU = "SVC-MOUNT-BALANCE";

/* ────────────────────────────────────────────────────────────────────────────
   Views
   ──────────────────────────────────────────────────────────────────────────*/

export type CartLineView = {
  id: number;
  productId: number;
  sku: string;
  slug: string;
  name: string;
  kind: "tire" | "service";
  category: string;
  brandSlug: string | null;
  brandName: string | null;
  qty: number;
  unitPriceCents: number;
  compareAtCents: number | null;
  lineSubtotalCents: number;
  sizeCode: string | null;
  loadIndex: string | null;
  speedRating: string | null;
  treadPattern: string | null;
  unit: string;
  stock: number;
  /** True for the mount-and-balance line the fulfilment mode maintains. */
  managed: boolean;
};

export type CartView = {
  /** Null until the shopper puts something in the basket. */
  id: number | null;
  token: string | null;
  userId: number | null;
  fulfilment: FulfilmentMode;
  vehicleId: number | null;
  couponCodes: string[];
  lines: CartLineView[];
  /** Physical items, tires and services alike. Drives the header badge. */
  itemCount: number;
  tireQty: number;
  pricing: PriceResult;
};

export type CartMutationResult = {
  ok: boolean;
  message: string | null;
  cart: CartView;
};

/* ────────────────────────────────────────────────────────────────────────────
   Cookie + row plumbing
   ──────────────────────────────────────────────────────────────────────────*/

async function readCartToken(): Promise<string | null> {
  const jar = await cookies();
  const value = jar.get(CART_COOKIE)?.value?.trim();
  return value && value.length > 0 ? value : null;
}

async function writeCartCookie(token: string): Promise<void> {
  try {
    const jar = await cookies();
    jar.set(CART_COOKIE, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: CART_COOKIE_MAX_AGE_SECONDS,
    });
  } catch {
    // Next forbids setting cookies while rendering. Read paths tolerate this;
    // the next mutation runs in an action and sets it properly.
  }
}

function findActiveCartByToken(token: string): Cart | undefined {
  return db
    .select()
    .from(carts)
    .where(and(eq(carts.token, token), eq(carts.status, "active")))
    .get();
}

function findActiveCartForUser(userId: number): Cart | undefined {
  return db
    .select()
    .from(carts)
    .where(and(eq(carts.userId, userId), eq(carts.status, "active")))
    .orderBy(desc(carts.updatedAt))
    .get();
}

function touch(cartId: number, patch: Partial<typeof carts.$inferInsert> = {}): void {
  db.update(carts)
    .set({ ...patch, updatedAt: Date.now() })
    .where(eq(carts.id, cartId))
    .run();
}

/** The current cart row, or null. Never creates anything, never sets a cookie. */
export async function getCartRecord(): Promise<Cart | null> {
  const token = await readCartToken();
  if (!token) return null;
  return findActiveCartByToken(token) ?? null;
}

/**
 * The current cart row, creating it if this is the shopper's first action.
 * Mutation paths only — it sets the cookie.
 */
export async function ensureCart(): Promise<Cart> {
  const existing = await getCartRecord();
  if (existing) return existing;

  const token = randomUUID();
  const created = db.insert(carts).values({ token, status: "active" }).returning().get();
  await writeCartCookie(token);
  return created;
}

/* ────────────────────────────────────────────────────────────────────────────
   Reading the cart
   ──────────────────────────────────────────────────────────────────────────*/

function readLines(cartId: number): CartLineView[] {
  const rows = db
    .select({
      line: cartLines,
      product: products,
      brandName: brands.name,
    })
    .from(cartLines)
    .innerJoin(products, eq(products.id, cartLines.productId))
    .leftJoin(brands, eq(brands.id, products.brandId))
    .where(eq(cartLines.cartId, cartId))
    .all();

  return rows
    .map(({ line, product, brandName }) => ({
      id: line.id,
      productId: line.productId,
      sku: line.sku,
      slug: product.slug,
      name: product.name,
      kind: line.kind === "service" ? ("service" as const) : ("tire" as const),
      category: line.category,
      brandSlug: line.brandSlug,
      brandName: brandName ?? null,
      qty: line.qty,
      unitPriceCents: line.unitPriceCents,
      compareAtCents: product.compareAtCents,
      lineSubtotalCents: line.qty * line.unitPriceCents,
      sizeCode: product.sizeCode,
      loadIndex: product.loadIndex,
      speedRating: product.speedRating,
      treadPattern: product.treadPattern,
      unit: product.unit,
      stock: product.stock,
      managed: line.sku === INSTALLATION_SKU,
    }))
    // Tires first, then the work we do to them: the order the shop thinks in.
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "tire" ? -1 : 1;
      return a.sku.localeCompare(b.sku);
    });
}

function toPricingInput(lines: readonly CartLineView[]): CartLineInput[] {
  return lines.map((line) => ({
    productId: line.productId,
    sku: line.sku,
    qty: line.qty,
    unitPriceCents: line.unitPriceCents,
    category: line.category,
    brand: line.brandSlug ?? "",
    kind: line.kind,
  }));
}

const EMPTY_CART: Omit<CartView, "pricing"> = {
  id: null,
  token: null,
  userId: null,
  fulfilment: "install",
  vehicleId: null,
  couponCodes: [],
  lines: [],
  itemCount: 0,
  tireQty: 0,
};

/** The whole cart, priced. Safe to call from a server component. */
export async function getCart(): Promise<CartView> {
  const record = await getCartRecord();
  if (!record) return { ...EMPTY_CART, pricing: emptyPriceResult() };
  return buildCartView(record);
}

/** The same view for a known cart row — used after a mutation and by checkout. */
export async function buildCartView(record: Cart): Promise<CartView> {
  const lines = readLines(record.id);
  const couponCodes = parseJsonArray<string>(record.couponCodes).map(normaliseCode);

  const pricing = await priceCart({
    lines: toPricingInput(lines),
    couponCodes,
    customerId: record.userId,
  });

  return {
    id: record.id,
    token: record.token,
    userId: record.userId,
    fulfilment: (record.fulfilment as FulfilmentMode) ?? "install",
    vehicleId: record.vehicleId,
    couponCodes,
    lines,
    itemCount: lines.reduce((total, line) => total + line.qty, 0),
    tireQty: lines.reduce((total, line) => total + (line.kind === "tire" ? line.qty : 0), 0),
    pricing,
  };
}

/** Checkout and the staff screens look a cart up by id, not by cookie. */
export async function getCartById(cartId: number): Promise<CartView | null> {
  const record = db.select().from(carts).where(eq(carts.id, cartId)).get();
  return record ? buildCartView(record) : null;
}

/* ────────────────────────────────────────────────────────────────────────────
   Mutations
   ──────────────────────────────────────────────────────────────────────────*/

function findProduct(selector: { productId?: number; sku?: string }) {
  if (selector.productId != null) {
    return db.select().from(products).where(eq(products.id, selector.productId)).get();
  }
  if (selector.sku) {
    return db.select().from(products).where(eq(products.sku, selector.sku)).get();
  }
  return undefined;
}

function brandSlugFor(brandId: number | null): string | null {
  if (brandId == null) return null;
  return db.select({ slug: brands.slug }).from(brands).where(eq(brands.id, brandId)).get()?.slug ?? null;
}

function upsertLine(
  cartId: number,
  product: typeof products.$inferSelect,
  qty: number,
): void {
  const existing = db
    .select()
    .from(cartLines)
    .where(and(eq(cartLines.cartId, cartId), eq(cartLines.sku, product.sku)))
    .get();

  if (qty <= 0) {
    if (existing) db.delete(cartLines).where(eq(cartLines.id, existing.id)).run();
    return;
  }

  if (existing) {
    db.update(cartLines)
      .set({ qty, unitPriceCents: product.priceCents, updatedAt: Date.now() })
      .where(eq(cartLines.id, existing.id))
      .run();
    return;
  }

  db.insert(cartLines)
    .values({
      cartId,
      productId: product.id,
      sku: product.sku,
      kind: product.kind,
      category: product.category,
      brandSlug: brandSlugFor(product.brandId),
      qty,
      unitPriceCents: product.priceCents,
    })
    .run();
}

/**
 * Keep the mount-and-balance line in step with the tire count.
 *
 * "Order online. We install." — if the shopper picked installation, the labour
 * is part of the order by default and is priced per tire. Choosing pickup or
 * shipping drops it. A shopper who wants tires installed on rims they bring in
 * adds that service explicitly; this only manages the one SKU.
 */
function syncInstallationLine(cartId: number, fulfilment: FulfilmentMode): void {
  const lines = db.select().from(cartLines).where(eq(cartLines.cartId, cartId)).all();
  const tireQty = lines.reduce((total, line) => total + (line.kind === "tire" ? line.qty : 0), 0);
  const installLine = lines.find((line) => line.sku === INSTALLATION_SKU);

  if (fulfilment !== "install" || tireQty === 0) {
    if (installLine) db.delete(cartLines).where(eq(cartLines.id, installLine.id)).run();
    return;
  }

  const service = db.select().from(products).where(eq(products.sku, INSTALLATION_SKU)).get();
  if (!service) return; // catalogue without the service SKU: nothing to sync

  if (!installLine) {
    upsertLine(cartId, service, tireQty);
    return;
  }
  if (installLine.qty !== tireQty) {
    db.update(cartLines)
      .set({ qty: tireQty, unitPriceCents: service.priceCents, updatedAt: Date.now() })
      .where(eq(cartLines.id, installLine.id))
      .run();
  }
}

async function finish(record: Cart, ok: boolean, message: string | null): Promise<CartMutationResult> {
  const fresh = db.select().from(carts).where(eq(carts.id, record.id)).get() ?? record;
  syncInstallationLine(fresh.id, (fresh.fulfilment as FulfilmentMode) ?? "install");
  return { ok, message, cart: await buildCartView(fresh) };
}

/** Add a product, or top up the quantity of one already in the basket. */
export async function addToCart(input: {
  productId?: number;
  sku?: string;
  qty?: number;
}): Promise<CartMutationResult> {
  const cart = await ensureCart();
  const product = findProduct(input);
  if (!product) return finish(cart, false, "We could not find that product.");
  if (!product.active) return finish(cart, false, `${product.name} is not available right now.`);

  const requested = clampQty(input.qty ?? 1);
  const existing = db
    .select({ qty: cartLines.qty })
    .from(cartLines)
    .where(and(eq(cartLines.cartId, cart.id), eq(cartLines.sku, product.sku)))
    .get();

  let target = Math.min(MAX_LINE_QTY, (existing?.qty ?? 0) + requested);
  let message: string | null = null;

  if (product.kind === "tire") {
    if (product.stock <= 0) {
      return finish(cart, false, `${product.name} is out of stock.`);
    }
    if (target > product.stock) {
      target = product.stock;
      message = `We have ${product.stock} of those on the shelf, so that is what the cart holds.`;
    }
  }

  upsertLine(cart.id, product, target);
  touch(cart.id);
  return finish(cart, true, message ?? `${product.name} added.`);
}

/** Set an exact quantity. Zero removes the line. */
export async function setLineQty(sku: string, qty: number): Promise<CartMutationResult> {
  const cart = await ensureCart();
  const product = findProduct({ sku });
  if (!product) return finish(cart, false, "We could not find that product.");

  let target = Math.max(0, Math.min(MAX_LINE_QTY, Math.trunc(qty)));
  let message: string | null = null;
  if (product.kind === "tire" && target > product.stock) {
    target = Math.max(0, product.stock);
    message = `Only ${product.stock} in stock.`;
  }

  upsertLine(cart.id, product, target);
  touch(cart.id);
  return finish(cart, true, message);
}

export async function removeLine(sku: string): Promise<CartMutationResult> {
  const cart = await ensureCart();
  db.delete(cartLines).where(and(eq(cartLines.cartId, cart.id), eq(cartLines.sku, sku))).run();
  touch(cart.id);
  return finish(cart, true, null);
}

export async function setFulfilment(mode: FulfilmentMode): Promise<CartMutationResult> {
  const cart = await ensureCart();
  touch(cart.id, { fulfilment: mode });
  return finish(cart, true, null);
}

export async function setVehicle(vehicleId: number | null): Promise<CartMutationResult> {
  const cart = await ensureCart();
  touch(cart.id, { vehicleId });
  return finish(cart, true, null);
}

/**
 * Apply a promotion code.
 *
 * A code that fails on its own terms — unknown, expired, already used, wrong
 * account — is refused outright and never stored. A code that is perfectly
 * valid but does not yet match the basket ("PAIRUP needs two tires") IS stored,
 * so it starts working the moment the shopper adds the second tire. That
 * distinction is what `inspectCode` exists for.
 */
export async function applyCouponCode(raw: string): Promise<CartMutationResult> {
  const cart = await ensureCart();
  const code = normaliseCode(raw ?? "");
  if (code === "") return finish(cart, false, "Enter a promotion code.");

  const current = parseJsonArray<string>(cart.couponCodes).map(normaliseCode);
  if (current.includes(code)) return finish(cart, true, `${code} is already on this order.`);

  const known = db.select({ id: coupons.id }).from(coupons).where(eq(coupons.code, code)).get();
  if (!known) return finish(cart, false, `We do not recognise the code ${code}.`);

  const catalog = await loadPricingCatalog({
    couponCodes: [code],
    customerId: cart.userId,
  });
  const verdict = inspectCode(code, catalog);
  if (!verdict.eligible) return finish(cart, false, verdict.reason);

  touch(cart.id, { couponCodes: toJsonArray([...current, code]) });
  return finish(cart, true, `${code} applied.`);
}

export async function removeCouponCode(raw: string): Promise<CartMutationResult> {
  const cart = await ensureCart();
  const code = normaliseCode(raw ?? "");
  const remaining = parseJsonArray<string>(cart.couponCodes)
    .map(normaliseCode)
    .filter((entry) => entry !== code);
  touch(cart.id, { couponCodes: toJsonArray(remaining) });
  return finish(cart, true, `${code} removed.`);
}

export async function clearCart(): Promise<CartMutationResult> {
  const cart = await ensureCart();
  db.delete(cartLines).where(eq(cartLines.cartId, cart.id)).run();
  touch(cart.id, { couponCodes: null });
  return finish(cart, true, "Cart cleared.");
}

/** Checkout calls this once the order row exists, so the basket cannot re-submit. */
export async function markCartConverted(cartId: number, orderId: number): Promise<void> {
  db.update(carts)
    .set({ status: "converted", convertedOrderId: orderId, updatedAt: Date.now() })
    .where(eq(carts.id, cartId))
    .run();
}

/* ────────────────────────────────────────────────────────────────────────────
   Sign-in
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Fold the anonymous basket into the account's basket at sign-in.
 *
 * Called by the auth stream immediately after the session is established, from
 * inside a server action, so it is allowed to move the cookie. Quantities add
 * up (capped), coupon codes are unioned, and the account's cart survives —
 * it is the one with the history. The guest cart is marked abandoned rather
 * than deleted so the owner's funnel report still sees it.
 */
export async function mergeCartOnLogin(userId: number): Promise<void> {
  const token = await readCartToken();
  const guestCart = token ? findActiveCartByToken(token) : null;
  const userCart = findActiveCartForUser(userId);

  if (!guestCart) {
    if (userCart) await writeCartCookie(userCart.token);
    return;
  }

  if (!userCart || userCart.id === guestCart.id) {
    touch(guestCart.id, { userId });
    syncInstallationLine(guestCart.id, (guestCart.fulfilment as FulfilmentMode) ?? "install");
    return;
  }

  const guestLines = db.select().from(cartLines).where(eq(cartLines.cartId, guestCart.id)).all();
  const userLines = db.select().from(cartLines).where(eq(cartLines.cartId, userCart.id)).all();
  const userQtyBySku = new Map(userLines.map((line) => [line.sku, line]));

  for (const line of guestLines) {
    if (line.sku === INSTALLATION_SKU) continue; // rebuilt from the tire count below
    const existing = userQtyBySku.get(line.sku);
    const qty = Math.min(MAX_LINE_QTY, (existing?.qty ?? 0) + line.qty);
    if (existing) {
      db.update(cartLines)
        .set({ qty, unitPriceCents: line.unitPriceCents, updatedAt: Date.now() })
        .where(eq(cartLines.id, existing.id))
        .run();
    } else {
      db.insert(cartLines)
        .values({
          cartId: userCart.id,
          productId: line.productId,
          sku: line.sku,
          kind: line.kind,
          category: line.category,
          brandSlug: line.brandSlug,
          qty,
          unitPriceCents: line.unitPriceCents,
        })
        .run();
    }
  }

  const mergedCodes = [
    ...new Set([
      ...parseJsonArray<string>(userCart.couponCodes).map(normaliseCode),
      ...parseJsonArray<string>(guestCart.couponCodes).map(normaliseCode),
    ]),
  ];

  touch(userCart.id, {
    userId,
    couponCodes: toJsonArray(mergedCodes),
    // The basket they were just looking at decides the fulfilment and vehicle.
    fulfilment: guestCart.fulfilment,
    vehicleId: guestCart.vehicleId ?? userCart.vehicleId,
  });
  touch(guestCart.id, { status: "abandoned" });

  syncInstallationLine(userCart.id, (guestCart.fulfilment as FulfilmentMode) ?? "install");
  await writeCartCookie(userCart.token);
}

/** Attach the signed-in user to the current cart without merging anything. */
export async function attachUserToCart(userId: number): Promise<void> {
  const cart = await getCartRecord();
  if (cart && cart.userId !== userId) touch(cart.id, { userId });
}

function clampQty(qty: number): number {
  if (!Number.isFinite(qty)) return 1;
  return Math.max(1, Math.min(MAX_LINE_QTY, Math.trunc(qty)));
}
