/**
 * Shapes shared between the admin's queries, its server actions and its forms.
 *
 * Kept in their own module because `actions.ts` carries "use server", and every
 * export of such a file becomes a callable endpoint — types have no business
 * being one.
 */

import type {
  AppointmentStatus,
  AppointmentType,
  BenefitApplyTo,
  BenefitKind,
  EmailKind,
  OrderStatus,
  PromotionAudience,
  PromotionStatus,
  PromotionType,
  RuleScope,
  StorageStatus,
} from "@/db/enums";

/* ────────────────────────────────────────────────────────────────────────────
   The promotion draft
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * One flat object covering every mechanic the engine supports.
 *
 * The database models a promotion as a header plus typed `target` / `condition`
 * / `benefit` rule rows, which is right for evaluation and wrong for a form.
 * This is the form's view of it: everything the owner can set, in one shape,
 * with the fields that do not apply to the chosen `type` simply ignored on
 * save. `promotionToDraft` reads a stored promotion into this shape and
 * `draftToRules` writes it back out, so the round trip is lossless for
 * everything the editor is allowed to express.
 *
 * Money is cents. Percentages are basis points — 1500 is 15% — because the
 * engine stores them that way and a percentage that round-trips through a float
 * is a percentage that eventually costs a cent.
 */
export type PromotionDraft = {
  name: string;
  slug: string;
  description: string;
  type: PromotionType;
  status: PromotionStatus;
  audience: PromotionAudience;
  /** Lower runs first and wins ties. */
  priority: number;
  stackable: boolean;
  exclusive: boolean;

  requiresCode: boolean;
  /** Uppercased on save. Ignored unless `requiresCode`. */
  couponCode: string;
  couponUsageLimit: number | null;
  couponPerCustomerLimit: number | null;

  usageLimit: number | null;
  perCustomerLimit: number | null;

  /** `YYYY-MM-DD` in shop time, or "" for open-ended. */
  startsOn: string;
  endsOn: string;

  badgeLabel: string;
  termsText: string;

  /** What the promotion looks at. */
  targetScope: RuleScope;
  /** Category slug, brand slug, SKU or product kind — read per `targetScope`. */
  targetValue: string;

  /** What has to be true before it fires. */
  minQty: number | null;
  maxQty: number | null;
  minSubtotalCents: number | null;
  /** BOGO: how many go through at full price first. */
  buyQty: number | null;

  /** What the customer gets. */
  benefitKind: BenefitKind;
  percentBps: number | null;
  amountCents: number | null;
  fixedPriceCents: number | null;
  /** BOGO / threshold reward: how many units the benefit covers. */
  getQty: number | null;
  freeSku: string;
  applyTo: BenefitApplyTo;
  maxDiscountCents: number | null;

  /** Quantity ladders: a second rung, e.g. four save $80, six save $150. */
  tier2Enabled: boolean;
  tier2MinQty: number | null;
  tier2AmountCents: number | null;

  /** Bundles pair the tire target with a service; this is that second target. */
  bundleSku: string;
  bundleMinQty: number | null;
};

/** What every mutating server action hands back to `useActionState`. */
export type ActionState = {
  ok: boolean;
  message: string | null;
  error: string | null;
};

export const IDLE_ACTION_STATE: ActionState = { ok: false, message: null, error: null };

export type PromotionFormState = {
  ok: boolean;
  /** Field name -> message. Rendered under the field. */
  errors: Record<string, string>;
  message: string | null;
};

export const EMPTY_PROMOTION_FORM_STATE: PromotionFormState = {
  ok: false,
  errors: {},
  message: null,
};

/* ────────────────────────────────────────────────────────────────────────────
   The simulator
   ──────────────────────────────────────────────────────────────────────────*/

export type SimulatorLineInput = { sku: string; qty: number };

export type SimulatorRequest = {
  lines: SimulatorLineInput[];
  couponCodes: string[];
  /** null runs the basket as a signed-out shopper. */
  customerId: number | null;
};

/**
 * What the simulator can be pointed at. Lives here rather than in `queries.ts`
 * so client components can import the type without pulling a server-only
 * module into their import graph.
 */
export type SimulatorCatalogue = {
  products: {
    sku: string;
    name: string;
    kind: string;
    category: string;
    brandName: string | null;
    sizeCode: string | null;
    priceCents: number;
  }[];
  /**
   * Every active product, of which `products` is the first SIMULATOR_PRODUCTS
   * (rule SKUs and non-tire lines first). Greater than `products.length`
   * means the pickers are not showing the whole catalogue.
   */
  productTotal: number;
  customers: { id: number; name: string; accountType: string; orderCount: number }[];
  codes: string[];
};

export type SimulatorLineResult = {
  sku: string;
  name: string;
  kind: string;
  qty: number;
  unitPriceCents: number;
  lineSubtotalCents: number;
  lineTotalCents: number;
  discounts: { label: string; code: string | null; amountCents: number }[];
};

export type SimulatorResult = {
  ok: boolean;
  error: string | null;
  lines: SimulatorLineResult[];
  orderDiscounts: { label: string; code: string | null; amountCents: number }[];
  subtotalCents: number;
  discountTotalCents: number;
  ecoFeeCents: number;
  installationCents: number;
  taxCents: number;
  totalCents: number;
  rejectedCodes: { code: string; reason: string }[];
  /** Context line: which shopper the engine was told it was pricing for. */
  shopperLabel: string;
};

export const IDLE_SIMULATION: SimulatorResult = {
  ok: false,
  error: null,
  lines: [],
  orderDiscounts: [],
  subtotalCents: 0,
  discountTotalCents: 0,
  ecoFeeCents: 0,
  installationCents: 0,
  taxCents: 0,
  totalCents: 0,
  rejectedCodes: [],
  shopperLabel: "Signed-out shopper",
};

/* ────────────────────────────────────────────────────────────────────────────
   List filters
   ──────────────────────────────────────────────────────────────────────────*/

export type OrderSort = "recent" | "oldest" | "highest" | "lowest";

export type OrderFilters = {
  status: OrderStatus | "all";
  from: string;
  to: string;
  query: string;
  minAmount: string;
  maxAmount: string;
  sort: OrderSort;
  page: number;
};

export type CustomerSort = "orders" | "value" | "aov" | "recent" | "name";

export type CustomerFilters = {
  sort: CustomerSort;
  query: string;
  page: number;
  /** "closed" lists closed (de-identified) accounts. Honoured for the owner only. */
  view: "open" | "closed";
};

export type ProductSort = "sku" | "name" | "price" | "stock" | "sold" | "revenue" | "margin";

export type ProductFilters = {
  kind: "all" | "tire" | "service";
  category: string;
  brand: string;
  query: string;
  stock: "all" | "low" | "out";
  sort: ProductSort;
  page: number;
};

export type StorageFilters = {
  /** "live" (the default) is every contract holding or about to hold a set. */
  status: StorageStatus | "live" | "all";
  season: "all" | "winter" | "summer";
  query: string;
  page: number;
};

export type AppointmentFilters = {
  window: "upcoming" | "past" | "all";
  type: AppointmentType | "all";
  status: AppointmentStatus | "all";
  page: number;
};

export type OutboxFilters = {
  kind: EmailKind | "all";
  query: string;
  page: number;
};

export type ChatListFilters = {
  page: number;
};
