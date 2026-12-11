import "server-only";

import { and, desc, eq, inArray, ne } from "drizzle-orm";

import { cartLines, carts, db, products, type Tx } from "@/db";
import { log } from "@/lib/platform/log";

/**
 * Attaching a guest basket to an account at sign-in.
 *
 * ── WHY THIS HAS TO EXIST ───────────────────────────────────────────────────
 * The cart is keyed by a cookie, not by a user. That is right for an anonymous
 * shopper, and it means a basket survives signing in on the same browser —
 * but only there. Without this, a customer who fills a cart on their phone,
 * signs in, then opens the site on a laptop finds an empty basket, and the
 * shop has no idea whose cart it was. Both are lost sales.
 *
 * ── THE FOUR CASES ──────────────────────────────────────────────────────────
 *   guest empty,  account empty  → nothing to do
 *   guest FULL,   account empty  → claim the guest cart for the account
 *   guest empty,  account FULL   → point the cookie at the account's cart
 *   guest FULL,   account FULL   → MERGE, and keep the account's cart
 * and a fifth: the cookie names SOMEBODY ELSE'S cart (a shared browser whose
 * last user did not sign out, or a sign-out from before carts were cleared).
 * That cart is never touched, and the caller is told to drop the cookie
 * rather than keep pointing this browser at another customer's basket (P-047).
 *
 * Merging is the only interesting case, and the rule is: never silently lose
 * something the customer put in a basket. Quantities are summed, and a
 * quantity is only ever capped by what is actually on the shelf — capping is
 * visible on the cart page, where the customer can see it and react.
 *
 * ── ONE TRANSACTION ─────────────────────────────────────────────────────────
 * The whole reconciliation commits or none of it does, with both carts locked
 * (FOR UPDATE) while it runs (P-075). A half-applied merge used to leave the
 * guest cart live with its lines already added to the account's, so the next
 * sign-in added them again.
 * ────────────────────────────────────────────────────────────────────────────
 */

export type ClaimOutcome = {
  /** The cart the cookie should now point at, or null to leave it alone. */
  cartId: number | null;
  token: string | null;
  /** True when two baskets were combined, so the caller can say so. */
  merged: boolean;
  /** True when the cookie names another customer's cart and must be deleted. */
  clearCookie: boolean;
};

const NOTHING: ClaimOutcome = { cartId: null, token: null, merged: false, clearCookie: false };

async function activeCartByToken(tx: Tx, token: string) {
  const [row] = await tx
    .select({ id: carts.id, token: carts.token, userId: carts.userId })
    .from(carts)
    .where(and(eq(carts.token, token), eq(carts.status, "active")))
    .limit(1)
    .for("update");
  return row;
}

async function newestActiveCartForUser(tx: Tx, userId: number, excludeCartId?: number) {
  const [row] = await tx
    .select({ id: carts.id, token: carts.token })
    .from(carts)
    .where(
      excludeCartId === undefined
        ? and(eq(carts.userId, userId), eq(carts.status, "active"))
        : and(eq(carts.userId, userId), eq(carts.status, "active"), ne(carts.id, excludeCartId)),
    )
    .orderBy(desc(carts.updatedAt), desc(carts.id))
    .limit(1)
    .for("update");
  return row;
}

async function hasLines(tx: Tx, cartId: number): Promise<boolean> {
  const [line] = await tx.select({ id: cartLines.id }).from(cartLines).where(eq(cartLines.cartId, cartId)).limit(1);
  return Boolean(line);
}

/**
 * Fold one cart's lines into another, summing quantities and capping at stock.
 *
 * `cart_lines` has a unique index on (cart_id, sku), so a duplicate SKU must
 * be summed rather than inserted — an insert would throw and roll the whole
 * claim back.
 */
async function mergeLines(tx: Tx, fromCartId: number, intoCartId: number, now: number): Promise<void> {
  const incoming = await tx.select().from(cartLines).where(eq(cartLines.cartId, fromCartId));
  if (incoming.length === 0) return;

  const existingRows = await tx
    .select({ id: cartLines.id, sku: cartLines.sku, qty: cartLines.qty })
    .from(cartLines)
    .where(eq(cartLines.cartId, intoCartId));
  const existing = new Map(existingRows.map((line) => [line.sku, line]));

  const productRows = await tx
    .select({ id: products.id, stock: products.stock, kind: products.kind, active: products.active })
    .from(products)
    .where(inArray(products.id, [...new Set(incoming.map((line) => line.productId))]));
  const productById = new Map(productRows.map((product) => [product.id, product]));

  for (const line of incoming) {
    const product = productById.get(line.productId);

    // A product deactivated since it went in the basket does not come across.
    if (!product || !product.active) continue;

    const match = existing.get(line.sku);
    const wanted = (match?.qty ?? 0) + line.qty;

    /* Services have no shelf, so they are never capped. A tire is capped at
       what is actually there — silently placing an unfulfillable order is
       worse than a customer seeing a reduced quantity on the cart page. */
    const capped = product.kind === "tire" ? Math.min(wanted, Math.max(product.stock, 0)) : wanted;
    if (capped <= 0) continue;

    if (match) {
      await tx.update(cartLines).set({ qty: capped, updatedAt: now }).where(eq(cartLines.id, match.id));
    } else {
      await tx.insert(cartLines).values({
        cartId: intoCartId,
        productId: line.productId,
        sku: line.sku,
        kind: line.kind,
        category: line.category,
        brandSlug: line.brandSlug,
        qty: capped,
        unitPriceCents: line.unitPriceCents,
        addedByPromotionId: line.addedByPromotionId,
        createdAt: now,
        updatedAt: now,
      });
    }
  }
}

async function abandon(tx: Tx, cartId: number, now: number): Promise<void> {
  await tx.update(carts).set({ status: "abandoned", updatedAt: now }).where(eq(carts.id, cartId));
}

async function reconcile(tx: Tx, token: string | null, userId: number, now: number): Promise<ClaimOutcome> {
  const guest = token ? await activeCartByToken(tx, token) : undefined;

  // Already this user's cart. Nothing to reconcile.
  if (guest && guest.userId === userId) return NOTHING;

  /* Someone else's cart under this cookie. Do not touch it and do not adopt
     it: quietly handing one customer another's basket is worse than an empty
     one. Point the cookie at this user's own cart, or drop it. */
  if (guest && guest.userId !== null) {
    const own = await newestActiveCartForUser(tx, userId);
    return own
      ? { cartId: own.id, token: own.token, merged: false, clearCookie: false }
      : { ...NOTHING, clearCookie: true };
  }

  const guestHasLines = guest ? await hasLines(tx, guest.id) : false;
  const account = await newestActiveCartForUser(tx, userId, guest?.id);
  const accountHasLines = account ? await hasLines(tx, account.id) : false;

  // Nothing anywhere.
  if (!guest && !account) return NOTHING;

  // Only the account has anything: adopt its cart.
  if (!guest || (!guestHasLines && account)) {
    if (!account) return NOTHING;
    if (guest) await abandon(tx, guest.id, now);
    return { cartId: account.id, token: account.token, merged: false, clearCookie: false };
  }

  // Only the guest has anything: claim it for the account.
  if (!account || !accountHasLines) {
    if (account) await abandon(tx, account.id, now);
    await tx.update(carts).set({ userId, updatedAt: now }).where(eq(carts.id, guest.id));
    return { cartId: guest.id, token: guest.token, merged: false, clearCookie: false };
  }

  /* Both have lines. Keep the account's cart — it is the one that will still
     be there on another device — and fold the guest's into it. */
  await mergeLines(tx, guest.id, account.id, now);
  await abandon(tx, guest.id, now);
  await tx.update(carts).set({ updatedAt: now }).where(eq(carts.id, account.id));

  return { cartId: account.id, token: account.token, merged: true, clearCookie: false };
}

/**
 * Run at sign-in, with the cart cookie's token.
 *
 * Returns which cart the cookie should point at afterwards. Never throws: a
 * basket that cannot be merged must not stop somebody signing in, so a failure
 * rolls the whole claim back and reports "no change" — the customer keeps the
 * cart they can see, unmerged, and the next sign-in tries again from a clean
 * state.
 */
export async function claimCartForUser(token: string | null, userId: number, now = Date.now()): Promise<ClaimOutcome> {
  try {
    return await db.transaction((tx) => reconcile(tx, token, userId, now));
  } catch (error) {
    log.error("cart.claim_failed", error, { userId });
    return NOTHING;
  }
}
