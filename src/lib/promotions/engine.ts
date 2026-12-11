/**
 * The pricing engine.
 *
 * `priceCart()` takes cart lines plus any coupon codes the shopper typed and
 * returns a fully itemised, tax-inclusive result. It is the single place in
 * this codebase where a discount is ever calculated. Nothing else — not the
 * cart UI, not checkout, not the admin screens — is allowed to do its own
 * money arithmetic.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * RESOLUTION ORDER
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * 1.  Expand the cart into UNITS. A line of four tires is four units, each
 *     holding its own running discount. Everything below operates on units,
 *     which is what makes "never discount the same unit twice" enforceable and
 *     what makes "discount the cheapest two of the four" expressible.
 *
 * 2.  Sort candidate promotions by `priority` ascending (0 runs first), then by
 *     `id`. This order is the client's lever: a trade discount at priority 10
 *     is decided before a seasonal bundle at 20.
 *
 * 3.  For each promotion, in that order, run the gates. Any failure skips the
 *     promotion; when the promotion is code-gated and the shopper supplied its
 *     code, the failure is captured as a plain-English `rejectedCodes` entry
 *     rather than being swallowed.
 *
 *       a. status is `active`
 *       b. now falls inside [startsAt, endsAt] (either bound may be null)
 *       c. audience matches: all | first_order | returning | trade
 *       d. requiresCode → a supplied coupon resolves to this promotion, and
 *          that coupon's own active flag, window, restricted user, global cap
 *          and per-customer cap all pass
 *       e. the promotion's own usage_limit / per_customer_limit pass, counted
 *          against the promotion_redemptions ledger
 *
 * 4.  Pick the tier. Rules sharing a `tier` are one rung of a ladder ("4 tires
 *     save $80, 6 save $150"); rungs are tried richest-first and the first one
 *     that both qualifies and produces a discount wins. `tier = 0` means the
 *     promotion is not a ladder.
 *
 * 5.  Apply the benefit:
 *
 *       LINE-SCOPED  (applyTo each | cheapest | most_expensive, and every
 *                     bundle / free-service benefit) — discounts specific
 *                     units and CLAIMS them. A claimed unit is invisible to
 *                     every later promotion, which is how double-discounting a
 *                     single tire is made structurally impossible.
 *
 *       ORDER-SCOPED (applyTo order) — takes an amount off the order. It does
 *                     not claim units, so "10% off everything" and "$80 off a
 *                     set of four" can legitimately stack. The amount is
 *                     allocated down onto the individual units so that every
 *                     line total stays honest.
 *
 *     A line-level percentage is worked out against the shelf price and then
 *     clamped to what is left on those units, so "15% off Torch tires" is 15%
 *     of the Torch tires even when a set-of-four discount already came off the
 *     order. An order-level percentage works off the running order total,
 *     because "10% off everything" means 10% of what is actually being paid.
 *
 * 6.  Stacking. After a promotion applies:
 *       exclusive = 1 → stop. It suppresses every lower-priority promotion.
 *       stackable = 0 → stop. It sits alongside whatever already applied but
 *                       blocks everything after it.
 *     Both terminate the pass; the difference is what we tell the shopper when
 *     their code is the thing being suppressed.
 *
 * 7.  Totals:
 *       ecoFeeCents  = ECO_FEE_CENTS_PER_TIRE × total TIRE quantity
 *                      (0 when `ecoFee: "in_store"`)
 *       taxCents     = HST 13% on (subtotal − discounts + eco fee)
 *       totalCents   = subtotal − discounts + eco fee + tax
 *
 *     `ecoFee: "in_store"` is for orders sent to Kaissa, which cannot carry the
 *     recycling fee: the shop charges it at the counter, so it is left out of
 *     the online total AND out of the online tax base. The fee's HST is charged
 *     in store along with it. Lines, discounts and subtotal are identical in
 *     both modes.
 *
 *     `installationCents` is a BREAKDOWN figure, not an addend: installation is
 *     an ordinary service line, so it is already inside `subtotalCents` and is
 *     already taxed there. Adding it again would double-charge. This matches
 *     `orders.installation_cents` in the schema, where every seeded order
 *     reconciles as subtotal − discount + eco + tax = total.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ROUNDING
 * ─────────────────────────────────────────────────────────────────────────────
 * Every rate is applied once, to a whole-cent base, rounding half away from
 * zero (see @/lib/money). Where one figure has to be spread over several units
 * — an order-level discount, a percentage capped by a maximum — it is spread
 * with a largest-remainder allocation that provably neither loses nor invents a
 * cent. The engine guarantees, for every cart:
 *
 *     Σ line.discounts        === discountTotalCents
 *     Σ result.discounts      === discountTotalCents
 *     Σ line.lineTotalCents   === subtotalCents − discountTotalCents
 *     line.lineTotalCents     >= 0   for every line
 */

import {
  ECO_FEE_CENTS_PER_TIRE,
  allocateCentsByWeight,
  formatCents,
  percentOfBps,
  taxOn,
} from "@/lib/money";

import { formatShopDate } from "./describe";
import {
  mergeTierConditions,
  normaliseCode,
  targetMatches,
  tierIsOrderWide,
  type BenefitRule,
  type ConditionRule,
  type CouponDefinition,
  type PromotionDefinition,
  type PromotionTier,
  type TargetRule,
} from "./rules";

/* ────────────────────────────────────────────────────────────────────────────
   The shared contract
   ──────────────────────────────────────────────────────────────────────────*/

export type CartLineInput = {
  productId: number;
  sku: string;
  qty: number;
  unitPriceCents: number;
  category: string;
  brand: string;
  kind: "tire" | "service";
};

export type AppliedDiscount = {
  promotionId: number;
  code: string | null;
  label: string;
  amountCents: number;
  scope: "line" | "order";
  sku: string | null;
};

export type PricedLine = CartLineInput & {
  lineSubtotalCents: number;
  discounts: AppliedDiscount[];
  lineTotalCents: number;
};

export type PriceResult = {
  lines: PricedLine[];
  subtotalCents: number;
  discounts: AppliedDiscount[];
  discountTotalCents: number;
  ecoFeeCents: number;
  /** Installation labour inside `subtotalCents`, post-discount. Not an addend. */
  installationCents: number;
  taxCents: number;
  totalCents: number;
  rejectedCodes: { code: string; reason: string }[];
};

/* ────────────────────────────────────────────────────────────────────────────
   What the engine needs to know beyond the cart itself
   ──────────────────────────────────────────────────────────────────────────*/

export type CustomerContext = {
  id: number | null;
  accountType: "retail" | "trade";
  /** Orders already placed and not cancelled. Drives the first_order audience. */
  priorOrderCount: number;
  /** promotionId → times this customer has already redeemed it. */
  promotionRedemptions: Readonly<Record<number, number>>;
  /** couponId → times this customer has already redeemed it. */
  couponRedemptions: Readonly<Record<number, number>>;
};

/**
 * Everything the evaluator reads that is not the cart. `repository.ts` builds
 * one of these from the database; the tests build one by hand, which is why
 * the evaluator itself never imports the database.
 */
export type PricingCatalog = {
  promotions: readonly PromotionDefinition[];
  coupons: readonly CouponDefinition[];
  customer: CustomerContext | null;
};

export type PriceCartInput = {
  lines: CartLineInput[];
  couponCodes?: string[];
  customerId?: number | null;
  now?: Date;
  /**
   * Supply the promotion catalogue instead of loading it. Used by the unit
   * tests and by the admin "what would this cart cost" preview; production
   * callers omit it and get the live catalogue.
   */
  catalog?: PricingCatalog;
  /**
   * "charge" (the default) adds the Ontario tire recycling fee to the order.
   * "in_store" leaves it, and its tax, for the shop to charge at the counter.
   */
  ecoFee?: EcoFeeMode;
};

export type EcoFeeMode = "charge" | "in_store";

/**
 * A shopper who is not signed in. The zero counters are NOT a licence: a
 * guest has no history the engine can count, so every gate that depends on
 * one — first order, once per customer, a code registered to one account —
 * refuses a guest outright (see `guestGate`) rather than reading these zeros
 * as "never used it". Reading them that way let one first-order code be used
 * on every order by checking out signed out.
 */
export const ANONYMOUS_CUSTOMER: CustomerContext = {
  id: null,
  accountType: "retail",
  priorOrderCount: 0,
  promotionRedemptions: {},
  couponRedemptions: {},
};

/* ────────────────────────────────────────────────────────────────────────────
   Entry points
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Price a cart. Loads the live promotion catalogue unless one is supplied.
 *
 * The database module is pulled in dynamically so that this file stays
 * importable — and testable — without a database connection.
 */
export async function priceCart(input: PriceCartInput): Promise<PriceResult> {
  const now = input.now ?? new Date();
  const codes = dedupeCodes(input.couponCodes);
  const catalog =
    input.catalog ??
    (await (async () => {
      const { loadPricingCatalog } = await import("./repository");
      return loadPricingCatalog({
        couponCodes: codes,
        customerId: input.customerId ?? null,
        now,
      });
    })());

  return priceCartWith(input, catalog);
}

/** The pure evaluator. Same result as `priceCart`, no IO, fully synchronous. */
export function priceCartWith(input: PriceCartInput, catalog: PricingCatalog): PriceResult {
  const nowMs = (input.now ?? new Date()).getTime();
  const customer = catalog.customer ?? ANONYMOUS_CUSTOMER;
  const requestedCodes = dedupeCodes(input.couponCodes);
  const ecoFee = resolveEcoFeeMode(input.ecoFee);
  const ledger = new Ledger(input.lines);

  const couponsByCode = new Map<string, CouponDefinition>();
  for (const coupon of catalog.coupons) couponsByCode.set(normaliseCode(coupon.code), coupon);

  /** Supplied codes we could resolve, keyed by the promotion they drive. */
  const couponForPromotion = new Map<number, CouponDefinition>();
  const codeStatus = new Map<string, string>(); // code → why it did not apply
  const appliedCodes = new Set<string>();

  for (const code of requestedCodes) {
    const coupon = couponsByCode.get(code);
    if (!coupon) {
      codeStatus.set(code, `We do not recognise the code ${code}.`);
      continue;
    }
    const holder = couponForPromotion.get(coupon.promotionId);
    if (holder) {
      codeStatus.set(code, `${code} cannot be combined with ${holder.code}.`);
      continue;
    }
    couponForPromotion.set(coupon.promotionId, coupon);
  }

  const candidates = [...catalog.promotions].sort(
    (a, b) => a.priority - b.priority || a.id - b.id,
  );

  let blockedBy: PromotionDefinition | null = null;
  let blockedReason: "exclusive" | "not_stackable" | null = null;

  for (const promo of candidates) {
    const coupon = couponForPromotion.get(promo.id) ?? null;

    if (blockedBy) {
      if (coupon) {
        codeStatus.set(
          coupon.code,
          blockedReason === "exclusive"
            ? `${coupon.code} cannot be combined with ${blockedBy.name}, which is already on this order.`
            : `${coupon.code} cannot be combined with ${blockedBy.name}.`,
        );
      }
      continue;
    }

    if (promo.requiresCode && !coupon) continue; // the shopper simply did not ask for it

    const gate = checkPromotionGates(promo, coupon, customer, nowMs);
    if (gate) {
      if (coupon) codeStatus.set(coupon.code, gate);
      continue;
    }

    const outcome = applyPromotion(promo, coupon, ledger);
    if (outcome.amountCents <= 0) {
      if (coupon) {
        codeStatus.set(
          coupon.code,
          outcome.reason ?? `${coupon.code} does not apply to anything in this cart.`,
        );
      }
      continue;
    }

    if (coupon) appliedCodes.add(coupon.code);
    if (promo.exclusive) {
      blockedBy = promo;
      blockedReason = "exclusive";
    } else if (!promo.stackable) {
      blockedBy = promo;
      blockedReason = "not_stackable";
    }
  }

  const rejectedCodes = requestedCodes
    .filter((code) => !appliedCodes.has(code))
    .map((code) => ({
      code,
      reason: codeStatus.get(code) ?? `${code} does not apply to anything in this cart.`,
    }));

  return ledger.finalise(rejectedCodes, ecoFee);
}

/** A mistyped mode must not silently fall back to charging, or to not charging. */
function resolveEcoFeeMode(mode: unknown): EcoFeeMode {
  if (mode === undefined || mode === "charge") return "charge";
  if (mode === "in_store") return "in_store";
  throw new TypeError(`ecoFee must be "charge" or "in_store", got ${String(mode)}`);
}

/* ────────────────────────────────────────────────────────────────────────────
   Gates
   ──────────────────────────────────────────────────────────────────────────*/

export type CodeVerdict = {
  code: string;
  promotionId: number | null;
  /** True when the code itself is good, whatever the basket happens to hold. */
  eligible: boolean;
  reason: string | null;
  /**
   * True when the only thing wrong is that the shopper is not signed in: the
   * code is live, but it is for first orders, once per customer, or one
   * account. The cart can say "sign in to use it" instead of "no".
   */
  requiresSignIn: boolean;
};

/**
 * Judge a code on its own terms — does it exist, is it running, has this
 * customer already used it — without looking at the cart.
 *
 * The cart layer needs this distinction: a code that is dead is refused and
 * never saved, while a live code that the basket does not yet qualify for is
 * kept, so it starts working when the shopper adds the second tire.
 */
export function inspectCode(rawCode: string, catalog: PricingCatalog, now?: Date): CodeVerdict {
  const code = normaliseCode(rawCode);
  const nowMs = (now ?? new Date()).getTime();
  const customer = catalog.customer ?? ANONYMOUS_CUSTOMER;

  const coupon = catalog.coupons.find((candidate) => normaliseCode(candidate.code) === code) ?? null;
  if (!coupon) {
    return {
      code,
      promotionId: null,
      eligible: false,
      reason: `We do not recognise the code ${code}.`,
      requiresSignIn: false,
    };
  }

  const promotion = catalog.promotions.find((candidate) => candidate.id === coupon.promotionId) ?? null;
  if (!promotion) {
    return {
      code,
      promotionId: null,
      eligible: false,
      reason: `${code} is no longer available.`,
      requiresSignIn: false,
    };
  }

  const gate = checkPromotionGates(promotion, coupon, customer, nowMs);
  /* The guest gate refused it, and a signed-in customer the offer is meant
     for would pass every other gate: signing in is the only thing missing. */
  const requiresSignIn =
    gate !== null &&
    customer.id == null &&
    gate === guestGate(promotion, coupon, customer, coupon.code) &&
    checkPromotionGates(promotion, coupon, signedInProbe(promotion, coupon), nowMs) === null;
  return { code, promotionId: promotion.id, eligible: gate === null, reason: gate, requiresSignIn };
}

/**
 * A signed-in retail customer with no redemptions who fits the offer's
 * audience: no prior orders for a first-order code, one for a returning-
 * customer code, and the owning account for a code registered to one. Used
 * only to ask "would this code work if the guest signed in?"; the verdict
 * carries no more than the guest's own refusal did.
 */
function signedInProbe(promotion: PromotionDefinition, coupon: CouponDefinition): CustomerContext {
  return {
    ...ANONYMOUS_CUSTOMER,
    id: coupon.restrictedToUserId ?? -1,
    priorOrderCount: promotion.audience === "returning" ? 1 : 0,
  };
}

/**
 * Decision 10a: guests cannot use first-order or per-customer offers. A guest
 * has no identity to count uses against, so the only honest answers are
 * "sign in" or, for an automatic offer, silence. Checked before any counter,
 * so the anonymous zeros are never read as "not used yet".
 */
function guestGate(
  promo: PromotionDefinition,
  coupon: CouponDefinition | null,
  customer: CustomerContext,
  name: string,
): string | null {
  if (customer.id != null) return null;
  if (promo.audience === "first_order") return `Sign in to use ${name}. It is for a customer's first order.`;
  if (promo.audience === "returning") return `Sign in to use ${name}. It is for returning customers.`;
  if (promo.perCustomerLimit != null || coupon?.perCustomerLimit != null) {
    return `Sign in to use ${name}. It is limited per customer.`;
  }
  if (coupon?.restrictedToUserId != null) return `Sign in to use ${coupon.code}.`;
  return null;
}

function checkPromotionGates(
  promo: PromotionDefinition,
  coupon: CouponDefinition | null,
  customer: CustomerContext,
  nowMs: number,
): string | null {
  const name = coupon ? coupon.code : promo.name;

  if (promo.status !== "active") return `${name} is no longer available.`;
  if (promo.startsAt != null && nowMs < promo.startsAt) {
    return `${name} starts on ${formatShopDate(promo.startsAt)}.`;
  }
  if (promo.endsAt != null && nowMs > promo.endsAt) {
    return `${name} expired on ${formatShopDate(promo.endsAt)}.`;
  }

  const guest = guestGate(promo, coupon, customer, name);
  if (guest) return guest;

  switch (promo.audience) {
    case "first_order":
      if (customer.priorOrderCount > 0) return `${name} is for first orders only.`;
      break;
    case "returning":
      if (customer.priorOrderCount < 1) return `${name} is for returning customers.`;
      break;
    case "trade":
      if (customer.accountType !== "trade") return `${name} is for trade accounts only.`;
      break;
    case "all":
      break;
  }

  if (promo.usageLimit != null && promo.usageCount >= promo.usageLimit) {
    return `${name} has reached its limit.`;
  }
  const usedByCustomer = customer.promotionRedemptions[promo.id] ?? 0;
  if (promo.perCustomerLimit != null && usedByCustomer >= promo.perCustomerLimit) {
    return `You have already used ${name}.`;
  }

  if (coupon) {
    const couponGate = checkCouponGates(coupon, customer, nowMs);
    if (couponGate) return couponGate;
  }

  return null;
}

function checkCouponGates(
  coupon: CouponDefinition,
  customer: CustomerContext,
  nowMs: number,
): string | null {
  if (!coupon.active) return `${coupon.code} is no longer active.`;
  if (coupon.startsAt != null && nowMs < coupon.startsAt) {
    return `${coupon.code} starts on ${formatShopDate(coupon.startsAt)}.`;
  }
  if (coupon.endsAt != null && nowMs > coupon.endsAt) {
    return `${coupon.code} expired on ${formatShopDate(coupon.endsAt)}.`;
  }
  if (coupon.restrictedToUserId != null && coupon.restrictedToUserId !== customer.id) {
    return `${coupon.code} is registered to another account.`;
  }
  if (coupon.usageLimit != null && coupon.usageCount >= coupon.usageLimit) {
    return `${coupon.code} has reached its limit.`;
  }
  const used = customer.couponRedemptions[coupon.id] ?? 0;
  if (coupon.perCustomerLimit != null && used >= coupon.perCustomerLimit) {
    return `You have already used ${coupon.code}.`;
  }
  return null;
}

/* ────────────────────────────────────────────────────────────────────────────
   The ledger — units, running discounts, and the final assembly
   ──────────────────────────────────────────────────────────────────────────*/

type Unit = {
  index: number;
  lineIndex: number;
  priceCents: number;
  discountCents: number;
  /** The promotion that consumed this unit. Claimed units are off the table. */
  claimedBy: number | null;
};

type LineState = {
  input: CartLineInput;
  lineSubtotalCents: number;
  discounts: AppliedDiscount[];
};

/** One promotion's computed effect, before it is committed. */
type Plan = {
  amountCents: number;
  /** unit index → cents. */
  unitAmounts: Map<number, number>;
  /** Unit indices this benefit consumes. Empty for order-scoped benefits. */
  claims: number[];
  /** Report as a single order-level discount rather than one entry per sku. */
  orderScoped: boolean;
  reason?: string;
};

const ZERO_PLAN = (reason?: string): Plan => ({
  amountCents: 0,
  unitAmounts: new Map(),
  claims: [],
  orderScoped: false,
  reason,
});

class Ledger {
  readonly lines: LineState[];
  readonly units: Unit[];
  readonly subtotalCents: number;
  private readonly applied: AppliedDiscount[] = [];

  constructor(inputs: readonly CartLineInput[]) {
    this.lines = inputs.map((input) => ({
      input,
      lineSubtotalCents: assertLine(input),
      discounts: [],
    }));

    this.units = [];
    this.lines.forEach((line, lineIndex) => {
      for (let n = 0; n < line.input.qty; n += 1) {
        this.units.push({
          index: this.units.length,
          lineIndex,
          priceCents: line.input.unitPriceCents,
          discountCents: 0,
          claimedBy: null,
        });
      }
    });

    this.subtotalCents = this.lines.reduce((total, line) => total + line.lineSubtotalCents, 0);
  }

  remainingOf(unitIndex: number): number {
    const unit = this.units[unitIndex];
    return unit.priceCents - unit.discountCents;
  }

  /** The shelf price of a unit, before any discount. */
  priceOf(unitIndex: number): number {
    return this.units[unitIndex].priceCents;
  }

  /** Value still chargeable across the whole order. */
  orderRemaining(): number {
    return this.units.reduce((total, unit) => total + (unit.priceCents - unit.discountCents), 0);
  }

  unclaimedMatching(predicate: (line: CartLineInput) => boolean): number[] {
    return this.units
      .filter((unit) => unit.claimedBy === null && predicate(this.lines[unit.lineIndex].input))
      .map((unit) => unit.index);
  }

  /** Cheapest first, ties broken by unit index so results are deterministic. */
  sortByRemainingAsc(unitIndices: readonly number[]): number[] {
    return [...unitIndices].sort(
      (a, b) => this.remainingOf(a) - this.remainingOf(b) || a - b,
    );
  }

  commit(plan: Plan, promo: PromotionDefinition, coupon: CouponDefinition | null): void {
    const label = coupon ? `${coupon.code} — ${promo.name}` : promo.name;
    const perLine = new Map<number, number>();

    for (const [unitIndex, cents] of plan.unitAmounts) {
      if (cents <= 0) continue;
      const unit = this.units[unitIndex];
      unit.discountCents += cents;
      perLine.set(unit.lineIndex, (perLine.get(unit.lineIndex) ?? 0) + cents);
    }
    for (const unitIndex of plan.claims) {
      this.units[unitIndex].claimedBy = promo.id;
    }

    if (plan.orderScoped) {
      // One order-level entry for the invoice, plus the per-line slices that
      // keep every line total consistent with it.
      this.applied.push({
        promotionId: promo.id,
        code: coupon?.code ?? null,
        label,
        amountCents: plan.amountCents,
        scope: "order",
        sku: null,
      });
      for (const [lineIndex, cents] of perLine) {
        this.lines[lineIndex].discounts.push({
          promotionId: promo.id,
          code: coupon?.code ?? null,
          label,
          amountCents: cents,
          scope: "order",
          sku: this.lines[lineIndex].input.sku,
        });
      }
      return;
    }

    for (const [lineIndex, cents] of perLine) {
      const entry: AppliedDiscount = {
        promotionId: promo.id,
        code: coupon?.code ?? null,
        label,
        amountCents: cents,
        scope: "line",
        sku: this.lines[lineIndex].input.sku,
      };
      this.applied.push(entry);
      this.lines[lineIndex].discounts.push({ ...entry });
    }
  }

  finalise(rejectedCodes: { code: string; reason: string }[], ecoFee: EcoFeeMode): PriceResult {
    const lineDiscountTotals = this.lines.map((_, lineIndex) =>
      this.units
        .filter((unit) => unit.lineIndex === lineIndex)
        .reduce((total, unit) => total + unit.discountCents, 0),
    );

    const lines: PricedLine[] = this.lines.map((line, lineIndex) => ({
      ...line.input,
      lineSubtotalCents: line.lineSubtotalCents,
      discounts: line.discounts,
      lineTotalCents: line.lineSubtotalCents - lineDiscountTotals[lineIndex],
    }));

    const discountTotalCents = lineDiscountTotals.reduce((total, cents) => total + cents, 0);
    const tireQty = this.lines.reduce(
      (total, line) => total + (line.input.kind === "tire" ? line.input.qty : 0),
      0,
    );
    const ecoFeeCents = ecoFee === "in_store" ? 0 : tireQty * ECO_FEE_CENTS_PER_TIRE;
    const installationCents = lines.reduce(
      (total, line) =>
        total + (line.kind === "service" && line.category === "install" ? line.lineTotalCents : 0),
      0,
    );

    const taxableCents = this.subtotalCents - discountTotalCents + ecoFeeCents;
    const taxCents = taxOn(taxableCents);

    return {
      lines,
      subtotalCents: this.subtotalCents,
      discounts: this.applied,
      discountTotalCents,
      ecoFeeCents,
      installationCents,
      taxCents,
      totalCents: taxableCents + taxCents,
      rejectedCodes,
    };
  }
}

function assertLine(line: CartLineInput): number {
  if (!Number.isInteger(line.qty) || line.qty < 0) {
    throw new TypeError(`cart line ${line.sku}: qty must be a non-negative integer, got ${line.qty}`);
  }
  if (!Number.isInteger(line.unitPriceCents) || line.unitPriceCents < 0) {
    throw new TypeError(
      `cart line ${line.sku}: unitPriceCents must be a non-negative integer of cents, got ${line.unitPriceCents}`,
    );
  }
  return line.qty * line.unitPriceCents;
}

/* ────────────────────────────────────────────────────────────────────────────
   Applying one promotion
   ──────────────────────────────────────────────────────────────────────────*/

function applyPromotion(
  promo: PromotionDefinition,
  coupon: CouponDefinition | null,
  ledger: Ledger,
): { amountCents: number; reason?: string } {
  let firstReason: string | undefined;

  // Ladder rungs are richest-first; the first that produces money wins.
  for (const tier of promo.tiers) {
    const plan = planTier(promo, tier, ledger, coupon);
    if (plan.amountCents > 0) {
      ledger.commit(plan, promo, coupon);
      return { amountCents: plan.amountCents };
    }
    firstReason ??= plan.reason;
  }

  return { amountCents: 0, reason: firstReason };
}

function poolForTarget(target: TargetRule, ledger: Ledger): number[] {
  return ledger.unclaimedMatching((line) => targetMatches(target, line));
}

function poolForTier(tier: PromotionTier, ledger: Ledger): number[] {
  if (tier.targets.length === 0) return ledger.unclaimedMatching(() => true);
  return ledger.unclaimedMatching((line) => tier.targets.some((t) => targetMatches(t, line)));
}

function planTier(
  promo: PromotionDefinition,
  tier: PromotionTier,
  ledger: Ledger,
  coupon: CouponDefinition | null,
): Plan {
  const name = coupon ? coupon.code : promo.name;
  const condition = mergeTierConditions(tier);
  const targeted = poolForTier(tier, ledger);

  // Each target may carry its own minimum — a bundle's "four winter tires AND
  // four mount-and-balances" is two targets with minQty 4 apiece.
  for (const target of tier.targets) {
    if (target.minQty == null) continue;
    const have = poolForTarget(target, ledger).length;
    if (have < target.minQty) {
      return ZERO_PLAN(shortfallReason(name, target, target.minQty - have));
    }
  }

  const gate = checkTierConditions(name, tier, condition, targeted, ledger);
  if (gate) return ZERO_PLAN(gate);

  const plans: Plan[] = [];
  for (const benefit of tier.benefits) {
    if (benefit.kind === "fixed_price") {
      plans.push(planBundle(tier, benefit, ledger, name));
    } else if (benefit.kind === "free_service") {
      plans.push(planFreeService(benefit, targeted, ledger, name));
    } else if (condition.buyQty != null) {
      plans.push(planBogo(condition, benefit, targeted, ledger, name));
    } else {
      plans.push(planPlain(tier, benefit, targeted, ledger, name));
    }
  }

  return mergePlans(plans, ledger);
}

function checkTierConditions(
  name: string,
  tier: PromotionTier,
  condition: ConditionRule,
  targeted: readonly number[],
  ledger: Ledger,
): string | null {
  const qty = targeted.length;

  if (condition.minQty != null && qty < condition.minQty) {
    const short = condition.minQty - qty;
    return `${name} needs ${condition.minQty} qualifying items — add ${short} more.`;
  }
  // maxQty is a hard ceiling on a quantity-tier rung ("4 to 5 tires"), but on a
  // BOGO it means "this many units may take part", which planBogo handles.
  if (condition.buyQty == null && condition.maxQty != null && qty > condition.maxQty) {
    return `${name} covers up to ${condition.maxQty} items.`;
  }

  if (condition.minSubtotalCents != null) {
    const base = tierIsOrderWide(tier)
      ? ledger.orderRemaining()
      : targeted.reduce((total, index) => total + ledger.remainingOf(index), 0);
    if (base < condition.minSubtotalCents) {
      const short = condition.minSubtotalCents - base;
      return `${name} starts at ${formatCents(condition.minSubtotalCents)} — spend ${formatCents(short)} more.`;
    }
  }

  return null;
}

function shortfallReason(name: string, target: TargetRule, short: number): string {
  const what = target.values.length > 0 ? target.values.join(" or ") : "qualifying";
  const items = short === 1 ? "item" : "items";
  return `${name} needs ${short} more ${what} ${items}.`;
}

function mergePlans(plans: readonly Plan[], ledger: Ledger): Plan {
  const positive = plans.filter((plan) => plan.amountCents > 0);
  if (positive.length === 0) {
    return ZERO_PLAN(plans.find((plan) => plan.reason)?.reason);
  }
  // A tier whose benefits are a mix of order- and line-scoped is reported as
  // order-scoped: the money spans more than one sku either way.
  const orderScoped = positive.some((plan) => plan.orderScoped);
  const unitAmounts = new Map<number, number>();
  const claims: number[] = [];
  for (const plan of positive) {
    for (const [unitIndex, cents] of plan.unitAmounts) {
      unitAmounts.set(unitIndex, (unitAmounts.get(unitIndex) ?? 0) + cents);
    }
    claims.push(...plan.claims);
  }

  /* Every planner caps its own benefit against what a unit is still worth, but
     two benefits on the same tier cap independently — so summing them can hand
     back more than the unit costs (a $200 tire yielding $300 off). Re-cap per
     unit here, and derive the total from the capped map rather than trusting
     the planners' own sums. Both scopes populate unitAmounts (an order-scoped
     benefit spreads itself across its targeted units), so this total is exact. */
  let amountCents = 0;
  for (const [unitIndex, cents] of unitAmounts) {
    const capped = Math.min(cents, ledger.remainingOf(unitIndex));
    if (capped > 0) {
      unitAmounts.set(unitIndex, capped);
      amountCents += capped;
    } else {
      unitAmounts.delete(unitIndex);
    }
  }
  if (amountCents <= 0) return ZERO_PLAN(plans.find((plan) => plan.reason)?.reason);

  return { amountCents, unitAmounts, claims, orderScoped };
}

/* ── benefit planners ─────────────────────────────────────────────────────*/

/**
 * Percent / amount / free, applied to each targeted unit, to the cheapest or
 * most expensive N of them, or to the order as a whole.
 */
function planPlain(
  tier: PromotionTier,
  benefit: BenefitRule,
  targeted: readonly number[],
  ledger: Ledger,
  name: string,
): Plan {
  if (targeted.length === 0) return ZERO_PLAN(`${name} does not apply to anything in this cart.`);

  if (benefit.applyTo === "order") {
    const base = tierIsOrderWide(tier)
      ? ledger.orderRemaining()
      : targeted.reduce((total, index) => total + ledger.remainingOf(index), 0);
    if (base <= 0) return ZERO_PLAN(`${name} has nothing left to discount.`);

    let amount: number;
    switch (benefit.kind) {
      case "percent":
        amount = percentOfBps(base, benefit.percentBps ?? 0);
        break;
      case "amount":
        amount = benefit.amountCents ?? 0;
        break;
      default:
        amount = base; // an order-wide "free" is the whole targeted set
    }
    if (benefit.maxDiscountCents != null) amount = Math.min(amount, benefit.maxDiscountCents);
    amount = Math.min(amount, base);
    if (amount <= 0) return ZERO_PLAN(`${name} does not apply to anything in this cart.`);

    // Spread over the targeted units so every line total stays truthful. An
    // order-scoped benefit deliberately claims nothing: this is the mechanic
    // that is allowed to stack.
    const capacities = targeted.map((index) => ledger.remainingOf(index));
    const shares = distributeCapped(amount, capacities);
    const unitAmounts = new Map<number, number>();
    targeted.forEach((index, i) => {
      if (shares[i] > 0) unitAmounts.set(index, shares[i]);
    });
    return { amountCents: amount, unitAmounts, claims: [], orderScoped: true };
  }

  let selected: number[];
  if (benefit.applyTo === "each") {
    selected = [...targeted];
  } else {
    const sorted = ledger.sortByRemainingAsc(targeted);
    if (benefit.applyTo === "most_expensive") sorted.reverse();
    selected = sorted.slice(0, Math.max(1, benefit.getQty ?? 1));
  }

  return lineScopedPlan(selected, benefit, ledger, name);
}

/**
 * Buy X get Y at N% off, applied per qualifying GROUP. Four tires under "buy
 * one get one at 50%" is two groups, so two tires are discounted — and it is
 * always the cheapest units that get the money off.
 */
function planBogo(
  condition: ConditionRule,
  benefit: BenefitRule,
  targeted: readonly number[],
  ledger: Ledger,
  name: string,
): Plan {
  const buyQty = Math.max(1, condition.buyQty ?? 1);
  const getQty = Math.max(1, benefit.getQty ?? 1);
  const groupSize = buyQty + getQty;

  let pool = ledger.sortByRemainingAsc(targeted);
  if (condition.maxQty != null) pool = pool.slice(0, condition.maxQty);

  if (pool.length < groupSize) {
    const short = groupSize - pool.length;
    const items = short === 1 ? "item" : "items";
    return ZERO_PLAN(`${name} needs ${groupSize} qualifying items — add ${short} more ${items}.`);
  }

  const groups = Math.floor(pool.length / groupSize);
  const selected = pool.slice(0, groups * getQty); // the cheapest qualifying units
  return lineScopedPlan(selected, benefit, ledger, name);
}

/**
 * A set price for a combination — four winter tires plus four
 * mount-and-balances for $899. Repeats while there is enough in the cart to
 * form another complete set.
 */
function planBundle(
  tier: PromotionTier,
  benefit: BenefitRule,
  ledger: Ledger,
  name: string,
): Plan {
  const fixedPriceCents = benefit.fixedPriceCents ?? 0;
  const components =
    tier.targets.length > 0
      ? tier.targets
      : ([
          {
            id: 0,
            scope: "order",
            selectorKind: "any",
            comparator: "eq",
            values: [],
            minQty: null,
            sortOrder: 0,
          },
        ] satisfies TargetRule[]);

  // Assign units to components in rule order so a unit that satisfies two
  // components is only ever counted once.
  const taken = new Set<number>();
  const queues: { need: number; queue: number[] }[] = [];
  for (const component of components) {
    const available = ledger
      .sortByRemainingAsc(poolForTarget(component, ledger))
      .filter((index) => !taken.has(index));
    for (const index of available) taken.add(index);
    queues.push({ need: Math.max(1, component.minQty ?? 1), queue: available });
  }

  const sets = Math.min(...queues.map(({ need, queue }) => Math.floor(queue.length / need)));
  if (!Number.isFinite(sets) || sets < 1) {
    return ZERO_PLAN(`${name} needs a complete set — this cart is short.`);
  }

  const unitAmounts = new Map<number, number>();
  const claims: number[] = [];
  let amountCents = 0;

  for (let set = 0; set < sets; set += 1) {
    const members: number[] = [];
    for (const component of queues) {
      members.push(...component.queue.splice(0, component.need));
    }
    const setValue = members.reduce((total, index) => total + ledger.remainingOf(index), 0);
    const discount = Math.max(0, setValue - fixedPriceCents);
    if (discount === 0) continue; // this set is already cheaper than the set price

    const shares = distributeCapped(
      discount,
      members.map((index) => ledger.remainingOf(index)),
    );
    members.forEach((index, i) => {
      if (shares[i] > 0) unitAmounts.set(index, (unitAmounts.get(index) ?? 0) + shares[i]);
    });
    claims.push(...members);
    amountCents += discount;
  }

  if (amountCents <= 0) {
    return ZERO_PLAN(`${name} is not cheaper than what is already in this cart.`);
  }

  const capped = applyCap(unitAmounts, benefit.maxDiscountCents);
  // A set price spans several SKUs, so it reads as one order-level line on the
  // invoice rather than a scatter of per-sku entries.
  return { amountCents: capped.total, unitAmounts: capped.amounts, claims, orderScoped: true };
}

/** "Spend $600 and installation is on us" — a named SKU, up to N units, free. */
function planFreeService(
  benefit: BenefitRule,
  targeted: readonly number[],
  ledger: Ledger,
  name: string,
): Plan {
  const freeSku = benefit.freeSku?.trim().toLowerCase();
  if (!freeSku) return ZERO_PLAN(`${name} is misconfigured: no service to give away.`);

  const matching = targeted.filter(
    (index) => ledger.lines[ledger.units[index].lineIndex].input.sku.trim().toLowerCase() === freeSku,
  );
  if (matching.length === 0) {
    return ZERO_PLAN(`${name} covers ${benefit.freeSku}, which is not on this order.`);
  }

  const selected = ledger.sortByRemainingAsc(matching).slice(0, Math.max(1, benefit.getQty ?? 1));
  return lineScopedPlan(selected, { ...benefit, kind: "free" }, ledger, name);
}

/**
 * Turn a chosen set of units into per-unit amounts.
 *
 * Percentages are worked out per LINE, not per unit, then spread back across
 * that line's units. 15% of a $879.80 line is $131.97; four separate 15%-of-a-
 * unit roundings would come to $131.96. The line figure is the one the shopper
 * sees, so the line figure is the one that has to be exact.
 */
function lineScopedPlan(
  selected: readonly number[],
  benefit: BenefitRule,
  ledger: Ledger,
  name: string,
): Plan {
  if (selected.length === 0) return ZERO_PLAN(`${name} does not apply to anything in this cart.`);

  const amounts = new Map<number, number>();

  if (benefit.kind === "percent") {
    const byLine = new Map<number, number[]>();
    for (const index of selected) {
      const lineIndex = ledger.units[index].lineIndex;
      const bucket = byLine.get(lineIndex);
      if (bucket) bucket.push(index);
      else byLine.set(lineIndex, [index]);
    }
    for (const indices of byLine.values()) {
      const capacities = indices.map((index) => ledger.remainingOf(index));
      // A line-level percentage is quoted against the price on the shelf, not
      // against whatever an order-level offer has already taken off: "15% off
      // Torch tires" has to come to 15% of the Torch tires. The figure is then
      // clamped to what is actually left on those units, so stacking an
      // order-level discount underneath it can never push a line below zero.
      const listBase = indices.reduce((total, index) => total + ledger.priceOf(index), 0);
      const lineDiscount = percentOfBps(listBase, benefit.percentBps ?? 0);
      const shares = distributeCapped(lineDiscount, capacities);
      indices.forEach((index, i) => {
        if (shares[i] > 0) amounts.set(index, shares[i]);
      });
    }
  } else {
    for (const index of selected) {
      const remaining = ledger.remainingOf(index);
      const cents =
        benefit.kind === "amount" ? Math.min(remaining, benefit.amountCents ?? 0) : remaining;
      if (cents > 0) amounts.set(index, cents);
    }
  }

  const capped = applyCap(amounts, benefit.maxDiscountCents);
  if (capped.total <= 0) return ZERO_PLAN(`${name} does not apply to anything in this cart.`);

  // Every unit that took part is consumed, discount or not: it has had this
  // promotion's benefit and may not receive another one.
  return {
    amountCents: capped.total,
    unitAmounts: capped.amounts,
    claims: [...selected],
    orderScoped: false,
  };
}

/** Scale a set of per-unit amounts down to a promotion-wide ceiling. */
function applyCap(
  amounts: Map<number, number>,
  maxDiscountCents: number | null,
): { amounts: Map<number, number>; total: number } {
  const entries = [...amounts.entries()];
  const total = entries.reduce((sum, [, cents]) => sum + cents, 0);
  if (maxDiscountCents == null || total <= maxDiscountCents) return { amounts, total };

  const shares = distributeCapped(
    Math.max(0, maxDiscountCents),
    entries.map(([, cents]) => cents),
  );
  const capped = new Map<number, number>();
  let cappedTotal = 0;
  entries.forEach(([index], i) => {
    if (shares[i] > 0) {
      capped.set(index, shares[i]);
      cappedTotal += shares[i];
    }
  });
  return { amounts: capped, total: cappedTotal };
}

/* ────────────────────────────────────────────────────────────────────────────
   Allocation
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Split `amount` across buckets in proportion to `capacities`, never giving a
 * bucket more than its capacity and never losing or inventing a cent.
 *
 * `allocateCentsByWeight` handles the proportional split exactly; the repair
 * pass below moves any cent that landed on a bucket already at its ceiling
 * onto a bucket with room. Because the caller always clamps `amount` to the
 * total capacity first, the repair always finds room and the returned array
 * always sums to `amount`.
 */
function distributeCapped(amount: number, capacities: readonly number[]): number[] {
  const caps = capacities.map((cents) => Math.max(0, cents));
  const capacity = caps.reduce((total, cents) => total + cents, 0);
  if (amount <= 0 || capacity <= 0) return caps.map(() => 0);
  if (amount >= capacity) return caps.slice();

  const shares = allocateCentsByWeight(amount, caps);
  let overflow = 0;
  for (let i = 0; i < shares.length; i += 1) {
    if (shares[i] < 0) {
      overflow += shares[i];
      shares[i] = 0;
    } else if (shares[i] > caps[i]) {
      overflow += shares[i] - caps[i];
      shares[i] = caps[i];
    }
  }
  while (overflow > 0) {
    let best = -1;
    let bestSlack = 0;
    for (let i = 0; i < shares.length; i += 1) {
      const slack = caps[i] - shares[i];
      if (slack > bestSlack) {
        bestSlack = slack;
        best = i;
      }
    }
    if (best < 0) break;
    const give = Math.min(overflow, bestSlack);
    shares[best] += give;
    overflow -= give;
  }
  return shares;
}

/* ────────────────────────────────────────────────────────────────────────────
   Small helpers other modules use
   ──────────────────────────────────────────────────────────────────────────*/

/** Uppercase, de-whitespaced, de-duplicated, order preserved. */
export function dedupeCodes(codes: readonly string[] | undefined): string[] {
  if (!codes || codes.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of codes) {
    const code = normaliseCode(raw);
    if (code === "" || seen.has(code)) continue;
    seen.add(code);
    out.push(code);
  }
  return out;
}

/** Total physical tires in a cart. The eco fee and the install line follow it. */
export function tireQuantity(lines: readonly CartLineInput[]): number {
  return lines.reduce((total, line) => total + (line.kind === "tire" ? line.qty : 0), 0);
}

/** An empty, internally consistent result. Handy for an empty-cart render. */
export function emptyPriceResult(): PriceResult {
  return {
    lines: [],
    subtotalCents: 0,
    discounts: [],
    discountTotalCents: 0,
    ecoFeeCents: 0,
    installationCents: 0,
    taxCents: 0,
    totalCents: 0,
    rejectedCodes: [],
  };
}
