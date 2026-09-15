/**
 * Everything the promotions engine reads from, and the one thing it writes.
 *
 * Kept separate from `engine.ts` so the evaluator stays a pure function: the
 * unit tests hand it a `PricingCatalog` built by hand, production hands it one
 * built from SQLite, and neither knows about the other.
 *
 * Server only — `@/db` throws if it is ever pulled into a client bundle.
 */

import { and, eq, inArray, ne, sql } from "drizzle-orm";

import {
  coupons,
  db,
  orders,
  promotionRedemptions,
  promotionRules,
  promotions,
  users,
} from "@/db";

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
 * Deliberately loads *all* non-archived promotions rather than pre-filtering
 * by window in SQL: the engine has to be able to say "SPRING20 expired on 8
 * May" rather than "we do not recognise that code", and it can only do that if
 * the expired row reaches it.
 */
export async function loadPricingCatalog(input: {
  couponCodes?: readonly string[];
  customerId?: number | null;
  now?: Date;
}): Promise<PricingCatalog> {
  const codes = [...new Set((input.couponCodes ?? []).map(normaliseCode).filter(Boolean))];
  const customerId = input.customerId ?? null;

  const headers = db.select().from(promotions).all();
  const rules = db.select().from(promotionRules).all();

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
      console.error(`[promotions] skipping promotion ${header.slug}:`, error);
    }
  }

  const couponRows =
    codes.length > 0 ? db.select().from(coupons).where(inArray(coupons.code, codes)).all() : [];
  const couponDefinitions: CouponDefinition[] = couponRows.map(normaliseCouponRow);

  return {
    promotions: definitions,
    coupons: couponDefinitions,
    customer: await loadCustomerContext(customerId, couponDefinitions),
  };
}

/**
 * The customer facts the audience and usage-cap gates need. An anonymous
 * shopper counts as a first-time customer on a retail account, which is what
 * lets a WELCOME25-style code be demonstrated without signing in.
 */
export async function loadCustomerContext(
  customerId: number | null,
  couponDefinitions: readonly CouponDefinition[] = [],
): Promise<CustomerContext | null> {
  if (customerId == null) return null;

  const user = db
    .select({ id: users.id, accountType: users.accountType })
    .from(users)
    .where(eq(users.id, customerId))
    .get();
  if (!user) return null;

  const orderCount = db
    .select({ n: sql<number>`count(*)` })
    .from(orders)
    .where(and(eq(orders.userId, customerId), ne(orders.status, "cancelled")))
    .get();

  const redemptions = db
    .select({
      promotionId: promotionRedemptions.promotionId,
      couponId: promotionRedemptions.couponId,
    })
    .from(promotionRedemptions)
    .where(eq(promotionRedemptions.userId, customerId))
    .all();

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
    priorOrderCount: orderCount?.n ?? 0,
    promotionRedemptions: promotionCounts,
    couponRedemptions: couponCounts,
  };
}

/**
 * Promotions worth showing on a product card or the offers page: live right
 * now, not code-gated, not archived. Sorted the way they are evaluated.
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
  return db
    .select({ code: coupons.code })
    .from(coupons)
    .where(eq(coupons.promotionId, promotionId))
    .all()
    .map((row) => normaliseCode(row.code));
}

/**
 * Write the redemption ledger for an order and bump the cached counters, in
 * one transaction. Checkout calls this once the order row exists; without it
 * `usage_limit` and `per_customer_limit` are decoration.
 *
 * Discounts are grouped by promotion, so a promotion that produced three
 * per-sku lines is one redemption, not three.
 */
export async function recordRedemptions(input: {
  orderId: number;
  userId: number | null;
  discounts: readonly AppliedDiscount[];
  now?: Date;
}): Promise<void> {
  if (input.discounts.length === 0) return;
  const redeemedAt = (input.now ?? new Date()).getTime();

  const byPromotion = new Map<number, { code: string | null; amountCents: number }>();
  for (const discount of input.discounts) {
    const existing = byPromotion.get(discount.promotionId);
    if (existing) {
      existing.amountCents += discount.amountCents;
      existing.code ??= discount.code;
    } else {
      byPromotion.set(discount.promotionId, {
        code: discount.code,
        amountCents: discount.amountCents,
      });
    }
  }

  const codes = [...byPromotion.values()]
    .map((entry) => entry.code)
    .filter((code): code is string => code != null)
    .map(normaliseCode);
  const couponRows =
    codes.length > 0 ? db.select().from(coupons).where(inArray(coupons.code, codes)).all() : [];
  const couponByCode = new Map(couponRows.map((row) => [normaliseCode(row.code), row]));

  db.transaction((tx) => {
    for (const [promotionId, entry] of byPromotion) {
      const coupon = entry.code ? couponByCode.get(normaliseCode(entry.code)) : undefined;

      tx.insert(promotionRedemptions)
        .values({
          promotionId,
          couponId: coupon?.id ?? null,
          orderId: input.orderId,
          userId: input.userId,
          code: entry.code,
          amountCents: entry.amountCents,
          redeemedAt,
        })
        .run();

      tx.update(promotions)
        .set({ usageCount: sql`${promotions.usageCount} + 1`, updatedAt: redeemedAt })
        .where(eq(promotions.id, promotionId))
        .run();

      if (coupon) {
        tx.update(coupons)
          .set({ usageCount: sql`${coupons.usageCount} + 1`, updatedAt: redeemedAt })
          .where(eq(coupons.id, coupon.id))
          .run();
      }
    }
  });
}
