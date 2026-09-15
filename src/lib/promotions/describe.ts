/**
 * Promotions, in English.
 *
 * One promotion is a header row plus a scatter of typed rule rows. Nobody —
 * not the shopper reading a badge, not Sal reading the admin table — should
 * ever have to reconstruct "buy 3 winter tires, get the 4th free" from
 * `buy_qty = 3, get_qty = 1, benefit_kind = free, apply_to = cheapest`. This
 * module does that once, and every surface reuses it.
 *
 * Two shapes come out of here:
 *
 *   describePromotion()          → a plain string, for admin tables, emails,
 *                                  aria-labels and the POS export.
 *   describePromotionSegments()  → the same sentence split into segments
 *                                  flagged `mono`, so the UI can set prices and
 *                                  part numbers in JetBrains Mono. House rule:
 *                                  money and SKUs are never set in Barlow.
 *
 * No database, no React, no engine import at runtime — safe in a client
 * component and safe in a plain node test.
 */

import { formatCents } from "@/lib/money";

import { mergeTierConditions, type PromotionDefinition, type PromotionTier, type TargetRule } from "./rules";
import type { AppliedDiscount } from "./engine";

export type DescriptionSegment = { text: string; mono: boolean };

export type DescribeOptions = {
  /**
   * Display names for selector values: brand slugs, category slugs and SKUs.
   * `{ "SVC-MOUNT-BALANCE": "mount and balance", torch: "Torch" }`. Anything
   * missing falls back to the raw value, and SKU-shaped values are rendered
   * in mono.
   */
  names?: Readonly<Record<string, string>>;
};

/* ────────────────────────────────────────────────────────────────────────────
   Dates. The shop is in Markham; every date a customer sees is Toronto time.
   ──────────────────────────────────────────────────────────────────────────*/

const shopDateFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Toronto",
  day: "numeric",
  month: "short",
  year: "numeric",
});

/** `1789045200000` → `"9 Sep 2026"`. */
export function formatShopDate(ms: number): string {
  if (!Number.isFinite(ms)) return "an unknown date";
  const parts = shopDateFormat.formatToParts(new Date(ms));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((candidate) => candidate.type === type)?.value ?? "";
  // en-CA abbreviates with a trailing period in some ICU builds ("Sep.").
  const month = part("month").replace(/\.$/, "");
  return `${part("day")} ${month} ${part("year")}`;
}

/* ────────────────────────────────────────────────────────────────────────────
   Segment plumbing
   ──────────────────────────────────────────────────────────────────────────*/

const text = (value: string): DescriptionSegment => ({ text: value, mono: false });
const mono = (value: string): DescriptionSegment => ({ text: value, mono: true });

/** Collapse segments back to a plain string. */
export function segmentsToString(segments: readonly DescriptionSegment[]): string {
  return segments
    .map((segment) => segment.text)
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

function join(...groups: (DescriptionSegment[] | DescriptionSegment | null)[]): DescriptionSegment[] {
  const out: DescriptionSegment[] = [];
  for (const group of groups) {
    if (group == null) continue;
    if (Array.isArray(group)) out.push(...group);
    else out.push(group);
  }
  return out;
}

/** A SKU is a part number: it belongs in mono, always. */
const SKU_SHAPED = /^[A-Z0-9]+(?:-[A-Z0-9]+)+$/;

/** `"torch"` → `"Torch"`. Brands are proper nouns; category slugs are not. */
function titleCase(value: string): string {
  return value.length === 0 ? value : value[0].toUpperCase() + value.slice(1);
}

function selectorSegments(
  values: readonly string[],
  options: DescribeOptions | undefined,
  transform: (value: string) => string = (value) => value,
): DescriptionSegment[] {
  const named = values.map((value) => {
    const display = options?.names?.[value] ?? transform(value);
    return SKU_SHAPED.test(display) ? mono(display) : text(display);
  });
  const out: DescriptionSegment[] = [];
  named.forEach((segment, index) => {
    if (index > 0) out.push(text(index === named.length - 1 ? " and " : ", "));
    out.push(segment);
  });
  return out;
}

/**
 * "Torch tires", "winter tires", "SVC-MOUNT-BALANCE", "items in your order".
 * Deliberately reads as a noun phrase so it can be dropped into a sentence.
 */
function targetPhrase(
  targets: readonly TargetRule[],
  options: DescribeOptions | undefined,
): DescriptionSegment[] {
  const meaningful = targets.filter((target) => target.selectorKind !== "any");
  if (meaningful.length === 0) return [text("your order")];

  const groups: DescriptionSegment[][] = meaningful.map((target) => {
    const negated = target.comparator === "not_in";
    const values = selectorSegments(
      target.values,
      options,
      target.selectorKind === "brand" ? titleCase : undefined,
    );
    switch (target.selectorKind) {
      case "brand":
        return join(negated ? text("any tire that is not ") : null, values, text(" tires"));
      case "category":
        return join(negated ? text("tires that are not ") : null, values, text(" tires"));
      case "kind":
        return [text(negated ? "anything that is not a tire" : pluralKind(target.values))];
      case "sku":
        return join(negated ? text("anything except ") : null, values);
      default:
        return [text("your order")];
    }
  });

  const out: DescriptionSegment[] = [];
  groups.forEach((group, index) => {
    if (index > 0) out.push(text(index === groups.length - 1 ? " and " : ", "));
    out.push(...group);
  });
  return out;
}

function pluralKind(values: readonly string[]): string {
  if (values.some((value) => value.toLowerCase() === "tire")) return "tires";
  if (values.some((value) => value.toLowerCase() === "service")) return "services";
  return "items";
}

/** "Buy 1 tires" is how software talks. Trim the trailing s when count is 1. */
function forCount(segments: readonly DescriptionSegment[], count: number): DescriptionSegment[] {
  if (count !== 1 || segments.length === 0) return [...segments];
  const out = segments.map((segment) => ({ ...segment }));
  const last = out[out.length - 1];
  if (!last.mono) last.text = last.text.replace(/(tire|service|item)s$/, "$1");
  return out;
}

function percentText(bps: number | null): string {
  if (bps == null) return "0%";
  const whole = bps / 100;
  return `${Number.isInteger(whole) ? whole : whole.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")}%`;
}

/* ────────────────────────────────────────────────────────────────────────────
   The sentence
   ──────────────────────────────────────────────────────────────────────────*/

/** One rung of a promotion, as a sentence. */
export function describeTier(
  tier: PromotionTier,
  options?: DescribeOptions,
): DescriptionSegment[] {
  const condition = mergeTierConditions(tier);
  const benefit = tier.benefits[0];
  if (!benefit) return [text("No benefit configured.")];

  const what = targetPhrase(tier.targets, options);
  const cap =
    benefit.maxDiscountCents != null
      ? join(text(", up to "), mono(formatCents(benefit.maxDiscountCents)), text(" off"))
      : [];

  // Buy X get Y.
  if (condition.buyQty != null) {
    const getQty = benefit.getQty ?? 1;
    const reward =
      benefit.kind === "percent"
        ? join(text(` at ${percentText(benefit.percentBps)} off`))
        : [text(" free")];
    return join(
      text(`Buy ${condition.buyQty} `),
      forCount(what, condition.buyQty),
      text(`, get ${getQty}`),
      reward,
      text("."),
    );
  }

  // A set price for a combination.
  if (benefit.kind === "fixed_price") {
    const components: DescriptionSegment[] = [];
    tier.targets.forEach((target, index) => {
      if (index > 0) components.push(text(index === tier.targets.length - 1 ? " plus " : ", "));
      const qty = target.minQty ?? 1;
      components.push(text(`${qty} `));
      components.push(...forCount(targetPhrase([target], options), qty));
    });
    return join(
      components.length > 0 ? components : what,
      text(" for "),
      mono(formatCents(benefit.fixedPriceCents ?? 0)),
      text("."),
    );
  }

  // A named service, free.
  if (benefit.kind === "free_service") {
    const service = selectorSegments([benefit.freeSku ?? ""], options);
    const qty = benefit.getQty ?? 1;
    const upTo = qty > 1 ? ` on up to ${qty} tires` : "";
    if (condition.minSubtotalCents != null) {
      return join(
        text("Spend "),
        mono(formatCents(condition.minSubtotalCents)),
        text(" and "),
        service,
        text(` is free${upTo}.`),
      );
    }
    return join(text("Get "), service, text(` free${upTo}.`));
  }

  // Percent or amount off.
  const amountPhrase: DescriptionSegment[] =
    benefit.kind === "percent"
      ? [text(percentText(benefit.percentBps))]
      : benefit.kind === "amount"
        ? [mono(formatCents(benefit.amountCents ?? 0))]
        : [text("100%")];

  const qualifier: DescriptionSegment[] = [];
  if (condition.minQty != null && condition.maxQty != null) {
    qualifier.push(text(` when you buy ${condition.minQty} to ${condition.maxQty}`));
  } else if (condition.minQty != null) {
    qualifier.push(text(` when you buy ${condition.minQty} or more`));
  }

  // "$25.00 off orders over $150.00" beats "off your order on orders over".
  const orderWide = tier.targets.every((target) => target.selectorKind === "any");
  if (orderWide && condition.minSubtotalCents != null) {
    return join(
      amountPhrase,
      text(" off orders over "),
      mono(formatCents(condition.minSubtotalCents)),
      qualifier,
      cap,
      text("."),
    );
  }
  if (condition.minSubtotalCents != null) {
    qualifier.push(text(" on orders over "), mono(formatCents(condition.minSubtotalCents)));
  }

  const where =
    benefit.applyTo === "cheapest"
      ? join(text(" the cheapest "), what)
      : benefit.applyTo === "most_expensive"
        ? join(text(" the most expensive "), what)
        : join(text(" "), what);

  return join(amountPhrase, text(" off"), where, qualifier, cap, text("."));
}

/** The whole promotion, richest rung first, as segments. */
export function describePromotionSegments(
  promotion: PromotionDefinition,
  options?: DescribeOptions,
): DescriptionSegment[] {
  const rungs = [...promotion.tiers]
    .sort((a, b) => a.tier - b.tier)
    .filter((tier) => tier.benefits.length > 0);
  if (rungs.length === 0) return [text(promotion.name)];

  const out: DescriptionSegment[] = [];
  rungs.forEach((tier, index) => {
    if (index > 0) out.push(text(" "));
    out.push(...describeTier(tier, options));
  });
  return out;
}

/** The whole promotion as one plain sentence. */
export function describePromotion(promotion: PromotionDefinition, options?: DescribeOptions): string {
  return segmentsToString(describePromotionSegments(promotion, options));
}

/* ────────────────────────────────────────────────────────────────────────────
   Badges, windows, terms
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * The short merchandising label — "SAVE $80 ON 4". Uses the curated
 * `badgeLabel` when the client has written one, and derives a terse one when
 * they have not.
 */
export function describeBadge(promotion: PromotionDefinition): string {
  if (promotion.badgeLabel && promotion.badgeLabel.trim() !== "") return promotion.badgeLabel.trim();

  const tier = promotion.tiers[0];
  const benefit = tier?.benefits[0];
  if (!benefit) return promotion.name.toUpperCase();

  const condition = tier ? mergeTierConditions(tier) : null;
  if (condition?.buyQty != null) {
    const getQty = benefit.getQty ?? 1;
    return benefit.kind === "percent"
      ? `BUY ${condition.buyQty} GET ${getQty} AT ${percentText(benefit.percentBps).toUpperCase()}`
      : `BUY ${condition.buyQty} GET ${getQty} FREE`;
  }
  switch (benefit.kind) {
    case "percent":
      return `${percentText(benefit.percentBps)} OFF`.toUpperCase();
    case "amount":
      return `${formatCents(benefit.amountCents ?? 0)} OFF`;
    case "fixed_price":
      return `SET PRICE ${formatCents(benefit.fixedPriceCents ?? 0)}`;
    case "free":
      return "FREE";
    case "free_service":
      return "FREE SERVICE";
  }
}

/** Who the offer is for, or null when it is open to everyone. */
export function describeAudience(promotion: PromotionDefinition): string | null {
  switch (promotion.audience) {
    case "first_order":
      return "First order only";
    case "returning":
      return "Returning customers";
    case "trade":
      return "Trade accounts";
    case "all":
      return null;
  }
}

export type PromotionWindowState = "scheduled" | "live" | "ended" | "paused" | "archived";

export function promotionWindowState(promotion: PromotionDefinition, nowMs: number): PromotionWindowState {
  if (promotion.status === "archived") return "archived";
  if (promotion.status === "paused") return "paused";
  if (promotion.startsAt != null && nowMs < promotion.startsAt) return "scheduled";
  if (promotion.endsAt != null && nowMs > promotion.endsAt) return "ended";
  return "live";
}

/** "Runs to 15 Oct 2026", "Starts 8 Nov 2026", "Ended 8 May 2026", "Always on". */
export function describeWindow(promotion: PromotionDefinition, nowMs: number): string {
  switch (promotionWindowState(promotion, nowMs)) {
    case "archived":
      return "Archived";
    case "paused":
      return "Paused";
    case "scheduled":
      return `Starts ${formatShopDate(promotion.startsAt ?? nowMs)}`;
    case "ended":
      return `Ended ${formatShopDate(promotion.endsAt ?? nowMs)}`;
    case "live":
      return promotion.endsAt == null ? "Always on" : `Runs to ${formatShopDate(promotion.endsAt)}`;
  }
}

/**
 * The fine print, as bullets: audience, code requirement, caps, window, and
 * whatever the client typed into `terms_text`.
 */
export function describeTerms(
  promotion: PromotionDefinition,
  nowMs: number,
  codes: readonly string[] = [],
): string[] {
  const terms: string[] = [];

  if (promotion.requiresCode) {
    terms.push(
      codes.length > 0
        ? `Use code ${codes.join(" or ")} at checkout.`
        : "Requires a promotion code at checkout.",
    );
  }
  const audience = describeAudience(promotion);
  if (audience) terms.push(`${audience}.`);

  if (promotion.perCustomerLimit != null) {
    terms.push(
      promotion.perCustomerLimit === 1
        ? "One per customer."
        : `Limit ${promotion.perCustomerLimit} per customer.`,
    );
  }
  if (promotion.usageLimit != null) {
    const left = Math.max(0, promotion.usageLimit - promotion.usageCount);
    terms.push(left === 0 ? "Fully redeemed." : `Limited to ${promotion.usageLimit} redemptions.`);
  }
  if (promotion.exclusive) terms.push("Cannot be combined with other offers.");
  else if (!promotion.stackable) terms.push("Does not combine with offers of lower priority.");

  terms.push(describeWindow(promotion, nowMs) + ".");
  if (promotion.termsText && promotion.termsText.trim() !== "") terms.push(promotion.termsText.trim());

  return terms;
}

/* ────────────────────────────────────────────────────────────────────────────
   Applied discounts, for the cart and the invoice
   ──────────────────────────────────────────────────────────────────────────*/

/** `"TORCH15 — 15% off Torch tires: -$131.97"`. */
export function describeAppliedDiscount(discount: AppliedDiscount): string {
  return `${discount.label}: -${formatCents(discount.amountCents)}`;
}

/** The same, as segments, so the money can be set in mono. */
export function describeAppliedDiscountSegments(discount: AppliedDiscount): DescriptionSegment[] {
  return [text(`${discount.label}: `), mono(`-${formatCents(discount.amountCents)}`)];
}
