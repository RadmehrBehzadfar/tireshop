/**
 * Everything the promotions engine reads from, and the ledger it writes.
 *
 * Kept separate from `engine.ts` so the evaluator stays a pure function: the
 * unit tests hand it a `PricingCatalog` built by hand, production hands it one
 * built from Postgres, and neither knows about the other.
 *
 * Server only — `@/db` opens a database connection.
 *
 * ── PRICING IS A PROMISE, REDEMPTION IS THE CHECK ───────────────────────────
 * The caps the engine checks while pricing a cart (usage_limit,
 * per_customer_limit, first order) are read from counters that can be stale
 * by the time the customer presses Place order: another checkout can take the
 * last use in between, and in Kaissa mode there are network calls in the gap.
 * So `recordRedemptions` checks every cap AGAIN, inside the order's own
 * transaction, with conditional writes that cannot both succeed for the last
 * use — and throws, aborting the order, when one no longer holds. A usage
 * counter is never bumped outside the transaction that creates the order,
 * and a failure here is never swallowed.
 * ────────────────────────────────────────────────────────────────────────────
 */

import { and, eq, gte, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";

import {
  coupons,
  db,
  orders,
  promotionRedemptions,
  promotionRules,
  promotions,
  users,
  type Tx,
} from "@/db";
import { log } from "@/lib/platform/log";

import type { AppliedDiscount, CustomerContext, PricingCatalog } from "./engine";
import {
  buildPromotionDefinition,
  normaliseCode,
  normaliseCouponRow,
  type CouponDefinition,
  type PromotionDefinition,
} from "./rules";

/**
 * Load every promotion that could plausibly apply, plus the coupons for the
 * codes the shopper typed, plus what we know about the customer.
 *
 * Deliberately loads *all* promotions rather than pre-filtering by window in
 * SQL: the engine has to be able to say "SPRING20 expired on 8 May" rather
 * than "we do not recognise that code", and it can only do that if the
 * expired row reaches it.
 */
export async function loadPricingCatalog(input: {
  couponCodes?: readonly string[];
  customerId?: number | null;
  now?: Date;
}): Promise<PricingCatalog> {
  const codes = [...new Set((input.couponCodes ?? []).map(normaliseCode).filter(Boolean))];
  const customerId = input.customerId ?? null;

  const [headers, rules, couponRows] = await Promise.all([
    db.select().from(promotions),
    db.select().from(promotionRules),
    codes.length > 0 ? db.select().from(coupons).where(inArray(coupons.code, codes)) : Promise.resolve([]),
  ]);

  const rulesByPromotion = new Map<number, (typeof rules)[number][]>();
  for (const rule of rules) {
    const bucket = rulesByPromotion.get(rule.promotionId);
    if (bucket) bucket.push(rule);
    else rulesByPromotion.set(rule.promotionId, [rule]);
  }

  const definitions: PromotionDefinition[] = [];
  for (const header of headers) {
    // A malformed promotion must not take the whole cart down with it.
    try {
      definitions.push(buildPromotionDefinition(header, rulesByPromotion.get(header.id) ?? []));
    } catch (error) {
      log.error("promotions.malformed_promotion_skipped", error, { promotionId: header.id });
    }
  }

  const couponDefinitions: CouponDefinition[] = couponRows.map(normaliseCouponRow);

  return {
    promotions: definitions,
    coupons: couponDefinitions,
    customer: await loadCustomerContext(customerId, couponDefinitions),
  };
}

/**
 * The customer facts the audience and usage-cap gates need.
 *
 * A guest gets null, and the engine refuses a guest every offer that depends
 * on a customer's history (decision 10a): first order, returning, once per
 * customer, a code registered to an account. There is no history to count
 * for someone we cannot identify, and pretending the count is zero is how a
 * first-order code was used on every order.
 */
export async function loadCustomerContext(
  customerId: number | null,
  couponDefinitions: readonly CouponDefinition[] = [],
): Promise<CustomerContext | null> {
  if (customerId == null) return null;

  const [user] = await db
    .select({ id: users.id, email: users.email, accountType: users.accountType })
    .from(users)
    .where(eq(users.id, customerId))
    .limit(1);
  if (!user) return null;

  const [priorOrderCount, redemptions] = await Promise.all([
    countPriorOrders(db, user),
    db
      .select({ promotionId: promotionRedemptions.promotionId, couponId: promotionRedemptions.couponId })
      .from(promotionRedemptions)
      .where(eq(promotionRedemptions.userId, customerId)),
  ]);

  const promotionCounts: Record<number, number> = {};
  const couponCounts: Record<number, number> = {};
  for (const row of redemptions) {
    promotionCounts[row.promotionId] = (promotionCounts[row.promotionId] ?? 0) + 1;
    if (row.couponId != null) couponCounts[row.couponId] = (couponCounts[row.couponId] ?? 0) + 1;
  }
  // Codes the customer redeemed before this coupon row existed still count
  // against the promotion, which is the cap that actually matters.
  for (const coupon of couponDefinitions) {
    couponCounts[coupon.id] ??= 0;
  }

  return {
    id: user.id,
    accountType: user.accountType === "trade" ? "trade" : "retail",
    priorOrderCount,
    promotionRedemptions: promotionCounts,
    couponRedemptions: couponCounts,
  };
}

/**
 * Orders this customer has placed that still stand: on the account, or
 * placed as a guest under the account's email before it existed (otherwise
 * "order as a guest, then register" re-opens every first-order offer).
 * Cancelled orders do not count. `excludeOrderId` leaves out the order being
 * placed right now, which is already in the table inside checkout's
 * transaction.
 */
async function countPriorOrders(
  handle: Pick<typeof db, "select">,
  user: { id: number; email: string },
  excludeOrderId?: number,
): Promise<number> {
  const [row] = await handle
    .select({ n: sql<number>`count(*)::int` })
    .from(orders)
    .where(
      and(
        or(eq(orders.userId, user.id), sql`lower(${orders.email}) = lower(${user.email})`),
        ne(orders.status, "cancelled"),
        excludeOrderId != null ? ne(orders.id, excludeOrderId) : undefined,
      ),
    );
  return Number(row?.n ?? 0);
}

/**
 * Promotions worth showing on a product card or the offers page: live right
 * now, not archived. Sorted the way they are evaluated.
 */
export async function listLivePromotions(now: Date = new Date()): Promise<PromotionDefinition[]> {
  const catalog = await loadPricingCatalog({ now });
  const nowMs = now.getTime();
  return catalog.promotions
    .filter(
      (promotion) =>
        promotion.status === "active" &&
        (promotion.startsAt == null || promotion.startsAt <= nowMs) &&
        (promotion.endsAt == null || promotion.endsAt >= nowMs),
    )
    .sort((a, b) => a.priority - b.priority || a.id - b.id);
}

/** Every promotion, live or not, for the owner's promotions screen. */
export async function listAllPromotions(): Promise<PromotionDefinition[]> {
  const catalog = await loadPricingCatalog({});
  return [...catalog.promotions].sort((a, b) => a.priority - b.priority || a.id - b.id);
}

/** The coupon codes attached to a promotion, uppercase. */
export async function listCouponCodes(promotionId: number): Promise<string[]> {
  const rows = await db.select({ code: coupons.code }).from(coupons).where(eq(coupons.promotionId, promotionId));
  return rows.map((row) => normaliseCode(row.code));
}

/* ────────────────────────────────────────────────────────────────────────────
   The redemption ledger
   ──────────────────────────────────────────────────────────────────────────*/

export type RedemptionRefusalReason =
  /** The promotion or coupon is no longer active or no longer in its window. */
  | "unavailable"
  /** The global usage_limit was reached, by this checkout or a concurrent one. */
  | "limit_reached"
  /** This customer has used it as many times as they may. */
  | "customer_limit_reached"
  /** A first-order offer, and this customer already has an order. */
  | "not_first_order"
  /** First-order and per-customer offers need an account (decision 10a). */
  | "sign_in_required"
  /** A code registered to one account, presented on another's order. */
  | "wrong_account";

/**
 * Thrown by `recordRedemptions` when an offer that priced the cart can no
 * longer be honoured. The caller lets it abort the order transaction — no
 * order is placed at a discount the shop did not agree to — and tells the
 * customer `message`, then reprices the cart without it.
 */
export class PromotionRedemptionError extends Error {
  readonly reason: RedemptionRefusalReason;
  readonly promotionId: number;
  /** The code as the shopper typed it (normalised), or null for an automatic promotion. */
  readonly code: string | null;

  constructor(reason: RedemptionRefusalReason, promotionId: number, code: string | null, message: string) {
    super(message);
    this.name = "PromotionRedemptionError";
    this.reason = reason;
    this.promotionId = promotionId;
    this.code = code;
  }
}

function refusalMessage(reason: RedemptionRefusalReason, label: string): string {
  switch (reason) {
    case "unavailable":
      return `${label} is no longer available. Your order has not been placed; please check your cart.`;
    case "limit_reached":
      return `${label} has just reached its limit. Your order has not been placed; please check your cart.`;
    case "customer_limit_reached":
      return `You have already used ${label}. Your order has not been placed; please check your cart.`;
    case "not_first_order":
      return `${label} is for first orders only. Your order has not been placed; please check your cart.`;
    case "sign_in_required":
      return `Sign in to use ${label}. Your order has not been placed.`;
    case "wrong_account":
      return `${label} is registered to another account. Your order has not been placed.`;
  }
}

/** Live at `nowMs`: status active and inside the window. The same test the engine applies. */
function promotionLiveAt(nowMs: number) {
  return and(
    eq(promotions.status, "active"),
    or(isNull(promotions.startsAt), lte(promotions.startsAt, nowMs)),
    or(isNull(promotions.endsAt), gte(promotions.endsAt, nowMs)),
  );
}

function couponLiveAt(nowMs: number) {
  return and(
    eq(coupons.active, true),
    or(isNull(coupons.startsAt), lte(coupons.startsAt, nowMs)),
    or(isNull(coupons.endsAt), gte(coupons.endsAt, nowMs)),
  );
}

/**
 * Write the redemption ledger for an order and take one use of each
 * promotion and coupon it redeemed — INSIDE the transaction that writes the
 * order, passed as `tx`.
 *
 * Every cap is re-checked here, because pricing read counters that may have
 * moved since:
 *   - the global usage_limit, by a conditional increment
 *       UPDATE ... SET usage_count = usage_count + 1
 *       WHERE id = $1 AND (usage_limit IS NULL OR usage_count < usage_limit)
 *     which also takes the row lock, so two checkouts racing for the last use
 *     queue on it and the second one's WHERE fails. The CHECK constraint
 *     usage_count <= usage_limit backs it up.
 *   - status and window, in the same WHERE;
 *   - per-customer limits and first order, counted AFTER that lock is held,
 *     so a concurrent order from the same customer for the same promotion has
 *     either committed (and is counted) or is still waiting behind us;
 *   - guests: refused any first-order, per-customer or account-bound offer.
 *
 * Any failure throws PromotionRedemptionError (a refused cap) or the database
 * error itself. Both must abort the order: never catch and continue.
 *
 * Discounts are grouped by promotion, so a promotion that produced three
 * per-sku lines is one redemption, not three. The order row is locked first,
 * then promotions in id order, so two transactions always lock rows in the
 * same order and cannot deadlock each other (refunds and counter payments
 * also lock the order row first).
 *
 * Call it ONCE per order, in the transaction that writes the order. It is
 * nevertheless idempotent per (order, promotion): under the order-row lock it
 * skips any promotion the order already has a ledger row for, so a retried or
 * duplicated call never takes a second use. (reverseRedemptions deletes the
 * ledger rows, so an order that is reversed and then re-recorded takes its
 * uses again, which is right.)
 */
export async function recordRedemptions(
  tx: Tx,
  input: {
    orderId: number;
    /** The signed-in customer placing the order, or null for a guest. */
    userId: number | null;
    discounts: readonly AppliedDiscount[];
    now?: Date;
  },
): Promise<void> {
  if (input.discounts.length === 0) return;
  const nowMs = (input.now ?? new Date()).getTime();

  // The order first: it serialises two calls for the same order, and every
  // money path on an order (refund, counter payment) takes this lock first too.
  const [order] = await tx
    .select({ id: orders.id })
    .from(orders)
    .where(eq(orders.id, input.orderId))
    .limit(1)
    .for("update");
  if (!order) throw new Error(`recordRedemptions: there is no order ${input.orderId}.`);
  const alreadyRedeemed = new Set(
    (
      await tx
        .select({ promotionId: promotionRedemptions.promotionId })
        .from(promotionRedemptions)
        .where(eq(promotionRedemptions.orderId, order.id))
    ).map((row) => row.promotionId),
  );

  const byPromotion = new Map<number, { code: string | null; amountCents: number }>();
  for (const discount of input.discounts) {
    const existing = byPromotion.get(discount.promotionId);
    if (existing) {
      existing.amountCents += discount.amountCents;
      existing.code ??= discount.code;
    } else {
      byPromotion.set(discount.promotionId, { code: discount.code, amountCents: discount.amountCents });
    }
  }

  const codes = [...byPromotion.values()]
    .map((entry) => entry.code)
    .filter((code): code is string => code != null)
    .map(normaliseCode);
  const couponRows = codes.length > 0 ? await tx.select().from(coupons).where(inArray(coupons.code, codes)) : [];
  const couponByCode = new Map(couponRows.map((row) => [normaliseCode(row.code), row]));

  const customer =
    input.userId == null
      ? null
      : ((
          await tx
            .select({ id: users.id, email: users.email })
            .from(users)
            .where(eq(users.id, input.userId))
            .limit(1)
        )[0] ?? null);
  if (input.userId != null && customer == null) {
    // An order attributed to an account that does not exist is a bug upstream.
    throw new Error(`recordRedemptions: there is no user ${input.userId}.`);
  }

  for (const promotionId of [...byPromotion.keys()].sort((a, b) => a - b)) {
    // Already counted for this order: a repeat call must not take a second use.
    if (alreadyRedeemed.has(promotionId)) continue;
    const entry = byPromotion.get(promotionId)!;
    const code = entry.code ? normaliseCode(entry.code) : null;
    const coupon = code ? couponByCode.get(code) : undefined;

    const [header] = await tx
      .select({
        name: promotions.name,
        audience: promotions.audience,
        perCustomerLimit: promotions.perCustomerLimit,
      })
      .from(promotions)
      .where(eq(promotions.id, promotionId))
      .limit(1);
    const label = code ?? header?.name ?? "This offer";
    const refuse = (reason: RedemptionRefusalReason) =>
      new PromotionRedemptionError(reason, promotionId, code, refusalMessage(reason, label));

    if (!header) throw refuse("unavailable");
    // A code that priced the cart must still resolve to this promotion.
    if (code && (!coupon || coupon.promotionId !== promotionId)) throw refuse("unavailable");

    // Guests first, before any counter moves: decision 10a.
    const accountBound =
      header.audience === "first_order" ||
      header.audience === "returning" ||
      header.perCustomerLimit != null ||
      coupon?.perCustomerLimit != null ||
      coupon?.restrictedToUserId != null;
    if (customer == null && accountBound) throw refuse("sign_in_required");
    if (coupon?.restrictedToUserId != null && coupon.restrictedToUserId !== customer?.id) {
      throw refuse("wrong_account");
    }

    // The global cap, the status and the window, in one statement that also
    // locks the promotion row until this transaction ends.
    const took = await tx
      .update(promotions)
      .set({ usageCount: sql`${promotions.usageCount} + 1`, updatedAt: nowMs })
      .where(
        and(
          eq(promotions.id, promotionId),
          promotionLiveAt(nowMs),
          or(isNull(promotions.usageLimit), sql`${promotions.usageCount} < ${promotions.usageLimit}`),
        ),
      )
      .returning({ id: promotions.id });
    if (took.length === 0) throw refuse(await whyPromotionRefused(tx, promotionId, nowMs));

    if (coupon) {
      const tookCoupon = await tx
        .update(coupons)
        .set({ usageCount: sql`${coupons.usageCount} + 1`, updatedAt: nowMs })
        .where(
          and(
            eq(coupons.id, coupon.id),
            couponLiveAt(nowMs),
            or(isNull(coupons.usageLimit), sql`${coupons.usageCount} < ${coupons.usageLimit}`),
          ),
        )
        .returning({ id: coupons.id });
      if (tookCoupon.length === 0) {
        const live = await tx.select({ id: coupons.id }).from(coupons).where(and(eq(coupons.id, coupon.id), couponLiveAt(nowMs))).limit(1);
        throw refuse(live.length === 0 ? "unavailable" : "limit_reached");
      }
    }

    // Per-customer history, read now that the promotion row is locked.
    if (customer) {
      if (header.audience === "first_order" && (await countPriorOrders(tx, customer, input.orderId)) > 0) {
        throw refuse("not_first_order");
      }
      if (header.audience === "returning" && (await countPriorOrders(tx, customer, input.orderId)) === 0) {
        throw refuse("unavailable");
      }
      if (header.perCustomerLimit != null) {
        const used = await countRedemptions(tx, eq(promotionRedemptions.promotionId, promotionId), customer.id);
        if (used >= header.perCustomerLimit) throw refuse("customer_limit_reached");
      }
      if (coupon?.perCustomerLimit != null) {
        const used = await countRedemptions(tx, eq(promotionRedemptions.couponId, coupon.id), customer.id);
        if (used >= coupon.perCustomerLimit) throw refuse("customer_limit_reached");
      }
    }

    await tx.insert(promotionRedemptions).values({
      promotionId,
      couponId: coupon?.id ?? null,
      orderId: input.orderId,
      userId: customer?.id ?? null,
      code,
      amountCents: entry.amountCents,
      redeemedAt: nowMs,
      createdAt: nowMs,
      updatedAt: nowMs,
    });
  }
}

async function countRedemptions(tx: Tx, which: ReturnType<typeof eq>, userId: number): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(promotionRedemptions)
    .where(and(which, eq(promotionRedemptions.userId, userId)));
  return Number(row?.n ?? 0);
}

/** The conditional increment missed: say whether it was the cap or the promotion itself. */
async function whyPromotionRefused(tx: Tx, promotionId: number, nowMs: number): Promise<RedemptionRefusalReason> {
  const live = await tx
    .select({ id: promotions.id })
    .from(promotions)
    .where(and(eq(promotions.id, promotionId), promotionLiveAt(nowMs)))
    .limit(1);
  return live.length === 0 ? "unavailable" : "limit_reached";
}

/**
 * Give back the uses an order took, because the order did not go ahead:
 * cancelled, refused by Kaissa, or abandoned. Run it inside the transaction
 * that cancels the order, so the order and its coupon use change together.
 *
 * The order's own discount rows (order_discounts) are untouched: they record
 * what the order was priced at, which stays true. What goes is the ledger
 * row that made the use COUNT against the caps, and one use on each counter.
 *
 * Idempotent: an order with nothing left to reverse returns 0. Returns how
 * many redemptions were reversed.
 *
 * The ledger rows are deleted because the schema has no voided_at yet; with
 * one, this becomes an UPDATE and the counting queries above filter on it.
 */
export async function reverseRedemptions(tx: Tx, orderId: number, now: Date = new Date()): Promise<number> {
  const nowMs = now.getTime();
  // Same lock order as recordRedemptions: the order row, then promotions by id.
  await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, orderId)).limit(1).for("update");
  const reversed = await tx
    .delete(promotionRedemptions)
    .where(eq(promotionRedemptions.orderId, orderId))
    .returning({ promotionId: promotionRedemptions.promotionId, couponId: promotionRedemptions.couponId });
  if (reversed.length === 0) return 0;

  const perPromotion = new Map<number, number>();
  const perCoupon = new Map<number, number>();
  for (const row of reversed) {
    perPromotion.set(row.promotionId, (perPromotion.get(row.promotionId) ?? 0) + 1);
    if (row.couponId != null) perCoupon.set(row.couponId, (perCoupon.get(row.couponId) ?? 0) + 1);
  }

  // Id order, as in recordRedemptions, so the two never lock in opposite orders.
  for (const [promotionId, count] of [...perPromotion].sort((a, b) => a[0] - b[0])) {
    await tx
      .update(promotions)
      .set({ usageCount: sql`greatest(${promotions.usageCount} - ${count}, 0)`, updatedAt: nowMs })
      .where(eq(promotions.id, promotionId));
  }
  for (const [couponId, count] of [...perCoupon].sort((a, b) => a[0] - b[0])) {
    await tx
      .update(coupons)
      .set({ usageCount: sql`greatest(${coupons.usageCount} - ${count}, 0)`, updatedAt: nowMs })
      .where(eq(coupons.id, couponId));
  }
  return reversed.length;
}
