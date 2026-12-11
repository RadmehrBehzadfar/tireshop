/**
 * Promotion rule types and their zod schemas.
 *
 * A promotion is a header row plus typed `promotion_rules` rows — see
 * src/db/README.md. This module is the boundary that turns those loose,
 * heavily-nullable rows into a `PromotionDefinition`: a normalised, validated
 * shape the evaluator can walk without a null check on every field.
 *
 * Nothing here touches the database or the DOM. It imports the schema's enum
 * unions as *types only*, so this file (and `describe.ts`, which builds on it)
 * can be pulled into a client bundle or a plain `node --test` run without
 * dragging drizzle or a database driver along.
 */

import { z } from "zod";

import type {
  BenefitApplyTo,
  BenefitKind,
  PromotionAudience,
  PromotionStatus,
  PromotionType,
  RuleScope,
  RuleType,
} from "@/db/enums";

/* ────────────────────────────────────────────────────────────────────────────
   Enumerations. Declared locally and `satisfies`-checked against the schema's
   unions, so a rename upstream is a compile error here rather than a silent
   mismatch at runtime.
   ──────────────────────────────────────────────────────────────────────────*/

export const PROMOTION_TYPE_VALUES = [
  "percent_off",
  "amount_off",
  "bogo",
  "quantity_tier",
  "bundle",
  "threshold_reward",
] as const satisfies readonly PromotionType[];

export const PROMOTION_STATUS_VALUES = [
  "active",
  "paused",
  "archived",
] as const satisfies readonly PromotionStatus[];

export const PROMOTION_AUDIENCE_VALUES = [
  "all",
  "first_order",
  "returning",
  "trade",
] as const satisfies readonly PromotionAudience[];

export const RULE_TYPE_VALUES = ["target", "condition", "benefit"] as const satisfies readonly RuleType[];

export const RULE_SCOPE_VALUES = [
  "order",
  "category",
  "brand",
  "product",
  "kind",
] as const satisfies readonly RuleScope[];

export const BENEFIT_KIND_VALUES = [
  "percent",
  "amount",
  "fixed_price",
  "free",
  "free_service",
] as const satisfies readonly BenefitKind[];

export const BENEFIT_APPLY_TO_VALUES = [
  "each",
  "cheapest",
  "most_expensive",
  "order",
] as const satisfies readonly BenefitApplyTo[];

/** What field on a cart line a target rule compares against. */
export const SELECTOR_KIND_VALUES = ["sku", "brand", "category", "kind", "any"] as const;
export type SelectorKind = (typeof SELECTOR_KIND_VALUES)[number];

export const COMPARATOR_VALUES = ["eq", "in", "not_in"] as const;
export type Comparator = (typeof COMPARATOR_VALUES)[number];

/* ────────────────────────────────────────────────────────────────────────────
   Raw row schemas — what comes back from drizzle or from raw SQL
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Booleans arrive in three shapes: a real boolean from a Postgres column, 0/1
 * from rows written before the move off SQLite (and from any JSON snapshot of
 * them), and "on" from an admin form. Accept all three at the edge rather
 * than three times further in.
 */
const boolish = z
  .union([z.boolean(), z.number(), z.string(), z.null(), z.undefined()])
  .transform((value) => {
    if (typeof value === "string") return value !== "" && value !== "0" && value !== "false";
    return Boolean(value);
  });

const nullableInt = z.number().int().nullable().optional().transform((value) => value ?? null);
const nullableText = z.string().nullable().optional().transform((value) => value ?? null);

/** A `promotions` row, before its rules are attached. */
export const promotionHeaderRowSchema = z.object({
  id: z.number().int(),
  slug: z.string().min(1),
  name: z.string().min(1),
  description: nullableText,
  type: z.enum(PROMOTION_TYPE_VALUES),
  requiresCode: boolish,
  stackable: boolish,
  exclusive: boolish,
  priority: z.number().int(),
  startsAt: nullableInt,
  endsAt: nullableInt,
  status: z.enum(PROMOTION_STATUS_VALUES),
  audience: z.enum(PROMOTION_AUDIENCE_VALUES),
  usageLimit: nullableInt,
  perCustomerLimit: nullableInt,
  usageCount: z.number().int().nonnegative(),
  badgeLabel: nullableText,
  termsText: nullableText,
});

export type PromotionHeaderRow = z.infer<typeof promotionHeaderRowSchema>;

/** A `promotion_rules` row. Which columns matter depends on `ruleType`. */
export const promotionRuleRowSchema = z.object({
  id: z.number().int(),
  promotionId: z.number().int(),
  ruleType: z.enum(RULE_TYPE_VALUES),
  tier: z.number().int().default(0),
  sortOrder: z.number().int().default(0),

  scope: z.enum(RULE_SCOPE_VALUES).nullable().optional().transform((v) => v ?? null),
  selectorKind: z.enum(SELECTOR_KIND_VALUES).nullable().optional().transform((v) => v ?? null),
  selectorValue: nullableText,
  comparator: z.enum(COMPARATOR_VALUES).nullable().optional().transform((v) => v ?? null),

  minQty: nullableInt,
  maxQty: nullableInt,
  minSubtotalCents: nullableInt,
  buyQty: nullableInt,

  benefitKind: z.enum(BENEFIT_KIND_VALUES).nullable().optional().transform((v) => v ?? null),
  percentBps: nullableInt,
  amountCents: nullableInt,
  fixedPriceCents: nullableInt,
  getQty: nullableInt,
  freeSku: nullableText,
  applyTo: z.enum(BENEFIT_APPLY_TO_VALUES).nullable().optional().transform((v) => v ?? null),
  maxDiscountCents: nullableInt,

  notes: nullableText,
});

export type PromotionRuleRow = z.infer<typeof promotionRuleRowSchema>;

/* ────────────────────────────────────────────────────────────────────────────
   Normalised definition — what the evaluator actually walks
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Which cart lines a promotion looks at. `values` is already parsed out of
 * `selectorValue` (a bare string for `eq`, a JSON array for `in`/`not_in`).
 * `minQty` on a *target* is a component quantity — a bundle's "four winter
 * tires **and** four mount-and-balances" is two targets, each with its own
 * minimum.
 */
export type TargetRule = {
  id: number;
  scope: RuleScope;
  selectorKind: SelectorKind;
  comparator: Comparator;
  values: string[];
  minQty: number | null;
  sortOrder: number;
};

/** What has to be true of the targeted lines before the benefit fires. */
export type ConditionRule = {
  id: number;
  minQty: number | null;
  maxQty: number | null;
  minSubtotalCents: number | null;
  /** BOGO: how many units are bought at full price per group. */
  buyQty: number | null;
  sortOrder: number;
};

/** What the shopper gets. Percentages are integer basis points: 1500 = 15%. */
export type BenefitRule = {
  id: number;
  kind: BenefitKind;
  percentBps: number | null;
  amountCents: number | null;
  fixedPriceCents: number | null;
  /** BOGO / threshold reward: how many units the benefit covers per group. */
  getQty: number | null;
  freeSku: string | null;
  applyTo: BenefitApplyTo;
  maxDiscountCents: number | null;
  sortOrder: number;
};

/**
 * One rung of a ladder ("4 tires save $80, 6 save $150"). Rules sharing a
 * `tier` are one rung; `tier = 0` means the promotion is not a ladder.
 */
export type PromotionTier = {
  tier: number;
  targets: TargetRule[];
  conditions: ConditionRule[];
  benefits: BenefitRule[];
};

export type PromotionDefinition = {
  id: number;
  slug: string;
  name: string;
  description: string | null;
  type: PromotionType;
  requiresCode: boolean;
  stackable: boolean;
  exclusive: boolean;
  priority: number;
  startsAt: number | null;
  endsAt: number | null;
  status: PromotionStatus;
  audience: PromotionAudience;
  usageLimit: number | null;
  perCustomerLimit: number | null;
  usageCount: number;
  badgeLabel: string | null;
  termsText: string | null;
  /** Richest rung first, so the evaluator takes the first one that qualifies. */
  tiers: PromotionTier[];
};

/** A `coupons` row, normalised. Codes are always compared uppercase. */
export type CouponDefinition = {
  id: number;
  code: string;
  promotionId: number;
  usageLimit: number | null;
  perCustomerLimit: number | null;
  usageCount: number;
  active: boolean;
  startsAt: number | null;
  endsAt: number | null;
  restrictedToUserId: number | null;
};

export const couponRowSchema = z.object({
  id: z.number().int(),
  code: z.string().min(1),
  promotionId: z.number().int(),
  usageLimit: nullableInt,
  perCustomerLimit: nullableInt,
  usageCount: z.number().int().nonnegative(),
  active: boolish,
  startsAt: nullableInt,
  endsAt: nullableInt,
  restrictedToUserId: nullableInt,
});

export function normaliseCouponRow(row: unknown): CouponDefinition {
  const parsed = couponRowSchema.parse(row);
  return { ...parsed, code: normaliseCode(parsed.code) };
}

/** Trim, strip inner whitespace, uppercase. `" torch15 "` → `"TORCH15"`. */
export function normaliseCode(code: string): string {
  return code.trim().replace(/\s+/g, "").toUpperCase();
}

/* ────────────────────────────────────────────────────────────────────────────
   Normalisation
   ──────────────────────────────────────────────────────────────────────────*/

/** `"winter"` → `["winter"]`, `'["winter","all-weather"]'` → both. */
export function parseSelectorValues(raw: string | null): string[] {
  if (raw == null) return [];
  const trimmed = raw.trim();
  if (trimmed === "") return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.filter((v): v is string => typeof v === "string").map((v) => v.trim());
      }
    } catch {
      // Fall through: a value that merely starts with "[" is still a literal.
    }
  }
  return [trimmed];
}

function toTarget(row: PromotionRuleRow): TargetRule {
  const values = parseSelectorValues(row.selectorValue);
  // A rule with no selector, or an explicit "order" scope, matches everything.
  const selectorKind: SelectorKind =
    row.selectorKind ?? (row.scope === "order" || values.length === 0 ? "any" : "sku");
  return {
    id: row.id,
    scope: row.scope ?? (selectorKind === "any" ? "order" : "product"),
    selectorKind,
    comparator: row.comparator ?? (values.length > 1 ? "in" : "eq"),
    values,
    minQty: row.minQty,
    sortOrder: row.sortOrder,
  };
}

function toCondition(row: PromotionRuleRow): ConditionRule {
  return {
    id: row.id,
    minQty: row.minQty,
    maxQty: row.maxQty,
    minSubtotalCents: row.minSubtotalCents,
    buyQty: row.buyQty,
    sortOrder: row.sortOrder,
  };
}

function toBenefit(row: PromotionRuleRow): BenefitRule {
  if (row.benefitKind == null) {
    throw new Error(`promotion_rules.id ${row.id} is a benefit with no benefit_kind`);
  }
  return {
    id: row.id,
    kind: row.benefitKind,
    percentBps: row.percentBps,
    amountCents: row.amountCents,
    fixedPriceCents: row.fixedPriceCents,
    getQty: row.getQty,
    freeSku: row.freeSku,
    applyTo: row.applyTo ?? "each",
    maxDiscountCents: row.maxDiscountCents,
    sortOrder: row.sortOrder,
  };
}

const bySortOrder = <T extends { sortOrder: number; id: number }>(a: T, b: T) =>
  a.sortOrder - b.sortOrder || a.id - b.id;

/**
 * Header + rule rows → a validated `PromotionDefinition`.
 *
 * Throws on malformed data. A promotion is configuration, not user input: a
 * benefit row with no `benefit_kind` is a bug in the admin screen, and failing
 * loudly at load beats quietly not discounting someone's order.
 */
export function buildPromotionDefinition(header: unknown, ruleRows: readonly unknown[]): PromotionDefinition {
  const promo = promotionHeaderRowSchema.parse(header);
  const rules = ruleRows.map((row) => promotionRuleRowSchema.parse(row));

  const tierNumbers = [...new Set(rules.map((r) => r.tier))].sort((a, b) => b - a);
  const tiers: PromotionTier[] = tierNumbers.map((tier) => {
    const inTier = rules.filter((r) => r.tier === tier);
    return {
      tier,
      targets: inTier.filter((r) => r.ruleType === "target").map(toTarget).sort(bySortOrder),
      conditions: inTier.filter((r) => r.ruleType === "condition").map(toCondition).sort(bySortOrder),
      benefits: inTier.filter((r) => r.ruleType === "benefit").map(toBenefit).sort(bySortOrder),
    };
  });

  // A promotion with no rules at all can never discount anything; one with no
  // *target* targets the whole order, which is legitimate.
  const usable = tiers.filter((t) => t.benefits.length > 0);

  return {
    ...promo,
    tiers: usable.length > 0 ? usable : [{ tier: 0, targets: [], conditions: [], benefits: [] }],
  };
}

/** Non-throwing variant for admin screens that want to show the error. */
export function safeBuildPromotionDefinition(
  header: unknown,
  ruleRows: readonly unknown[],
): { ok: true; value: PromotionDefinition } | { ok: false; error: string } {
  try {
    return { ok: true, value: buildPromotionDefinition(header, ruleRows) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/* ────────────────────────────────────────────────────────────────────────────
   Matching
   ──────────────────────────────────────────────────────────────────────────*/

/** The subset of a cart line a target rule can compare against. */
export type TargetableLine = {
  sku: string;
  brand: string;
  category: string;
  kind: string;
};

function fieldFor(selectorKind: SelectorKind, line: TargetableLine): string {
  switch (selectorKind) {
    case "sku":
      return line.sku;
    case "brand":
      return line.brand;
    case "category":
      return line.category;
    case "kind":
      return line.kind;
    case "any":
      return "";
  }
}

/** Case-insensitive: slugs and SKUs are compared, not displayed. */
export function targetMatches(target: TargetRule, line: TargetableLine): boolean {
  if (target.selectorKind === "any") return true;
  const field = fieldFor(target.selectorKind, line).trim().toLowerCase();
  const hit = target.values.some((value) => value.trim().toLowerCase() === field);
  return target.comparator === "not_in" ? !hit : hit;
}

/**
 * Every condition row in a tier, folded into one. A tier can carry more than
 * one condition row and all of them must hold, so the fold takes the strictest
 * value of each: the largest minimum, the smallest maximum.
 */
export function mergeTierConditions(tier: PromotionTier): ConditionRule {
  const merged: ConditionRule = {
    id: 0,
    minQty: null,
    maxQty: null,
    minSubtotalCents: null,
    buyQty: null,
    sortOrder: 0,
  };
  for (const condition of tier.conditions) {
    if (condition.minQty != null) merged.minQty = Math.max(merged.minQty ?? 0, condition.minQty);
    if (condition.maxQty != null) {
      merged.maxQty = merged.maxQty == null ? condition.maxQty : Math.min(merged.maxQty, condition.maxQty);
    }
    if (condition.minSubtotalCents != null) {
      merged.minSubtotalCents = Math.max(merged.minSubtotalCents ?? 0, condition.minSubtotalCents);
    }
    if (condition.buyQty != null) merged.buyQty ??= condition.buyQty;
  }
  return merged;
}

/** True when every target in the tier matches everything (an order-wide rule). */
export function tierIsOrderWide(tier: PromotionTier): boolean {
  return tier.targets.length === 0 || tier.targets.every((t) => t.selectorKind === "any");
}

/** A line is in scope when any target matches it. No targets = the whole order. */
export function lineInScope(tier: PromotionTier, line: TargetableLine): boolean {
  if (tier.targets.length === 0) return true;
  return tier.targets.some((target) => targetMatches(target, line));
}
