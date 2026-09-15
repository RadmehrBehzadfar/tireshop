/**
 * The cart. Server-only.
 *
 * A cart is a row in `carts` keyed by a cookie token, so an anonymous shopper
 * keeps their basket across a reload and it survives signing in. Reads never
 * write: `readCart` is safe to call from a server component, and only the
 * server actions in src/app/(shop)/actions.ts create a cart or set the cookie.
 *
 * Money is never computed here. Every total on every screen comes from
 * `priceCart` in the promotions engine; this module only assembles its input.
 *
 * The Ontario tire recycling fee is charged in store, so every cart on this
 * site is priced with `ecoFee: "in_store"` — the fee and its HST are left off
 * the online total in both modes, and every screen says so. Kaissa has no fee
 * field and refuses a fee line, and the fee must not be smuggled into shipping
 * or tax (spec section 7).
 *
 * In Kaissa mode the cart also carries what the shop's system said about each
 * line when it was last read (section 6.3). That is display and a checkout
 * gate; the sale itself re-reads availability fresh.
 */

import { and, eq } from "drizzle-orm";
import { cookies } from "next/headers";

import { brands, cartLines, carts, db, products } from "@/db";
import { availabilityForDisplay, type LiveAvailability } from "@/lib/kaissa/availability";
import { availabilityBadge, maxOrderQty } from "@/lib/kaissa/badge";
import { isKaissaEnabled, shopSettings } from "@/lib/kaissa/config";
import { sumCents, taxOn } from "@/lib/money";

import type { FulfilmentChoice } from "./fulfilment";

import { getSession, priceCart, type CartLineInput, type PriceResult } from "./integrations";

export const CART_COOKIE = "fh_cart";

/** Six months. A summer set bought in May should still be in the cart in June. */
const CART_COOKIE_MAX_AGE = 60 * 60 * 24 * 180;

/** The service SKUs the storefront reaches for by name. */
export const SERVICE_SKU = {
  install: "SVC-MOUNT-BALANCE",
  changeover: "SVC-CHANGEOVER",
  storage: "SVC-STORAGE-SEASON",
  storageBundle: "SVC-STORAGE-CHANGEOVER",
  valveStem: "SVC-VALVE-STEM",
  tpmsKit: "SVC-TPMS-KIT",
  disposal: "SVC-DISPOSAL",
} as const;

/* Fulfilment choices live in ./fulfilment so client components can read them
   without importing this server-only module. Re-exported for callers. */
export { FULFILMENT_CHOICES, type FulfilmentChoice } from "./fulfilment";

/**
 * What Kaissa last said about one cart line. Null in demo mode, and null on a
 * line Kaissa did not answer for. Structural, not the server-only
 * `LiveAvailability`, so a client component may import the type.
 */
export type CartLineAvailability = {
  known: boolean;
  /** Hard rule 3. False here blocks checkout for the whole cart. */
  orderable: boolean;
  stocked: boolean | null;
  inStock: boolean;
  available: number | null;
  backorderable: boolean;
  /** Section 6.3: the most Kaissa will sell of this SKU. Null means no cap. */
  maxQty: number | null;
  /** Section 6.1 wording, or null for a service. */
  badge: string | null;
  /** Kaissa's published web price, when it has one. */
  webPriceCents: number | null;
};

export type CartLineView = {
  id: number;
  productId: number;
  sku: string;
  slug: string;
  name: string;
  line: string | null;
  kind: "tire" | "service";
  category: string;
  brandSlug: string | null;
  brandName: string | null;
  qty: number;
  unitPriceCents: number;
  unit: string;
  sizeCode: string | null;
  loadIndex: string | null;
  speedRating: string | null;
  treadPattern: string | null;
  stock: number;
  /** Kaissa mode only. */
  kaissa: CartLineAvailability | null;
};

/** Why checkout is or is not allowed to run. Null in demo mode. */
export type CartKaissaState = {
  /** Kaissa answered for every line this render. */
  reachable: boolean;
  /** SKUs Kaissa will not sell at all right now. */
  unavailableSkus: string[];
  /** SKUs where the basket asks for more than Kaissa will promise. */
  overSkus: string[];
  /** Checkout must not run while this is true. */
  blocked: boolean;
};

export type CartView = {
  id: number | null;
  token: string | null;
  fulfilment: FulfilmentChoice;
  couponCodes: string[];
  lines: CartLineView[];
  /** Physical tires only — what the recycling fee and the set discounts count. */
  tireCount: number;
  itemCount: number;
  price: PriceResult | null;
  /** True when the promotions engine could not be reached and offers are missing. */
  degraded: boolean;
  /** Kaissa mode only. */
  kaissa: CartKaissaState | null;
};

export const EMPTY_CART: CartView = {
  id: null,
  token: null,
  fulfilment: "install",
  couponCodes: [],
  lines: [],
  tireCount: 0,
  itemCount: 0,
  price: null,
  degraded: false,
  kaissa: null,
};

function parseCodes(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function asFulfilment(value: string): FulfilmentChoice {
  return value === "pickup" || value === "storage" ? value : "install";
}

/* ─────────────────────────────────────────────────────────── cookie access ── */

export async function readCartToken(): Promise<string | null> {
  const store = await cookies();
  return store.get(CART_COOKIE)?.value ?? null;
}

/** Only ever called from a server action or a route handler. */
export async function writeCartToken(token: string): Promise<void> {
  const store = await cookies();
  store.set(CART_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: CART_COOKIE_MAX_AGE,
    secure: process.env.NODE_ENV === "production",
  });
}

export async function clearCartToken(): Promise<void> {
  const store = await cookies();
  store.delete(CART_COOKIE);
}

/* ───────────────────────────────────────────────────────────────── reading ── */

async function loadLines(cartId: number): Promise<CartLineView[]> {
  const rows = await db
    .select({
      id: cartLines.id,
      productId: cartLines.productId,
      qty: cartLines.qty,
      unitPriceCents: cartLines.unitPriceCents,
      sku: cartLines.sku,
      kind: cartLines.kind,
      category: cartLines.category,
      brandSlug: cartLines.brandSlug,
      product: products,
      brandName: brands.name,
    })
    .from(cartLines)
    .innerJoin(products, eq(products.id, cartLines.productId))
    .leftJoin(brands, eq(brands.id, products.brandId))
    .where(eq(cartLines.cartId, cartId))
    .orderBy(cartLines.id);

  return rows.map((row) => ({
    id: row.id,
    productId: row.productId,
    sku: row.sku,
    slug: row.product.slug,
    name: row.product.name,
    line: row.product.line,
    kind: row.kind === "service" ? "service" : "tire",
    category: row.category,
    brandSlug: row.brandSlug,
    brandName: row.brandName,
    qty: row.qty,
    // The cart line holds the price the shopper was shown; a later catalogue
    // change must not silently reprice a basket that is already open. It is
    // reconciled against the live price at checkout, where placeOrder rewrites
    // the line and tells the customer rather than charging either figure.
    unitPriceCents: row.unitPriceCents,
    unit: row.product.unit,
    sizeCode: row.product.sizeCode,
    loadIndex: row.product.loadIndex,
    speedRating: row.product.speedRating,
    treadPattern: row.product.treadPattern,
    stock: row.product.stock,
    kaissa: null,
  }));
}

/* ──────────────────────────────────────────────────── the Kaissa overlay ── */

/** The SKU the mount-and-balance line uses online. Null when it cannot be sold. */
export function installServiceSku(): string | null {
  // In Kaissa mode the shop decides: an install service it has not published
  // on the web channel would be refused as an unknown SKU.
  return isKaissaEnabled() ? shopSettings().installServiceSku : SERVICE_SKU.install;
}

/** A live availability row in the shape a cart line carries. */
export function toCartLineAvailability(
  row: LiveAvailability,
  backorderText: string,
): CartLineAvailability {
  return {
    known: row.known,
    orderable: row.orderable,
    stocked: row.stocked,
    inStock: row.inStock,
    available: row.available,
    backorderable: row.backorderable,
    maxQty: maxOrderQty(row),
    badge: availabilityBadge(row, backorderText),
    webPriceCents: row.webPriceCents,
  };
}

/**
 * Section 6.3: one batched availability call for the whole cart, then mark the
 * lines Kaissa has turned down. This is the display read — it may be up to 30
 * seconds old — so it decides what the page says, never what is sold.
 */
async function applyKaissaAvailability(
  lines: CartLineView[],
): Promise<{ lines: CartLineView[]; state: CartKaissaState }> {
  const { backorderText } = shopSettings();
  const { rows, reachable } = await availabilityForDisplay(lines.map((line) => line.sku));

  const unavailableSkus: string[] = [];
  const overSkus: string[] = [];
  const marked = lines.map((line) => {
    const row = rows.get(line.sku);
    if (!row) return line;
    const kaissa = toCartLineAvailability(row, backorderText);
    if (!kaissa.orderable) unavailableSkus.push(line.sku);
    else if (kaissa.maxQty !== null && line.qty > kaissa.maxQty) overSkus.push(line.sku);
    return { ...line, kaissa };
  });

  return {
    lines: marked,
    // Nothing is sold without a fresh orderable, so an unanswered cart is a
    // blocked cart even though the page still shows its contents.
    state: {
      reachable,
      unavailableSkus,
      overSkus,
      blocked: !reachable || unavailableSkus.length > 0 || overSkus.length > 0,
    },
  };
}

export function toPricingInput(lines: CartLineView[]): CartLineInput[] {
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

/**
 * The floor the storefront falls back to if the promotions engine throws:
 * the arithmetic that is true when no promotion applies. It never invents a
 * discount, so a degraded cart is always the higher, honest number.
 *
 * The recycling fee is 0 here for the same reason it is 0 everywhere else on
 * this site: it is charged at the counter, not online.
 */
function undiscountedPrice(lines: CartLineView[]): PriceResult {
  const priced = lines.map((line) => {
    const lineSubtotalCents = line.unitPriceCents * line.qty;
    return {
      productId: line.productId,
      sku: line.sku,
      qty: line.qty,
      unitPriceCents: line.unitPriceCents,
      category: line.category,
      brand: line.brandSlug ?? "",
      kind: line.kind,
      lineSubtotalCents,
      discounts: [],
      lineTotalCents: lineSubtotalCents,
    };
  });
  const subtotalCents = sumCents(priced.map((line) => line.lineSubtotalCents));
  const taxCents = taxOn(subtotalCents);
  return {
    lines: priced,
    subtotalCents,
    discounts: [],
    discountTotalCents: 0,
    ecoFeeCents: 0,
    installationCents: 0,
    taxCents,
    totalCents: subtotalCents + taxCents,
    rejectedCodes: [],
  };
}

/** Read the current cart. Never creates one, never sets a cookie. */
export async function readCart(): Promise<CartView> {
  const token = await readCartToken();
  if (!token) return EMPTY_CART;

  const [cart] = await db
    .select()
    .from(carts)
    .where(and(eq(carts.token, token), eq(carts.status, "active")))
    .limit(1);

  if (!cart) return EMPTY_CART;
  return hydrate(cart);
}

/**
 * Same read, addressed by id. A server action that has just created the cart
 * holds the id already and should not go back through the cookie it set a
 * moment ago.
 */
export async function readCartById(cartId: number): Promise<CartView> {
  const [cart] = await db.select().from(carts).where(eq(carts.id, cartId)).limit(1);
  if (!cart) return EMPTY_CART;
  return hydrate(cart);
}

async function hydrate(cart: typeof carts.$inferSelect): Promise<CartView> {
  const rawLines = await loadLines(cart.id);
  const couponCodes = parseCodes(cart.couponCodes);

  const overlay =
    isKaissaEnabled() && rawLines.length > 0 ? await applyKaissaAvailability(rawLines) : null;
  const lines = overlay?.lines ?? rawLines;

  const tireCount = lines
    .filter((line) => line.kind === "tire")
    .reduce((total, line) => total + line.qty, 0);
  const itemCount = lines.reduce((total, line) => total + line.qty, 0);

  const base: CartView = {
    id: cart.id,
    token: cart.token,
    fulfilment: asFulfilment(cart.fulfilment),
    couponCodes,
    lines,
    tireCount,
    itemCount,
    price: null,
    degraded: false,
    kaissa: overlay?.state ?? null,
  };

  if (lines.length === 0) return base;

  const session = await getSession();

  try {
    const price = await priceCart({
      lines: toPricingInput(lines),
      couponCodes,
      customerId: session?.id ?? null,
      ecoFee: "in_store",
    });
    return { ...base, price };
  } catch (error) {
    // A pricing failure must never blank the cart page mid-demo, and it must
    // never invent a cheaper number either.
    console.error("priceCart failed; falling back to undiscounted totals", error);
    return { ...base, price: undiscountedPrice(lines), degraded: true };
  }
}

/** Just the badge number for the header. One indexed query. */
export async function cartItemCount(): Promise<number> {
  const token = await readCartToken();
  if (!token) return 0;
  const [cart] = await db
    .select({ id: carts.id })
    .from(carts)
    .where(and(eq(carts.token, token), eq(carts.status, "active")))
    .limit(1);
  if (!cart) return 0;
  const rows = await db
    .select({ qty: cartLines.qty })
    .from(cartLines)
    .where(eq(cartLines.cartId, cart.id));
  return rows.reduce((total, row) => total + row.qty, 0);
}

/* ──────────────────────────────────────────────────── derived cart questions ── */

/** Does this basket need someone to be in a bay with the car? */
export function needsAppointment(lines: CartLineView[]): boolean {
  return lines.some(
    (line) => line.kind === "service" && (line.category === "install" || line.category === "labour"),
  );
}

export function needsStorageSeason(lines: CartLineView[]): boolean {
  return lines.some((line) => line.kind === "service" && line.category === "storage");
}

/** What the appointment should be booked as, given what is in the basket. */
export function appointmentTypeFor(lines: CartLineView[]): "install" | "changeover" | "storage_dropoff" | null {
  const hasChangeover = lines.some((line) => line.sku === SERVICE_SKU.changeover);
  const hasInstall = lines.some(
    (line) => line.kind === "service" && line.category === "install" && line.sku !== SERVICE_SKU.changeover,
  );
  const hasLabour = lines.some((line) => line.kind === "service" && line.category === "labour");
  const hasStorage = needsStorageSeason(lines);

  if (hasInstall) return "install";
  if (hasChangeover) return "changeover";
  if (hasLabour) return "install";
  if (hasStorage) return "storage_dropoff";
  return null;
}

/** Minutes in the bay. Four wheels off is four wheels off. */
export function appointmentMinutes(type: "install" | "changeover" | "storage_dropoff"): number {
  switch (type) {
    case "changeover":
      return 45;
    case "storage_dropoff":
      return 30;
    default:
      return 60;
  }
}
