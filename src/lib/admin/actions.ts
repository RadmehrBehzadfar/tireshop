"use server";

/**
 * Promotions and the pricing simulator.
 *
 * The rest of the admin's writes live beside this file, split by what they
 * touch: ./order-actions (work status, the internal note), ./money-actions
 * (mark paid, refund, cancel — owner authority), ./storage-actions (the rack)
 * and ./appointment-actions (the bay book).
 *
 * Three things hold for every one of them:
 *
 *  1. **The role is re-checked here.** Every export of a "use server" module
 *     is a live HTTP endpoint that anyone can POST to. Hiding a button changes
 *     nothing. So each action starts by calling `adminActor()` or
 *     `ownerActor()` — a customer session, or none, never gets past line one.
 *     Promotion writes are the owner's.
 *
 *  2. **The database decides races.** Reads that decide a write happen inside
 *     the write's transaction, on rows it has locked, and the write itself is
 *     conditional on what was read; a unique index (a slug, a coupon code) is
 *     the guard when two saves race, and its refusal is shown as a field error.
 *
 *  3. **Every change writes an audit line, in the same transaction as the
 *     change**, with what the fields were before and after.
 */

import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import {
  coupons,
  db,
  firstRow,
  orderDiscounts,
  products,
  promotionRedemptions,
  promotionRules,
  promotions,
  type Promotion,
  type PromotionRule,
  type Tx,
} from "@/db";
import { priceCart, type CartLineInput, type EcoFeeMode } from "@/lib/promotions/engine";
import { log } from "@/lib/platform/log";

import { adminActor, ownerActor } from "./access";
import { diffFields, recordAudit } from "./audit";
import { describeDraft, draftToRules, promotionToDraft } from "./describe";
import { isUniqueViolation, OrderRefusal } from "./order-effects";
import { formDataToValues, valuesToDraft } from "./promotion-form";
import { searchSimulatorProducts, simulatorPrices } from "./queries";
import { nowMs, parseDayEnd, parseDayStart, toDateInput } from "./time";
import type {
  ActionState,
  PromotionDraft,
  PromotionFormState,
  SimulatorCatalogue,
  SimulatorResult,
} from "./types";

/* ────────────────────────────────────────────────────────────────────────────
   Helpers
   ──────────────────────────────────────────────────────────────────────────*/

function failure(error: string): ActionState {
  return { ok: false, message: null, error };
}

function success(message: string): ActionState {
  return { ok: true, message, error: null };
}

function readId(formData: FormData, key: string): number | null {
  const raw = formData.get(key);
  if (typeof raw !== "string" || !/^\d{1,10}$/.test(raw.trim())) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647 ? parsed : null;
}

/* ════════════════════════════════════════════════════════════════════════════
   PROMOTIONS — owner only
   ══════════════════════════════════════════════════════════════════════════*/

const CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{2,23}$/;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{2,59}$/;

async function skuExists(sku: string): Promise<boolean> {
  const [found] = await db.select({ sku: products.sku }).from(products).where(eq(products.sku, sku)).limit(1);
  return found != null;
}

/**
 * Field-by-field validation. The uniqueness reads here give a readable error
 * before the transaction; the unique indexes are what actually refuse a slug
 * or code another save took a moment ago (see savePromotion's catch).
 */
async function validateDraft(draft: PromotionDraft, promotionId: number | null): Promise<Record<string, string>> {
  const errors: Record<string, string> = {};

  if (draft.name === "") errors.name = "Give it a name the counter will recognise.";
  if (draft.name.length > 120) errors.name = "Keep the name under 120 characters.";
  if (!SLUG_PATTERN.test(draft.slug)) {
    errors.slug = "Lower case letters, digits and hyphens, three characters or more.";
  } else {
    const [clash] = await db
      .select({ id: promotions.id })
      .from(promotions)
      .where(
        promotionId == null
          ? eq(promotions.slug, draft.slug)
          : and(eq(promotions.slug, draft.slug), ne(promotions.id, promotionId)),
      )
      .limit(1);
    if (clash) errors.slug = "Another promotion already uses that slug.";
  }

  if (draft.priority < 0 || draft.priority > 9999) {
    errors.priority = "Priority runs 0 (first) to 9999 (last).";
  }

  if (draft.requiresCode) {
    if (!CODE_PATTERN.test(draft.couponCode)) {
      errors.couponCode = "Three to twenty-four characters: A–Z, 0–9, hyphen or underscore.";
    } else {
      const [clash] = await db
        .select({ id: coupons.id, promotionId: coupons.promotionId })
        .from(coupons)
        .where(eq(coupons.code, draft.couponCode))
        .limit(1);
      if (clash && clash.promotionId !== promotionId) {
        errors.couponCode = "That code already belongs to another promotion.";
      }
    }
  }

  if (draft.targetScope !== "order") {
    if (draft.targetValue === "") {
      errors.targetValue = "Choose what this applies to.";
    } else if (draft.targetScope === "kind") {
      if (draft.targetValue !== "tire" && draft.targetValue !== "service") {
        errors.targetValue = "Products are either tires or services.";
      }
    } else if (draft.targetScope === "category") {
      const [found] = await db
        .select({ category: products.category })
        .from(products)
        .where(eq(products.category, draft.targetValue))
        .limit(1);
      if (!found) errors.targetValue = "Nothing in the catalogue sits in that category.";
    } else if (draft.targetScope === "brand") {
      const found = firstRow<{ slug: string }>(
        await db.execute(sql`select b.slug as "slug" from brands b where b.slug = ${draft.targetValue} limit 1`),
      );
      if (!found) errors.targetValue = "No such brand.";
    } else if (draft.targetScope === "product") {
      if (!(await skuExists(draft.targetValue))) errors.targetValue = "No such SKU.";
    }
  }

  switch (draft.type) {
    case "percent_off":
      if (draft.percentBps == null || draft.percentBps <= 0) {
        errors.percent = "A percentage above zero.";
      } else if (draft.percentBps > 10_000) {
        errors.percent = "More than 100% would pay the customer to shop here.";
      }
      break;
    case "amount_off":
      if (draft.amountCents == null || draft.amountCents <= 0) {
        errors.amountDollars = "An amount above zero.";
      }
      break;
    case "bogo":
      if (draft.buyQty == null || draft.buyQty < 1) errors.buyQty = "Buy at least one.";
      if (draft.getQty == null || draft.getQty < 1) errors.getQty = "Get at least one.";
      if (draft.buyQty != null && draft.getQty != null && (draft.minQty ?? 0) < draft.buyQty + draft.getQty) {
        errors.minQty = `The basket needs at least ${draft.buyQty + draft.getQty} for this to fire.`;
      }
      if (draft.benefitKind === "percent" && (draft.percentBps == null || draft.percentBps <= 0)) {
        errors.percent = "A percentage above zero, or set the benefit to free.";
      } else if (draft.benefitKind === "percent" && (draft.percentBps ?? 0) > 10_000) {
        errors.percent = "More than 100% would pay the customer to shop here.";
      }
      break;
    case "quantity_tier":
      if (draft.minQty == null || draft.minQty < 1) errors.minQty = "How many buys the discount?";
      if (draft.amountCents == null || draft.amountCents <= 0) {
        errors.amountDollars = "An amount above zero.";
      }
      if (draft.tier2Enabled) {
        if (draft.tier2MinQty == null || draft.tier2MinQty <= (draft.minQty ?? 0)) {
          errors.tier2MinQty = "The second rung needs a higher quantity than the first.";
        }
        if (draft.tier2AmountCents == null || draft.tier2AmountCents <= 0) {
          errors.tier2AmountDollars = "An amount above zero.";
        }
      }
      break;
    case "bundle":
      if (draft.fixedPriceCents == null || draft.fixedPriceCents <= 0) {
        errors.fixedPriceDollars = "What does the set cost?";
      }
      if (draft.minQty == null || draft.minQty < 1) {
        errors.minQty = "How many of the target make up the set?";
      }
      if (draft.bundleSku !== "" && !(await skuExists(draft.bundleSku))) errors.bundleSku = "No such SKU.";
      break;
    case "threshold_reward":
      if (draft.minSubtotalCents == null || draft.minSubtotalCents <= 0) {
        errors.minSubtotalDollars = "What has to be spent?";
      }
      if (draft.benefitKind === "free_service") {
        if (draft.freeSku === "") errors.freeSku = "Choose what is handed over.";
        else if (!(await skuExists(draft.freeSku))) errors.freeSku = "No such SKU.";
      }
      break;
  }

  if (draft.startsOn !== "" && parseDayStart(draft.startsOn) == null) {
    errors.startsOn = "Use a real date.";
  }
  if (draft.endsOn !== "" && parseDayStart(draft.endsOn) == null) {
    errors.endsOn = "Use a real date.";
  }
  if (draft.startsOn !== "" && draft.endsOn !== "" && draft.endsOn < draft.startsOn) {
    errors.endsOn = "It cannot end before it starts.";
  }

  return errors;
}

/** The header fields an audit line compares, plus the plain-English headline the rules produce. */
function promotionSnapshot(promotion: Promotion, headline: string): Record<string, unknown> {
  return {
    name: promotion.name,
    slug: promotion.slug,
    type: promotion.type,
    status: promotion.status,
    audience: promotion.audience,
    priority: promotion.priority,
    stackable: promotion.stackable,
    exclusive: promotion.exclusive,
    requiresCode: promotion.requiresCode,
    startsAt: promotion.startsAt,
    endsAt: promotion.endsAt,
    usageLimit: promotion.usageLimit,
    perCustomerLimit: promotion.perCustomerLimit,
    headline,
  };
}

async function storedHeadline(tx: Tx, promotion: Promotion): Promise<string> {
  const rules: PromotionRule[] = await tx
    .select()
    .from(promotionRules)
    .where(eq(promotionRules.promotionId, promotion.id))
    .orderBy(asc(promotionRules.tier), asc(promotionRules.sortOrder), asc(promotionRules.id));
  const [coupon] = await tx
    .select({ code: coupons.code, usageLimit: coupons.usageLimit, perCustomerLimit: coupons.perCustomerLimit })
    .from(coupons)
    .where(eq(coupons.promotionId, promotion.id))
    .orderBy(asc(coupons.id))
    .limit(1);
  return describeDraft(promotionToDraft(promotion, rules, coupon ?? null, toDateInput)).headline;
}

/**
 * Create or update a promotion, its rules and its coupon, in one transaction.
 *
 * The rule rows are rewritten wholesale rather than diffed: they are derived
 * data with nothing pointing at them, and a rebuild cannot leave a stale
 * condition behind. Coupons are *not* rewritten — a code carries redemption
 * history and a `usage_count` that caps it, so an existing code is renamed or
 * deactivated in place, never dropped and recreated.
 *
 * An update audits what the header and headline were before (P-090), and
 * refuses an id that does not exist rather than reporting "Saved."
 */
export async function savePromotion(_previous: PromotionFormState, formData: FormData): Promise<PromotionFormState> {
  const actor = await ownerActor();

  const values = formDataToValues(formData);
  const draft = valuesToDraft(values);
  const promotionId = readId(formData, "promotionId");
  if (formData.get("promotionId") != null && promotionId == null) {
    return { ok: false, errors: {}, message: "That promotion could not be found. Reload the page." };
  }

  const errors = await validateDraft(draft, promotionId);
  if (Object.keys(errors).length > 0) {
    return { ok: false, errors, message: "Nothing was saved — see the fields below." };
  }

  const now = nowMs();
  const startsAt = draft.startsOn === "" ? null : parseDayStart(draft.startsOn);
  // Inclusive end: the last millisecond of the chosen day.
  const endEx = draft.endsOn === "" ? null : parseDayEnd(draft.endsOn);
  const endsAt = endEx == null ? null : endEx - 1;

  const header = {
    slug: draft.slug,
    name: draft.name,
    description: draft.description === "" ? null : draft.description,
    type: draft.type,
    requiresCode: draft.requiresCode,
    stackable: draft.stackable,
    exclusive: draft.exclusive,
    priority: draft.priority,
    startsAt,
    endsAt,
    status: draft.status,
    audience: draft.audience,
    usageLimit: draft.usageLimit,
    perCustomerLimit: draft.perCustomerLimit,
    badgeLabel: draft.badgeLabel === "" ? null : draft.badgeLabel,
    termsText: draft.termsText === "" ? null : draft.termsText,
    updatedAt: now,
  };

  const description = describeDraft(draft);

  let savedId: number;
  try {
    savedId = await db.transaction(async (tx) => {
      let id: number;
      let before: Record<string, unknown> | null = null;

      if (promotionId == null) {
        const [inserted] = await tx
          .insert(promotions)
          .values({ ...header, usageCount: 0, createdAt: now })
          .returning({ id: promotions.id });
        id = inserted.id;
      } else {
        const [existing] = await tx
          .select()
          .from(promotions)
          .where(eq(promotions.id, promotionId))
          .limit(1)
          .for("update");
        if (!existing) throw new OrderRefusal("That promotion no longer exists. Nothing was saved.");
        before = promotionSnapshot(existing, await storedHeadline(tx, existing));
        id = existing.id;
        await tx.update(promotions).set(header).where(eq(promotions.id, id));
      }

      await tx.delete(promotionRules).where(eq(promotionRules.promotionId, id));
      const ruleRows = draftToRules(draft).map((rule) => ({ ...rule, promotionId: id, createdAt: now, updatedAt: now }));
      if (ruleRows.length > 0) await tx.insert(promotionRules).values(ruleRows);

      const existingCoupons = await tx
        .select()
        .from(coupons)
        .where(eq(coupons.promotionId, id))
        .orderBy(asc(coupons.id));
      if (draft.requiresCode) {
        const target = existingCoupons.find((coupon) => coupon.code === draft.couponCode) ?? existingCoupons[0];
        if (target) {
          await tx
            .update(coupons)
            .set({
              code: draft.couponCode,
              active: true,
              usageLimit: draft.couponUsageLimit,
              perCustomerLimit: draft.couponPerCustomerLimit,
              startsAt,
              endsAt,
              updatedAt: now,
            })
            .where(eq(coupons.id, target.id));
        } else {
          await tx.insert(coupons).values({
            code: draft.couponCode,
            promotionId: id,
            usageLimit: draft.couponUsageLimit,
            perCustomerLimit: draft.couponPerCustomerLimit,
            usageCount: 0,
            active: true,
            startsAt,
            endsAt,
            createdAt: now,
            updatedAt: now,
          });
        }
      } else if (existingCoupons.length > 0) {
        await tx
          .update(coupons)
          .set({ active: false, updatedAt: now })
          .where(
            inArray(
              coupons.id,
              existingCoupons.map((coupon) => coupon.id),
            ),
          );
      }

      const after = {
        name: draft.name,
        slug: draft.slug,
        type: draft.type,
        status: draft.status,
        audience: draft.audience,
        priority: draft.priority,
        stackable: draft.stackable,
        exclusive: draft.exclusive,
        requiresCode: draft.requiresCode,
        startsAt,
        endsAt,
        usageLimit: draft.usageLimit,
        perCustomerLimit: draft.perCustomerLimit,
        headline: description.headline,
        ...(draft.requiresCode ? { couponCode: draft.couponCode } : {}),
      };
      const diff = before == null ? null : diffFields(before, after);

      await recordAudit(
        tx,
        actor,
        {
          action: promotionId == null ? "create" : "update",
          entity: "promotion",
          entityId: id,
          summary:
            promotionId == null
              ? `Created "${draft.name}" — ${description.headline}`
              : `Updated "${draft.name}" — ${description.headline}`,
          before: diff?.before ?? null,
          after: diff?.after ?? after,
        },
        now,
      );

      return id;
    });
  } catch (error) {
    if (error instanceof OrderRefusal) return { ok: false, errors: {}, message: error.message };
    if (isUniqueViolation(error, "promotions_slug_unique")) {
      return { ok: false, errors: { slug: "Another promotion took that slug a moment ago." }, message: "Nothing was saved — see the fields below." };
    }
    if (isUniqueViolation(error, "coupons_code_unique")) {
      return {
        ok: false,
        errors: { couponCode: "That code was just given to another promotion." },
        message: "Nothing was saved — see the fields below.",
      };
    }
    log.error("admin.promotion_save_failed", error, { promotionId });
    return { ok: false, errors: {}, message: "The promotion could not be saved. Nothing was written; try again." };
  }

  revalidatePath("/admin/promotions");
  revalidatePath(`/admin/promotions/${savedId}`);
  revalidatePath("/admin/reports");

  if (promotionId == null) redirect(`/admin/promotions/${savedId}?created=1`);

  return { ok: true, errors: {}, message: "Saved." };
}

export async function setPromotionStatus(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await ownerActor();

  const promotionId = readId(formData, "promotionId");
  const next = String(formData.get("status") ?? "");
  if (promotionId == null) return failure("No promotion was named.");
  if (next !== "active" && next !== "paused" && next !== "archived") {
    return failure("A promotion is active, paused or archived.");
  }

  const now = nowMs();
  try {
    const outcome = await db.transaction(async (tx) => {
      const [promotion] = await tx
        .select({ id: promotions.id, name: promotions.name, status: promotions.status })
        .from(promotions)
        .where(eq(promotions.id, promotionId))
        .limit(1)
        .for("update");
      if (!promotion) return { kind: "missing" as const };
      if (promotion.status === next) return { kind: "same" as const };

      await tx
        .update(promotions)
        .set({ status: next, updatedAt: now })
        .where(and(eq(promotions.id, promotionId), eq(promotions.status, promotion.status)));
      await recordAudit(
        tx,
        actor,
        {
          action: "update",
          entity: "promotion",
          entityId: promotionId,
          summary: `"${promotion.name}" is now ${next}`,
          before: { status: promotion.status },
          after: { status: next },
        },
        now,
      );
      return { kind: "ok" as const, name: promotion.name };
    });

    if (outcome.kind === "missing") return failure("That promotion no longer exists.");
    if (outcome.kind === "same") return success("Already in that state.");
    revalidatePath("/admin/promotions");
    revalidatePath(`/admin/promotions/${promotionId}`);
    return success(`"${outcome.name}" is ${next}.`);
  } catch (error) {
    log.error("admin.promotion_status_failed", error, { promotionId });
    return failure("The change could not be saved. Try again.");
  }
}

/**
 * Delete a promotion that never ran. One that has been redeemed, or whose
 * discount appears on any order, is refused: the redemption ledger, the order
 * discount rows and the discount report point at it, and a report with a hole
 * in it is worse than a tidy promotions list. Counted under the promotion's
 * row lock, so a redemption landing at the same moment cannot slip past.
 */
export async function deletePromotion(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await ownerActor();

  const promotionId = readId(formData, "promotionId");
  if (promotionId == null) return failure("No promotion was named.");

  const now = nowMs();
  try {
    const outcome = await db.transaction(async (tx) => {
      const [promotion] = await tx
        .select()
        .from(promotions)
        .where(eq(promotions.id, promotionId))
        .limit(1)
        .for("update");
      if (!promotion) return { kind: "missing" as const };

      const [redeemed] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(promotionRedemptions)
        .where(eq(promotionRedemptions.promotionId, promotionId));
      const [onOrders] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(orderDiscounts)
        .where(eq(orderDiscounts.promotionId, promotionId));
      const used = Number(redeemed?.n ?? 0) + Number(onOrders?.n ?? 0);
      if (used > 0) return { kind: "used" as const, name: promotion.name, count: Number(onOrders?.n ?? 0) || Number(redeemed?.n ?? 0) };

      await recordAudit(
        tx,
        actor,
        {
          action: "delete",
          entity: "promotion",
          entityId: promotionId,
          summary: `Deleted "${promotion.name}" (never redeemed)`,
          before: { name: promotion.name, type: promotion.type, status: promotion.status, slug: promotion.slug },
        },
        now,
      );
      await tx.delete(promotions).where(eq(promotions.id, promotionId));
      return { kind: "ok" as const };
    });

    if (outcome.kind === "missing") return failure("That promotion no longer exists.");
    if (outcome.kind === "used") {
      return failure(
        `"${outcome.name}" is on ${outcome.count} ${outcome.count === 1 ? "order" : "orders"}. Archive it instead — deleting it would blank those rows in the discount report.`,
      );
    }
  } catch (error) {
    log.error("admin.promotion_delete_failed", error, { promotionId });
    return failure("The promotion could not be deleted. Try again.");
  }

  revalidatePath("/admin/promotions");
  redirect("/admin/promotions?deleted=1");
}

/* ════════════════════════════════════════════════════════════════════════════
   THE SIMULATOR
   ══════════════════════════════════════════════════════════════════════════*/

/**
 * How the storefront charges the Ontario tire recycling fee: at the counter,
 * never online (src/components/shop/cart.ts prices every cart with
 * `ecoFee: "in_store"`). The simulator must price the same way, or the owner
 * sees a fee and its HST that no customer is charged (P-094). This should be
 * one exported constant both files read; until the shared one exists, keep
 * this in step with cart.ts.
 */
const STOREFRONT_ECO_FEE_MODE: EcoFeeMode = "in_store";

const EMPTY_SIMULATION: Omit<SimulatorResult, "ok" | "error" | "shopperLabel"> = {
  lines: [],
  orderDiscounts: [],
  subtotalCents: 0,
  discountTotalCents: 0,
  ecoFeeCents: 0,
  installationCents: 0,
  taxCents: 0,
  totalCents: 0,
  rejectedCodes: [],
};

/**
 * Price a hypothetical basket through the real engine.
 *
 * Deliberately no shortcuts: this builds the same `CartLineInput[]` checkout
 * builds, at the price the storefront charges (`simulatorPrices`: Kaissa's
 * price in Kaissa mode), and calls the same `priceCart` with the storefront's
 * eco-fee mode. What the owner sees here is what a customer would be charged,
 * to the cent — which is the only reason a simulator is worth having.
 */
export async function simulateCart(_previous: SimulatorResult, formData: FormData): Promise<SimulatorResult> {
  await adminActor();

  const skus = formData.getAll("sku").map((value) => String(value).trim().toUpperCase());
  const quantities = formData.getAll("qty").map((value) => Number(value));
  const codes = [
    ...new Set(
      String(formData.get("codes") ?? "")
        .split(/[\s,]+/)
        .map((code) => code.trim().toUpperCase())
        .filter((code) => code !== "" && code.length <= 40),
    ),
  ].slice(0, 10);
  const customerId = readId(formData, "customerId");

  // One line per SKU: a SKU picked twice is one line of the summed quantity, as a cart holds it.
  const bySkuQty = new Map<string, number>();
  for (let index = 0; index < skus.length && index < 50; index += 1) {
    const sku = skus[index];
    const qty = Number.isFinite(quantities[index]) ? Math.trunc(quantities[index]) : 0;
    if (sku === "" || sku.length > 64 || qty <= 0) continue;
    bySkuQty.set(sku, Math.min((bySkuQty.get(sku) ?? 0) + qty, 99));
  }
  const wanted = [...bySkuQty].map(([sku, qty]) => ({ sku, qty }));

  const shopper = customerId == null ? null : await describeShopper(customerId);
  const shopperLabel = shopper ?? "Signed-out shopper";
  const pricedFor = shopper == null ? null : customerId;

  if (wanted.length === 0) {
    return { ...EMPTY_SIMULATION, ok: false, error: "Add at least one line to price.", shopperLabel };
  }

  let found: Awaited<ReturnType<typeof simulatorPrices>>;
  try {
    found = await simulatorPrices(wanted.map((line) => line.sku));
  } catch (error) {
    log.error("admin.simulate_prices_failed", error, {});
    return { ...EMPTY_SIMULATION, ok: false, error: "The catalogue could not be read. Try again.", shopperLabel };
  }

  const bySku = new Map(found.map((row) => [row.sku, row]));
  const missing = wanted.filter((line) => !bySku.has(line.sku));
  if (missing.length > 0) {
    return {
      ...EMPTY_SIMULATION,
      ok: false,
      error: `Not in the catalogue: ${missing.map((line) => line.sku).join(", ")}.`,
      shopperLabel,
    };
  }

  const lines: CartLineInput[] = wanted.map((line) => {
    const product = bySku.get(line.sku)!;
    return {
      productId: product.id,
      sku: product.sku,
      qty: line.qty,
      unitPriceCents: product.priceCents,
      category: product.category,
      brand: product.brandSlug ?? "",
      kind: product.kind === "service" ? "service" : "tire",
    };
  });

  try {
    const priced = await priceCart({
      lines,
      couponCodes: codes,
      customerId: pricedFor,
      ecoFee: STOREFRONT_ECO_FEE_MODE,
    });

    return {
      ok: true,
      error: null,
      shopperLabel,
      lines: priced.lines.map((line) => ({
        sku: line.sku,
        name: bySku.get(line.sku)?.name ?? line.sku,
        kind: line.kind,
        qty: line.qty,
        unitPriceCents: line.unitPriceCents,
        lineSubtotalCents: line.lineSubtotalCents,
        lineTotalCents: line.lineTotalCents,
        discounts: line.discounts.map((discount) => ({
          label: discount.label,
          code: discount.code,
          amountCents: discount.amountCents,
        })),
      })),
      orderDiscounts: priced.discounts
        .filter((discount) => discount.scope === "order")
        .map((discount) => ({ label: discount.label, code: discount.code, amountCents: discount.amountCents })),
      subtotalCents: priced.subtotalCents,
      discountTotalCents: priced.discountTotalCents,
      ecoFeeCents: priced.ecoFeeCents,
      installationCents: priced.installationCents,
      taxCents: priced.taxCents,
      totalCents: priced.totalCents,
      rejectedCodes: priced.rejectedCodes,
    };
  } catch (error) {
    log.error("admin.simulate_failed", error, {});
    return {
      ...EMPTY_SIMULATION,
      ok: false,
      error: "The pricing engine refused that basket. Check the lines and codes and try again.",
      shopperLabel,
    };
  }
}

/** "Name · trade account · 3 previous orders", for an open customer account; null for anything else. */
async function describeShopper(customerId: number): Promise<string | null> {
  const row = firstRow<{ name: string; accountType: string; orders: number }>(
    await db.execute(sql`
      select u.name as "name", u.account_type as "accountType",
             (select count(*)::int from orders o
               where o.user_id = u.id and o.status not in ('cancelled', 'refunded')) as "orders"
      from users u
      where u.id = ${customerId} and u.role = 'customer' and u.deleted_at is null
    `),
  );
  if (!row) return null;
  const count = Number(row.orders);
  const history = count === 0 ? "no previous orders" : count === 1 ? "1 previous order" : `${count} previous orders`;
  return `${row.name} · ${row.accountType} account · ${history}`;
}

/**
 * The product pickers' typeahead (P-060): active products whose SKU, name,
 * size or line contains `query`, priced as the storefront prices them. Two
 * characters at least, 25 rows at most. Replaces sending the whole catalogue
 * into the editor page.
 */
export async function searchCatalogueProducts(query: unknown): Promise<SimulatorCatalogue["products"]> {
  await adminActor();
  if (typeof query !== "string") return [];
  try {
    return await searchSimulatorProducts(query);
  } catch (error) {
    log.error("admin.product_search_failed", error, {});
    return [];
  }
}
