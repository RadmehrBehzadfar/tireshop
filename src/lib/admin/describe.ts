/**
 * Promotions, in English.
 *
 * A discount engine is only trustworthy if the person configuring it can read
 * back what they just built without knowing what a `promotion_rules` row is.
 * Everything here turns the flat `PromotionDraft` the form edits into (a) the
 * typed rule rows the engine evaluates and (b) a plain sentence the owner can
 * check against what they meant. The form renders that sentence live, as they
 * type, from the same draft the save button will persist — so the preview
 * cannot drift from the thing that gets stored.
 *
 * This module is pure. No database, no session, no clock beyond what is passed
 * in, so it runs unchanged on the server for the promotions list and in the
 * browser for the live preview.
 */

import type {
  BenefitApplyTo,
  BenefitKind,
  Promotion,
  PromotionRule,
  PromotionType,
  RuleScope,
} from "@/db";
import { formatCents } from "@/lib/money";
import type { PromotionDraft } from "./types";

/* ────────────────────────────────────────────────────────────────────────────
   Labels
   ──────────────────────────────────────────────────────────────────────────*/

export const PROMOTION_TYPE_LABELS: Record<PromotionType, string> = {
  percent_off: "Percentage off",
  amount_off: "Amount off",
  bogo: "Buy X, get Y",
  quantity_tier: "Quantity tier",
  bundle: "Bundle price",
  threshold_reward: "Spend and unlock",
};

export const PROMOTION_TYPE_BLURBS: Record<PromotionType, string> = {
  percent_off: "N% off a product, a brand, a category or the whole order.",
  amount_off: "A flat dollar amount off a product, a brand, a category or the order.",
  bogo: "Buy a number at full price, the next ones come off — half price, or free.",
  quantity_tier: "Buy four, save $80. Buy six, save $150. The tire trade's core offer.",
  bundle: "A set price for a combination — four winter tires and the install for $899.",
  threshold_reward: "Spend over an amount and something is handed over free.",
};

export const AUDIENCE_LABELS = {
  all: "every shopper",
  first_order: "first-time customers",
  returning: "returning customers",
  trade: "trade accounts",
} as const;

const CATEGORY_LABELS: Record<string, string> = {
  winter: "winter tires",
  "all-season": "all-season tires",
  "all-weather": "all-weather tires",
  performance: "performance tires",
  "all-terrain": "all-terrain tires",
  "highway-lt": "highway LT tires",
  storage: "storage services",
  install: "installation services",
  labour: "shop labour",
};

const APPLY_TO_PHRASES: Record<BenefitApplyTo, string> = {
  each: "every qualifying line",
  cheapest: "the cheapest qualifying line",
  most_expensive: "the most expensive qualifying line",
  order: "the order total",
};

/** Names for the ids a rule stores, so the sentence reads "Torch", not "torch". */
export type DescribeLookup = {
  brandNames?: Record<string, string>;
  productNames?: Record<string, string>;
};

/* ────────────────────────────────────────────────────────────────────────────
   Drafts
   ──────────────────────────────────────────────────────────────────────────*/

export function emptyDraft(): PromotionDraft {
  return {
    name: "",
    slug: "",
    description: "",
    type: "percent_off",
    status: "active",
    audience: "all",
    priority: 100,
    stackable: true,
    exclusive: false,
    requiresCode: false,
    couponCode: "",
    couponUsageLimit: null,
    couponPerCustomerLimit: null,
    usageLimit: null,
    perCustomerLimit: null,
    startsOn: "",
    endsOn: "",
    badgeLabel: "",
    termsText: "",
    targetScope: "kind",
    targetValue: "tire",
    minQty: null,
    maxQty: null,
    minSubtotalCents: null,
    buyQty: null,
    benefitKind: "percent",
    percentBps: 1000,
    amountCents: null,
    fixedPriceCents: null,
    getQty: null,
    freeSku: "",
    applyTo: "each",
    maxDiscountCents: null,
    tier2Enabled: false,
    tier2MinQty: null,
    tier2AmountCents: null,
    bundleSku: "",
    bundleMinQty: null,
  };
}

/**
 * The shape a mechanic is normally built in. Applied when the owner switches
 * type in the form, so the fields that matter are already sensible and the ones
 * that do not are cleared instead of lingering as invisible state.
 */
export function defaultsForType(type: PromotionType): Partial<PromotionDraft> {
  switch (type) {
    case "percent_off":
      return {
        benefitKind: "percent",
        percentBps: 1000,
        amountCents: null,
        fixedPriceCents: null,
        applyTo: "each",
        buyQty: null,
        getQty: null,
        tier2Enabled: false,
      };
    case "amount_off":
      return {
        benefitKind: "amount",
        amountCents: 2500,
        percentBps: null,
        fixedPriceCents: null,
        targetScope: "order",
        targetValue: "",
        applyTo: "order",
        buyQty: null,
        getQty: null,
        tier2Enabled: false,
      };
    case "bogo":
      return {
        benefitKind: "percent",
        percentBps: 5000,
        amountCents: null,
        fixedPriceCents: null,
        targetScope: "kind",
        targetValue: "tire",
        buyQty: 1,
        minQty: 2,
        getQty: 1,
        applyTo: "cheapest",
        tier2Enabled: false,
      };
    case "quantity_tier":
      return {
        benefitKind: "amount",
        amountCents: 8000,
        percentBps: null,
        fixedPriceCents: null,
        targetScope: "kind",
        targetValue: "tire",
        minQty: 4,
        maxQty: null,
        buyQty: null,
        getQty: null,
        applyTo: "order",
        tier2Enabled: true,
        tier2MinQty: 6,
        tier2AmountCents: 15000,
      };
    case "bundle":
      return {
        benefitKind: "fixed_price",
        fixedPriceCents: 89900,
        percentBps: null,
        amountCents: null,
        targetScope: "category",
        targetValue: "winter",
        minQty: 4,
        buyQty: null,
        getQty: null,
        applyTo: "order",
        bundleSku: "SVC-MOUNT-BALANCE",
        bundleMinQty: 4,
        tier2Enabled: false,
      };
    case "threshold_reward":
      return {
        benefitKind: "free_service",
        percentBps: null,
        amountCents: null,
        fixedPriceCents: null,
        targetScope: "order",
        targetValue: "",
        minSubtotalCents: 60000,
        minQty: null,
        buyQty: null,
        getQty: 4,
        freeSku: "SVC-MOUNT-BALANCE",
        applyTo: "each",
        tier2Enabled: false,
      };
  }
}

const SELECTOR_KINDS: Record<RuleScope, string> = {
  order: "any",
  category: "category",
  brand: "brand",
  product: "sku",
  kind: "kind",
};

/** A rule row ready for insert. `promotionId` is supplied by the caller. */
export type DraftRule = {
  ruleType: "target" | "condition" | "benefit";
  tier: number;
  sortOrder: number;
  scope: string | null;
  selectorKind: string | null;
  selectorValue: string | null;
  comparator: string;
  minQty: number | null;
  maxQty: number | null;
  minSubtotalCents: number | null;
  buyQty: number | null;
  benefitKind: string | null;
  percentBps: number | null;
  amountCents: number | null;
  fixedPriceCents: number | null;
  getQty: number | null;
  freeSku: string | null;
  applyTo: string | null;
  maxDiscountCents: number | null;
};

function blankRule(
  ruleType: DraftRule["ruleType"],
  tier: number,
  sortOrder: number,
): DraftRule {
  return {
    ruleType,
    tier,
    sortOrder,
    scope: null,
    selectorKind: null,
    selectorValue: null,
    comparator: "eq",
    minQty: null,
    maxQty: null,
    minSubtotalCents: null,
    buyQty: null,
    benefitKind: null,
    percentBps: null,
    amountCents: null,
    fixedPriceCents: null,
    getQty: null,
    freeSku: null,
    applyTo: null,
    maxDiscountCents: null,
  };
}

function targetRule(draft: PromotionDraft, tier: number, sortOrder: number): DraftRule {
  const rule = blankRule("target", tier, sortOrder);
  rule.scope = draft.targetScope;
  rule.selectorKind = SELECTOR_KINDS[draft.targetScope];
  rule.selectorValue = draft.targetScope === "order" ? null : draft.targetValue || null;
  rule.applyTo = "each";
  return rule;
}

/**
 * The draft, expanded into the typed rows the engine reads.
 *
 * Every mechanic comes out as the same three-part sentence — what to look at,
 * what has to be true, what the shopper gets — which is exactly why the schema
 * models it that way. Quantity ladders repeat the triple once per rung, tagged
 * with `tier`; bundles carry a second target row for the service half.
 */
export function draftToRules(draft: PromotionDraft): DraftRule[] {
  const rules: DraftRule[] = [];
  const laddered = draft.type === "quantity_tier" && draft.tier2Enabled;
  const tier = laddered ? 1 : 0;
  let sortOrder = 0;

  rules.push(targetRule(draft, tier, sortOrder++));

  if (draft.type === "bundle" && draft.bundleSku.trim()) {
    const second = blankRule("target", tier, sortOrder++);
    second.scope = "product";
    second.selectorKind = "sku";
    second.selectorValue = draft.bundleSku.trim().toUpperCase();
    second.minQty = draft.bundleMinQty;
    second.applyTo = "each";
    rules.push(second);
  }

  // Rung one caps itself just below rung two, so a basket of six is discounted
  // once at the higher rate rather than qualifying for both.
  const tier1MaxQty =
    laddered && draft.maxQty == null && draft.tier2MinQty != null
      ? draft.tier2MinQty - 1
      : draft.maxQty;

  const hasCondition =
    draft.minQty != null ||
    tier1MaxQty != null ||
    draft.minSubtotalCents != null ||
    draft.buyQty != null;

  if (hasCondition) {
    const condition = blankRule("condition", tier, sortOrder++);
    condition.minQty = draft.minQty;
    condition.maxQty = tier1MaxQty;
    condition.minSubtotalCents = draft.minSubtotalCents;
    condition.buyQty = draft.buyQty;
    rules.push(condition);
  }

  const benefit = blankRule("benefit", tier, sortOrder++);
  benefit.benefitKind = draft.benefitKind;
  benefit.percentBps = draft.benefitKind === "percent" ? draft.percentBps : null;
  benefit.amountCents = draft.benefitKind === "amount" ? draft.amountCents : null;
  benefit.fixedPriceCents =
    draft.benefitKind === "fixed_price" ? draft.fixedPriceCents : null;
  benefit.getQty = draft.getQty;
  benefit.freeSku =
    draft.benefitKind === "free_service" ? draft.freeSku.trim().toUpperCase() || null : null;
  benefit.applyTo = draft.applyTo;
  benefit.maxDiscountCents = draft.maxDiscountCents;
  rules.push(benefit);

  if (laddered) {
    const secondTarget = targetRule(draft, 2, sortOrder++);
    rules.push(secondTarget);

    const secondCondition = blankRule("condition", 2, sortOrder++);
    secondCondition.minQty = draft.tier2MinQty;
    rules.push(secondCondition);

    const secondBenefit = blankRule("benefit", 2, sortOrder++);
    secondBenefit.benefitKind = "amount";
    secondBenefit.amountCents = draft.tier2AmountCents;
    secondBenefit.applyTo = draft.applyTo;
    secondBenefit.maxDiscountCents = draft.maxDiscountCents;
    rules.push(secondBenefit);
  }

  return rules;
}

/** Read a stored promotion back into the form's shape. */
export function promotionToDraft(
  promotion: Promotion,
  rules: PromotionRule[],
  coupon: { code: string; usageLimit: number | null; perCustomerLimit: number | null } | null,
  toDateInput: (ms: number | null) => string,
): PromotionDraft {
  const draft = emptyDraft();

  draft.name = promotion.name;
  draft.slug = promotion.slug;
  draft.description = promotion.description ?? "";
  draft.type = promotion.type as PromotionType;
  draft.status = promotion.status as PromotionDraft["status"];
  draft.audience = promotion.audience as PromotionDraft["audience"];
  draft.priority = promotion.priority;
  draft.stackable = promotion.stackable;
  draft.exclusive = promotion.exclusive;
  draft.requiresCode = promotion.requiresCode;
  draft.usageLimit = promotion.usageLimit;
  draft.perCustomerLimit = promotion.perCustomerLimit;
  draft.startsOn = toDateInput(promotion.startsAt);
  draft.endsOn = toDateInput(promotion.endsAt);
  draft.badgeLabel = promotion.badgeLabel ?? "";
  draft.termsText = promotion.termsText ?? "";

  if (coupon) {
    draft.couponCode = coupon.code;
    draft.couponUsageLimit = coupon.usageLimit;
    draft.couponPerCustomerLimit = coupon.perCustomerLimit;
  }

  const ordered = [...rules].sort(
    (a, b) => a.tier - b.tier || a.sortOrder - b.sortOrder || a.id - b.id,
  );
  const baseTier = ordered.length > 0 ? ordered[0].tier : 0;
  const first = ordered.filter((rule) => rule.tier === baseTier);
  const second = ordered.filter((rule) => rule.tier > baseTier);

  const targets = first.filter((rule) => rule.ruleType === "target");
  if (targets.length > 0) {
    draft.targetScope = (targets[0].scope ?? "order") as RuleScope;
    draft.targetValue = targets[0].selectorValue ?? "";
  }
  if (targets.length > 1) {
    draft.bundleSku = targets[1].selectorValue ?? "";
    draft.bundleMinQty = targets[1].minQty;
  }

  const condition = first.find((rule) => rule.ruleType === "condition");
  if (condition) {
    draft.minQty = condition.minQty;
    draft.maxQty = condition.maxQty;
    draft.minSubtotalCents = condition.minSubtotalCents;
    draft.buyQty = condition.buyQty;
  } else {
    draft.minQty = null;
    draft.maxQty = null;
    draft.minSubtotalCents = null;
    draft.buyQty = null;
  }

  const benefit = first.find((rule) => rule.ruleType === "benefit");
  if (benefit) {
    draft.benefitKind = (benefit.benefitKind ?? "percent") as BenefitKind;
    draft.percentBps = benefit.percentBps;
    draft.amountCents = benefit.amountCents;
    draft.fixedPriceCents = benefit.fixedPriceCents;
    draft.getQty = benefit.getQty;
    draft.freeSku = benefit.freeSku ?? "";
    draft.applyTo = (benefit.applyTo ?? "each") as BenefitApplyTo;
    draft.maxDiscountCents = benefit.maxDiscountCents;
  }

  if (second.length > 0) {
    const secondCondition = second.find((rule) => rule.ruleType === "condition");
    const secondBenefit = second.find((rule) => rule.ruleType === "benefit");
    draft.tier2Enabled = true;
    draft.tier2MinQty = secondCondition?.minQty ?? null;
    draft.tier2AmountCents = secondBenefit?.amountCents ?? null;
  }

  return draft;
}

/* ────────────────────────────────────────────────────────────────────────────
   The sentence
   ──────────────────────────────────────────────────────────────────────────*/

export type PromotionDescription = {
  /** The offer in one line, for the list view and the form's preview header. */
  headline: string;
  /** How it unlocks, what it takes off, when it runs, what caps it. */
  lines: string[];
  /** Things that will quietly stop it working. Shown, never hidden. */
  warnings: string[];
};

function money(cents: number | null | undefined): string {
  return cents == null ? "—" : formatCents(cents);
}

function percent(bps: number | null | undefined): string {
  if (bps == null) return "—";
  // 1500 -> "15%", 1250 -> "12.5%". Integer bps in, no float in the money path.
  const whole = Math.trunc(bps / 100);
  const fraction = Math.abs(bps % 100);
  if (fraction === 0) return `${whole}%`;
  return `${(bps / 100).toFixed(fraction % 10 === 0 ? 1 : 2)}%`;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "every Torch tire", "winter tires", "the whole order". */
export function targetPhrase(draft: PromotionDraft, lookup: DescribeLookup = {}): string {
  switch (draft.targetScope) {
    case "order":
      return "the whole order";
    case "kind":
      return draft.targetValue === "service" ? "services" : "tires";
    case "category":
      return CATEGORY_LABELS[draft.targetValue] ?? `${draft.targetValue} products`;
    case "brand": {
      const name = lookup.brandNames?.[draft.targetValue] ?? draft.targetValue;
      return name ? `${name} tires` : "tires";
    }
    case "product": {
      const name = lookup.productNames?.[draft.targetValue];
      return name ? `${name} (${draft.targetValue})` : draft.targetValue || "one product";
    }
  }
}

function benefitPhrase(draft: PromotionDraft, lookup: DescribeLookup): string {
  switch (draft.benefitKind) {
    case "percent":
      return `${percent(draft.percentBps)} off`;
    case "amount":
      return `${money(draft.amountCents)} off`;
    case "fixed_price":
      return `a set price of ${money(draft.fixedPriceCents)}`;
    case "free":
      return "free";
    case "free_service": {
      const name = lookup.productNames?.[draft.freeSku] ?? draft.freeSku;
      return name ? `${name} free` : "a free service";
    }
  }
}

function headlineFor(draft: PromotionDraft, lookup: DescribeLookup): string {
  const target = targetPhrase(draft, lookup);

  switch (draft.type) {
    case "percent_off":
      return `${percent(draft.percentBps)} off ${target}`;
    case "amount_off":
      return `${money(draft.amountCents)} off ${target}`;
    case "bogo": {
      const buy = draft.buyQty ?? 1;
      const get = draft.getQty ?? 1;
      const noun = draft.targetScope === "order" ? "items" : target;
      const off =
        draft.benefitKind === "free" ? "free" : `${percent(draft.percentBps)} off`;
      const reward = get === 1 ? `the next one is ${off}` : `the next ${get} are ${off}`;
      return `Buy ${buy} ${noun} at full price, ${reward}`;
    }
    case "quantity_tier": {
      const first = `Buy ${draft.minQty ?? 4}, save ${money(draft.amountCents)}`;
      if (!draft.tier2Enabled) return `${first} on ${target}`;
      return `${first} — buy ${draft.tier2MinQty ?? 6}, save ${money(draft.tier2AmountCents)}`;
    }
    case "bundle": {
      const service = lookup.productNames?.[draft.bundleSku] ?? draft.bundleSku;
      const parts = [`${draft.minQty ?? 4} ${target}`, service].filter(Boolean);
      return `${parts.join(" and ")} for ${money(draft.fixedPriceCents)}`;
    }
    case "threshold_reward": {
      const reward = lookup.productNames?.[draft.freeSku] ?? draft.freeSku;
      return `Spend ${money(draft.minSubtotalCents)}, ${reward || "the reward"} is on us`;
    }
  }
}

/**
 * The live preview. Returns the offer as a headline plus the detail lines that
 * explain exactly how the engine will behave, and any warnings that would stop
 * it firing. Written to be read out loud to a client.
 */
export function describeDraft(
  draft: PromotionDraft,
  lookup: DescribeLookup = {},
): PromotionDescription {
  const target = targetPhrase(draft, lookup);
  const lines: string[] = [];
  const warnings: string[] = [];

  /* 1 — how a shopper unlocks it. */
  const audience = AUDIENCE_LABELS[draft.audience];
  if (draft.requiresCode) {
    const code = draft.couponCode.trim().toUpperCase();
    lines.push(
      code
        ? `Applies when ${audience} enter the code ${code} at checkout.`
        : `Applies when ${audience} enter a coupon code at checkout.`,
    );
  } else {
    lines.push(`Applies automatically, to ${audience}.`);
  }

  /* 2 — what it does, in the engine's own terms. */
  switch (draft.type) {
    case "percent_off":
    case "amount_off":
      lines.push(
        `Takes ${benefitPhrase(draft, lookup)} ${APPLY_TO_PHRASES[draft.applyTo]} matching ${target}.`,
      );
      break;
    case "bogo":
      lines.push(
        `Once the basket holds ${plural(draft.minQty ?? 2, "matching item")} of ${target}, ` +
          `${plural(draft.buyQty ?? 1, "item")} stay at full price and ` +
          `${APPLY_TO_PHRASES[draft.applyTo]} — ${plural(draft.getQty ?? 1, "unit")} — ` +
          `${draft.benefitKind === "free" ? "comes off entirely" : `drops by ${percent(draft.percentBps)}`}.`,
      );
      break;
    case "quantity_tier":
      lines.push(
        `${plural(draft.minQty ?? 4, "unit")} of ${target} in one order takes ` +
          `${money(draft.amountCents)} off ${APPLY_TO_PHRASES[draft.applyTo]}.`,
      );
      if (draft.tier2Enabled) {
        lines.push(
          `${plural(draft.tier2MinQty ?? 6, "unit")} or more takes ` +
            `${money(draft.tier2AmountCents)} instead. The higher rung wins; they never both apply.`,
        );
      }
      break;
    case "bundle": {
      const service = lookup.productNames?.[draft.bundleSku] ?? draft.bundleSku;
      lines.push(
        `${plural(draft.minQty ?? 4, "unit")} of ${target}` +
          (service ? ` together with ${service}` : "") +
          ` are re-priced as a set at ${money(draft.fixedPriceCents)}. ` +
          `The discount is the difference between the set price and what those lines would otherwise cost.`,
      );
      break;
    }
    case "threshold_reward": {
      const reward = lookup.productNames?.[draft.freeSku] ?? draft.freeSku;
      lines.push(
        `Once the pre-tax subtotal reaches ${money(draft.minSubtotalCents)}, ` +
          `${plural(draft.getQty ?? 1, "unit")} of ${reward || "the reward"} ` +
          `${(draft.getQty ?? 1) === 1 ? "is" : "are"} taken off the bill.`,
      );
      break;
    }
  }

  if (draft.maxDiscountCents != null) {
    lines.push(`Never gives away more than ${money(draft.maxDiscountCents)} on one order.`);
  }

  /* 3 — when it runs. */
  if (draft.startsOn && draft.endsOn) {
    lines.push(`Runs ${draft.startsOn} to ${draft.endsOn}, inclusive.`);
  } else if (draft.startsOn) {
    lines.push(`Opens ${draft.startsOn} and runs until it is turned off.`);
  } else if (draft.endsOn) {
    lines.push(`Live now, ends ${draft.endsOn}.`);
  } else {
    lines.push("No window — live from the moment it is saved until it is paused.");
  }

  /* 4 — caps. */
  const caps: string[] = [];
  if (draft.usageLimit != null) caps.push(`${draft.usageLimit} redemptions in total`);
  if (draft.perCustomerLimit != null) {
    caps.push(`${plural(draft.perCustomerLimit, "use")} per customer`);
  }
  if (draft.requiresCode && draft.couponUsageLimit != null) {
    caps.push(`${draft.couponUsageLimit} uses of the code`);
  }
  if (caps.length > 0) lines.push(`Capped at ${caps.join(", ")}.`);

  /* 5 — how it behaves next to other offers. */
  if (draft.exclusive) {
    lines.push(
      `Exclusive: when it fires, every promotion of lower priority than ${draft.priority} is suppressed.`,
    );
  } else if (!draft.stackable) {
    lines.push(
      `Does not stack: it can sit alongside anything already applied above priority ${draft.priority}, but blocks everything after it.`,
    );
  } else {
    lines.push(`Stacks with other offers. Evaluated at priority ${draft.priority}.`);
  }

  /* Warnings — the quiet ways a promotion ends up doing nothing. */
  if (draft.status === "paused") warnings.push("Paused. It will not apply to any order.");
  if (draft.status === "archived") {
    warnings.push("Archived. Kept for reporting only; it will not apply to any order.");
  }
  if (draft.requiresCode && !draft.couponCode.trim()) {
    warnings.push("Requires a code, but no code has been set — nobody can redeem it.");
  }
  if (draft.targetScope !== "order" && !draft.targetValue.trim()) {
    warnings.push("No target chosen, so the rule matches nothing.");
  }
  if (draft.benefitKind === "percent" && (draft.percentBps == null || draft.percentBps <= 0)) {
    warnings.push("The percentage is zero — this takes nothing off.");
  }
  if (draft.benefitKind === "percent" && (draft.percentBps ?? 0) > 10_000) {
    warnings.push("The percentage is above 100%.");
  }
  if (draft.benefitKind === "amount" && (draft.amountCents == null || draft.amountCents <= 0)) {
    warnings.push("The amount is zero — this takes nothing off.");
  }
  if (draft.benefitKind === "free_service" && !draft.freeSku.trim()) {
    warnings.push("No free item chosen, so nothing is handed over.");
  }
  if (draft.type === "bundle" && draft.fixedPriceCents == null) {
    warnings.push("A bundle needs a set price.");
  }
  if (draft.startsOn && draft.endsOn && draft.endsOn < draft.startsOn) {
    warnings.push("It ends before it starts.");
  }
  if (draft.tier2Enabled && (draft.tier2MinQty ?? 0) <= (draft.minQty ?? 0)) {
    warnings.push("The second rung needs a higher quantity than the first, or it can never win.");
  }

  return { headline: headlineFor(draft, lookup), lines, warnings };
}

/* ────────────────────────────────────────────────────────────────────────────
   Window state
   ──────────────────────────────────────────────────────────────────────────*/

export type PromotionWindow = "live" | "scheduled" | "expired" | "paused" | "archived";

export const WINDOW_LABELS: Record<PromotionWindow, string> = {
  live: "Live",
  scheduled: "Scheduled",
  expired: "Expired",
  paused: "Paused",
  archived: "Archived",
};

/** What the owner actually wants to know: is this thing discounting anything right now? */
export function promotionWindow(
  promotion: Pick<Promotion, "status" | "startsAt" | "endsAt">,
  now: number,
): PromotionWindow {
  if (promotion.status === "archived") return "archived";
  if (promotion.status === "paused") return "paused";
  if (promotion.startsAt != null && now < promotion.startsAt) return "scheduled";
  if (promotion.endsAt != null && now > promotion.endsAt) return "expired";
  return "live";
}
