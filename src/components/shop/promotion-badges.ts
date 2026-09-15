/**
 * Merchandising badges for the catalogue. Server-only.
 *
 * The wording is not ours: `describeBadge` and `describeTerms` in the
 * promotions module own how an offer reads, so the label on a product card is
 * the same string the offers page and the owner's promotions screen show. All
 * this file does is decide *which* live promotions point at a given SKU, and
 * which single one earns the one slot a card has room for.
 *
 * Nothing here computes money. A badge is a label; the number beside it always
 * comes back from priceCart.
 */

import { describeBadge, describeTerms } from "@/lib/promotions/describe";
import { listLivePromotions } from "@/lib/promotions/repository";
import { lineInScope, type PromotionDefinition, type TargetableLine } from "@/lib/promotions/rules";
import { coupons, db } from "@/db";
import { and, eq, inArray } from "drizzle-orm";

export type PromotionBadge = {
  promotionId: number;
  slug: string;
  /** The short label: "SAVE $80 ON 4". */
  label: string;
  name: string;
  description: string | null;
  /** The fine print, one sentence per bullet. */
  terms: string[];
  /** The code the shopper has to type, or null when it applies automatically. */
  code: string | null;
  /** 1 = this SKU, 2 = its brand, 3 = its category, 4 = the whole catalogue. */
  specificity: number;
};

/** What a product has to look like for a target rule to match it. */
export type BadgeSubject = TargetableLine;

const SPECIFICITY: Record<string, number> = { sku: 1, brand: 2, category: 3, kind: 4 };

/**
 * How narrowly this promotion points at that product, or null if it does not.
 * `any`-scoped targets are order conditions, not product offers, so they never
 * badge a tire — "spend $600" is a fact about a basket.
 */
function specificityFor(promotion: PromotionDefinition, subject: BadgeSubject): number | null {
  let best: number | null = null;
  for (const tier of promotion.tiers) {
    for (const target of tier.targets) {
      const weight = SPECIFICITY[target.selectorKind];
      if (weight == null) continue; // selectorKind "any"
      if (!lineInScope({ ...tier, targets: [target] }, subject)) continue;
      if (best == null || weight < best) best = weight;
    }
  }
  return best;
}

export type BadgeResolver = {
  badgeFor: (subject: BadgeSubject) => PromotionBadge | null;
  badgesFor: (subject: BadgeSubject) => PromotionBadge[];
};

/**
 * Every promotion live at `now` that could badge a product, ready to be asked
 * about one SKU at a time.
 *
 * Audience-restricted promotions are deliberately left out of the shop window:
 * a trade-only or first-order-only price is not one we could put on a card for
 * an anonymous visitor and then honour at the counter.
 */
export async function loadLivePromotionBadges(now: Date = new Date()): Promise<BadgeResolver> {
  const live = (await listLivePromotions(now)).filter(
    (promotion) => promotion.audience === "all" && promotion.tiers.length > 0,
  );

  if (live.length === 0) return { badgeFor: () => null, badgesFor: () => [] };

  const nowMs = now.getTime();
  const ids = live.map((promotion) => promotion.id);

  // One query for every public code rather than listCouponCodes per promotion:
  // the catalogue asks this question once per page, not once per card.
  const codeRows = await db
    .select({
      code: coupons.code,
      promotionId: coupons.promotionId,
      restrictedToUserId: coupons.restrictedToUserId,
      startsAt: coupons.startsAt,
      endsAt: coupons.endsAt,
    })
    .from(coupons)
    .where(and(eq(coupons.active, true), inArray(coupons.promotionId, ids)));

  const codeByPromotion = new Map<number, string>();
  for (const coupon of codeRows) {
    // A code locked to one customer is not shop-window copy.
    if (coupon.restrictedToUserId != null) continue;
    if (coupon.startsAt != null && coupon.startsAt > nowMs) continue;
    if (coupon.endsAt != null && coupon.endsAt < nowMs) continue;
    if (!codeByPromotion.has(coupon.promotionId)) {
      codeByPromotion.set(coupon.promotionId, coupon.code.toUpperCase());
    }
  }

  const candidates = live
    .map((promotion) => ({ promotion, code: codeByPromotion.get(promotion.id) ?? null }))
    // A code-gated promotion with no live public code cannot be advertised.
    .filter((entry) => !entry.promotion.requiresCode || entry.code != null);

  const badgesFor = (subject: BadgeSubject): PromotionBadge[] => {
    const found: PromotionBadge[] = [];
    for (const { promotion, code } of candidates) {
      const specificity = specificityFor(promotion, subject);
      if (specificity == null) continue;
      found.push({
        promotionId: promotion.id,
        slug: promotion.slug,
        label: describeBadge(promotion),
        name: promotion.name,
        description: promotion.description,
        terms: describeTerms(promotion, nowMs, code ? [code] : []),
        code,
        specificity,
      });
    }
    // Narrowest offer first, and an automatic offer ahead of one that needs a
    // code typed in — that is the one a card should show if it can show one.
    return found.sort(
      (a, b) =>
        a.specificity - b.specificity || Number(a.code != null) - Number(b.code != null),
    );
  };

  return { badgesFor, badgeFor: (subject) => badgesFor(subject)[0] ?? null };
}
