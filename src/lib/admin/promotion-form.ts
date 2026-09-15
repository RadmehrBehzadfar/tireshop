/**
 * The promotion editor's wire format.
 *
 * The form is a flat bag of strings — that is what an HTML form is, and what
 * `FormData` hands back. This module is the single translation between that bag
 * and the typed `PromotionDraft` everything else speaks.
 *
 * It matters that there is exactly one translation. The live preview in the
 * browser and the save on the server both call `valuesToDraft` on the same
 * field names, so the sentence the owner reads while typing is generated from
 * the same object that gets written to the database. A second, parallel
 * "preview" implementation is how a preview starts lying.
 *
 * Money is entered in dollars, because that is what an owner types, and is
 * converted to integer cents here at the edge. Percentages are entered as
 * percent and stored as basis points. Neither float survives past this file.
 */

import type {
  BenefitApplyTo,
  BenefitKind,
  PromotionAudience,
  PromotionStatus,
  PromotionType,
  RuleScope,
} from "@/db";
import { centsFromDollars, formatCentsPlain } from "@/lib/money";

import { emptyDraft } from "./describe";
import type { PromotionDraft } from "./types";

export type PromotionFormValues = Record<string, string>;

const PROMOTION_TYPES = new Set<string>([
  "percent_off",
  "amount_off",
  "bogo",
  "quantity_tier",
  "bundle",
  "threshold_reward",
]);
const PROMOTION_STATUSES = new Set<string>(["active", "paused", "archived"]);
const AUDIENCES = new Set<string>(["all", "first_order", "returning", "trade"]);
const SCOPES = new Set<string>(["order", "category", "brand", "product", "kind"]);
const BENEFIT_KINDS = new Set<string>([
  "percent",
  "amount",
  "fixed_price",
  "free",
  "free_service",
]);
const APPLY_TO = new Set<string>(["each", "cheapest", "most_expensive", "order"]);

function text(values: PromotionFormValues, key: string): string {
  return (values[key] ?? "").trim();
}

function flag(values: PromotionFormValues, key: string): boolean {
  const raw = values[key];
  return raw === "1" || raw === "on" || raw === "true";
}

function count(values: PromotionFormValues, key: string): number | null {
  const raw = text(values, key);
  if (raw === "") return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return null;
  const rounded = Math.trunc(parsed);
  return rounded < 0 ? null : rounded;
}

/** Dollars in the box, integer cents out. Blank means "not set", not zero. */
export function dollarsToCents(value: string): number | null {
  const raw = value.trim().replace(/[$,\s]/g, "");
  if (raw === "") return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return centsFromDollars(parsed);
}

/** `"15"` -> 1500 bps, `"12.5"` -> 1250 bps. */
export function percentToBps(value: string): number | null {
  const raw = value.trim().replace(/[%\s]/g, "");
  if (raw === "") return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.round(parsed * 100);
}

export function bpsToPercent(bps: number | null): string {
  if (bps == null) return "";
  return String(Math.round(bps) / 100);
}

function centsToDollars(cents: number | null): string {
  return cents == null ? "" : formatCentsPlain(cents);
}

function pick<T extends string>(
  values: PromotionFormValues,
  key: string,
  allowed: Set<string>,
  fallback: T,
): T {
  const raw = text(values, key);
  return allowed.has(raw) ? (raw as T) : fallback;
}

/** `Buy 4, save $80` -> `buy-4-save-80`. Used when the owner leaves slug blank. */
export function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

/** The bag of strings, as the typed draft everything downstream reads. */
export function valuesToDraft(values: PromotionFormValues): PromotionDraft {
  const draft = emptyDraft();

  draft.name = text(values, "name");
  draft.slug = slugify(text(values, "slug") || draft.name);
  draft.description = text(values, "description");
  draft.type = pick<PromotionType>(values, "type", PROMOTION_TYPES, "percent_off");
  draft.status = pick<PromotionStatus>(values, "status", PROMOTION_STATUSES, "active");
  draft.audience = pick<PromotionAudience>(values, "audience", AUDIENCES, "all");
  draft.priority = count(values, "priority") ?? 100;
  draft.stackable = flag(values, "stackable");
  draft.exclusive = flag(values, "exclusive");

  draft.requiresCode = flag(values, "requiresCode");
  draft.couponCode = text(values, "couponCode").toUpperCase();
  draft.couponUsageLimit = count(values, "couponUsageLimit");
  draft.couponPerCustomerLimit = count(values, "couponPerCustomerLimit");

  draft.usageLimit = count(values, "usageLimit");
  draft.perCustomerLimit = count(values, "perCustomerLimit");

  draft.startsOn = text(values, "startsOn");
  draft.endsOn = text(values, "endsOn");

  draft.badgeLabel = text(values, "badgeLabel");
  draft.termsText = text(values, "termsText");

  draft.targetScope = pick<RuleScope>(values, "targetScope", SCOPES, "order");
  draft.targetValue = draft.targetScope === "order" ? "" : text(values, "targetValue");

  draft.minQty = count(values, "minQty");
  draft.maxQty = count(values, "maxQty");
  draft.minSubtotalCents = dollarsToCents(text(values, "minSubtotalDollars"));
  draft.buyQty = count(values, "buyQty");

  draft.benefitKind = pick<BenefitKind>(values, "benefitKind", BENEFIT_KINDS, "percent");
  draft.percentBps = percentToBps(text(values, "percent"));
  draft.amountCents = dollarsToCents(text(values, "amountDollars"));
  draft.fixedPriceCents = dollarsToCents(text(values, "fixedPriceDollars"));
  draft.getQty = count(values, "getQty");
  draft.freeSku = text(values, "freeSku").toUpperCase();
  draft.applyTo = pick<BenefitApplyTo>(values, "applyTo", APPLY_TO, "each");
  draft.maxDiscountCents = dollarsToCents(text(values, "maxDiscountDollars"));

  draft.tier2Enabled = draft.type === "quantity_tier" && flag(values, "tier2Enabled");
  draft.tier2MinQty = count(values, "tier2MinQty");
  draft.tier2AmountCents = dollarsToCents(text(values, "tier2AmountDollars"));

  draft.bundleSku = text(values, "bundleSku").toUpperCase();
  draft.bundleMinQty = count(values, "bundleMinQty");

  return draft;
}

/** The other direction: a stored promotion, ready to populate the inputs. */
export function draftToValues(draft: PromotionDraft): PromotionFormValues {
  return {
    name: draft.name,
    slug: draft.slug,
    description: draft.description,
    type: draft.type,
    status: draft.status,
    audience: draft.audience,
    priority: String(draft.priority),
    stackable: draft.stackable ? "1" : "",
    exclusive: draft.exclusive ? "1" : "",
    requiresCode: draft.requiresCode ? "1" : "",
    couponCode: draft.couponCode,
    couponUsageLimit: draft.couponUsageLimit == null ? "" : String(draft.couponUsageLimit),
    couponPerCustomerLimit:
      draft.couponPerCustomerLimit == null ? "" : String(draft.couponPerCustomerLimit),
    usageLimit: draft.usageLimit == null ? "" : String(draft.usageLimit),
    perCustomerLimit: draft.perCustomerLimit == null ? "" : String(draft.perCustomerLimit),
    startsOn: draft.startsOn,
    endsOn: draft.endsOn,
    badgeLabel: draft.badgeLabel,
    termsText: draft.termsText,
    targetScope: draft.targetScope,
    targetValue: draft.targetValue,
    minQty: draft.minQty == null ? "" : String(draft.minQty),
    maxQty: draft.maxQty == null ? "" : String(draft.maxQty),
    minSubtotalDollars: centsToDollars(draft.minSubtotalCents),
    buyQty: draft.buyQty == null ? "" : String(draft.buyQty),
    benefitKind: draft.benefitKind,
    percent: bpsToPercent(draft.percentBps),
    amountDollars: centsToDollars(draft.amountCents),
    fixedPriceDollars: centsToDollars(draft.fixedPriceCents),
    getQty: draft.getQty == null ? "" : String(draft.getQty),
    freeSku: draft.freeSku,
    applyTo: draft.applyTo,
    maxDiscountDollars: centsToDollars(draft.maxDiscountCents),
    tier2Enabled: draft.tier2Enabled ? "1" : "",
    tier2MinQty: draft.tier2MinQty == null ? "" : String(draft.tier2MinQty),
    tier2AmountDollars: centsToDollars(draft.tier2AmountCents),
    bundleSku: draft.bundleSku,
    bundleMinQty: draft.bundleMinQty == null ? "" : String(draft.bundleMinQty),
  };
}

/** Merge the per-type defaults back into the string bag when the type changes. */
export function applyTypeDefaults(
  values: PromotionFormValues,
  defaults: Partial<PromotionDraft>,
): PromotionFormValues {
  const current = valuesToDraft(values);
  return draftToValues({ ...current, ...defaults });
}

/** The field the editor posts its complete state in. See below. */
export const FULL_STATE_FIELD = "__values";

/**
 * Read a submitted form back into the string bag.
 *
 * The editor hides the fields that do not apply to the chosen mechanic, and an
 * unrendered input submits nothing — which would mean the draft the server
 * validates is not quite the draft the preview described. So the editor also
 * posts its entire state as JSON under `__values`, and that wins. The visible
 * inputs are still named and still submitted; they are the fallback, and they
 * keep the markup a real form rather than a JSON envelope with decorations.
 */
export function formDataToValues(formData: FormData): PromotionFormValues {
  const values: PromotionFormValues = {};
  for (const [key, value] of formData.entries()) {
    if (key !== FULL_STATE_FIELD && typeof value === "string") values[key] = value;
  }

  const full = formData.get(FULL_STATE_FIELD);
  if (typeof full === "string" && full !== "") {
    try {
      const parsed: unknown = JSON.parse(full);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value === "string") values[key] = value;
        }
      }
    } catch {
      // Malformed state falls back to the named inputs rather than failing.
    }
  }

  return values;
}
