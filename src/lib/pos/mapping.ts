/**
 * Fahrenheit Tire — translation between our rows and the canonical POS DTOs.
 *
 * This is the ONLY module that knows both vocabularies. Route handlers,
 * `outbox.ts` and adapters all speak canonical; the database speaks its own
 * shape. Keeping the translation in one file is what makes the boundary
 * moveable: when the client names their POS, the changes land in an adapter
 * and, at most, in the two `...FromPos` translators here.
 *
 * Everything in this file is pure. It reads no globals and writes no rows —
 * the `...PatchFrom...` functions return a plain object for the caller to
 * apply, so a route can diff, log and audit before it commits anything.
 */

import {
  parseJsonArray,
  type InventoryMovement,
  type InventoryReason,
  type Order,
  type OrderDiscount,
  type OrderLine,
  type OrderStatus,
  type Product,
  type User,
  type Vehicle,
} from "@/db";
import { ECO_FEE_CENTS_PER_TIRE } from "@/lib/money";

import {
  DEFAULT_LOCATION_CODE,
  type PosCustomer,
  type PosCustomerUpsert,
  type PosDiscountLine,
  type PosFulfilment,
  type PosInventoryMovement,
  type PosInventoryLevel,
  type PosInventoryReason,
  type PosOrder,
  type PosOrderLine,
  type PosOrderStatus,
  type PosOrderTotals,
  type PosProduct,
  type PosProductKind,
  type PosProductUpsert,
  type PosSyncState,
} from "./types";

/* ────────────────────────────────────────────────────────────────────────────
   Scalars
   ──────────────────────────────────────────────────────────────────────────*/

/** Unix ms to ISO-8601 UTC. The wire format never carries epoch numbers. */
export function toIso(ms: number): string;
export function toIso(ms: number | null | undefined): string | null;
export function toIso(ms: number | null | undefined): string | null {
  if (ms == null) return null;
  return new Date(ms).toISOString();
}

/**
 * A record's conflict-resolution version. It is the row's `updated_at` in
 * unix ms: monotonic per record, needs no extra column, and comparable
 * against whatever integer revision a POS keeps as long as both sides only
 * ever ask "is mine newer".
 */
export function versionOf(updatedAt: number): number {
  return updatedAt;
}

const SYNC_STATES = new Set<PosSyncState>(["local", "pending", "synced", "conflict", "error"]);

/** `sync_state` is TEXT in SQLite; anything unexpected reads as `local`. */
export function toPosSyncState(value: string | null | undefined): PosSyncState {
  return value != null && SYNC_STATES.has(value as PosSyncState)
    ? (value as PosSyncState)
    : "local";
}

function toProductKind(kind: string): PosProductKind {
  return kind === "service" ? "service" : "tire";
}

/* ────────────────────────────────────────────────────────────────────────────
   Enumeration translation

   Both directions are exhaustive maps rather than `as` casts, so adding a
   status to either vocabulary is a compile error here rather than a silent
   pass-through of a word the other side has never heard of.
   ──────────────────────────────────────────────────────────────────────────*/

const ORDER_STATUS_TO_POS: Record<OrderStatus, PosOrderStatus> = {
  pending: "open",
  paid: "paid",
  scheduled: "scheduled",
  in_service: "in_progress",
  fulfilled: "completed",
  cancelled: "cancelled",
  refunded: "refunded",
};

const ORDER_STATUS_FROM_POS: Record<PosOrderStatus, OrderStatus> = {
  open: "pending",
  paid: "paid",
  scheduled: "scheduled",
  in_progress: "in_service",
  completed: "fulfilled",
  cancelled: "cancelled",
  refunded: "refunded",
};

export function orderStatusToPos(status: string): PosOrderStatus {
  return ORDER_STATUS_TO_POS[status as OrderStatus] ?? "open";
}

export function orderStatusFromPos(status: PosOrderStatus): OrderStatus {
  return ORDER_STATUS_FROM_POS[status];
}

const INVENTORY_REASON_TO_POS: Record<InventoryReason, PosInventoryReason> = {
  receive: "receipt",
  sale: "sale",
  return: "return",
  adjustment: "adjustment",
  damage: "damage",
  transfer: "transfer",
  count: "count",
  reserve: "reserve",
  release: "release",
};

const INVENTORY_REASON_FROM_POS: Record<PosInventoryReason, InventoryReason> = {
  receipt: "receive",
  sale: "sale",
  return: "return",
  adjustment: "adjustment",
  damage: "damage",
  transfer: "transfer",
  count: "count",
  reserve: "reserve",
  release: "release",
};

export function inventoryReasonToPos(reason: string): PosInventoryReason {
  return INVENTORY_REASON_TO_POS[reason as InventoryReason] ?? "adjustment";
}

export function inventoryReasonFromPos(reason: PosInventoryReason): InventoryReason {
  return INVENTORY_REASON_FROM_POS[reason];
}

const FULFILMENTS = new Set<PosFulfilment>(["install", "pickup", "ship", "storage"]);

export function fulfilmentToPos(value: string): PosFulfilment {
  return FULFILMENTS.has(value as PosFulfilment) ? (value as PosFulfilment) : "pickup";
}

/* ────────────────────────────────────────────────────────────────────────────
   Products
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * `includeCost` is threaded from the API key's scopes. When it is false the
 * cost keys are **absent**, not null — absent means "not permitted to see it",
 * null means "we do not know it", and an integrator needs to tell those apart.
 */
export interface PosProjection {
  includeCost: boolean;
  locationCode?: string;
}

export interface BrandRef {
  slug: string;
  name: string;
}

/** Ontario stewardship fee, charged per physical tire and never on labour. */
export function ecoFeeForKind(kind: string): number {
  return kind === "tire" ? ECO_FEE_CENTS_PER_TIRE : 0;
}

export function toPosProduct(
  product: Product,
  brand: BrandRef | null,
  projection: PosProjection,
): PosProduct {
  const kind = toProductKind(product.kind);
  const isTire = kind === "tire";

  const pricing: PosProduct["pricing"] = {
    currency: "CAD",
    priceCents: product.priceCents,
    compareAtCents: product.compareAtCents ?? null,
    taxable: true,
    ecoFeeCents: ecoFeeForKind(product.kind),
    unit: product.unit,
  };
  if (projection.includeCost) pricing.costCents = product.costCents ?? null;

  return {
    id: product.id,
    externalRef: product.externalRef ?? null,
    version: versionOf(product.updatedAt),
    updatedAt: toIso(product.updatedAt),
    syncState: toPosSyncState(product.syncState),

    sku: product.sku,
    kind,
    name: product.name,
    category: product.category,
    brandSlug: brand?.slug ?? null,
    brandName: brand?.name ?? null,
    status: product.active ? "active" : "archived",
    pricing,
    inventory: {
      locationCode: projection.locationCode ?? DEFAULT_LOCATION_CODE,
      onHand: product.stock,
      // A service has no shelf. Saying so keeps a POS from decrementing a
      // mount-and-balance line to -40 over a season.
      tracked: isTire,
    },
    attributes:
      isTire && product.width != null && product.aspect != null && product.rim != null
        ? {
            width: product.width,
            aspect: product.aspect,
            rim: product.rim,
            sizeCode: product.sizeCode ?? `${product.width}/${product.aspect}R${product.rim}`,
            loadIndex: product.loadIndex ?? null,
            speedRating: product.speedRating ?? null,
            severeSnow: product.severeSnow,
            mudSnow: product.mudSnow,
            runFlat: product.runFlat,
            warrantyKm: product.warrantyKm ?? null,
            utqg:
              product.utqgTreadwear != null &&
              product.utqgTraction != null &&
              product.utqgTemperature != null
                ? {
                    treadwear: product.utqgTreadwear,
                    traction: product.utqgTraction,
                    temperature: product.utqgTemperature,
                  }
                : null,
            vehicleTypes: parseJsonArray<string>(product.vehicleTypes),
          }
        : null,
    content: {
      slug: product.slug,
      blurb: product.blurb ?? null,
      features: parseJsonArray<string>(product.features),
      featured: product.featured,
      treadPattern: product.treadPattern ?? null,
    },
  };
}

/** The columns a product pull is allowed to touch. Nothing else, ever. */
export interface ProductPatch {
  sku?: string;
  name?: string;
  priceCents?: number;
  compareAtCents?: number | null;
  costCents?: number | null;
  unit?: string;
  active?: boolean;
  externalRef?: string;
  syncState?: string;
  syncedAt?: number;
  updatedAt?: number;
}

/**
 * Turn a POS product push into a database patch.
 *
 * Only POS-authoritative fields survive: sku, price, compare-at, cost, unit,
 * name and active/archived. `slug`, `blurb`, `features`, `featured` and
 * `tread_pattern` are ours; if the POS echoes them back they are dropped here
 * rather than rejected, so an integrator round-tripping a whole record does
 * not get a 400 for being tidy.
 *
 * Returns the patch and the human-readable diff for the audit log.
 */
export function productPatchFromPos(
  current: Product,
  upsert: PosProductUpsert,
  now: number,
): { patch: ProductPatch; changes: { field: string; from: unknown; to: unknown }[] } {
  const patch: ProductPatch = {};
  const changes: { field: string; from: unknown; to: unknown }[] = [];

  const set = <K extends keyof ProductPatch>(
    field: K,
    next: ProductPatch[K] | undefined,
    previous: unknown,
  ) => {
    if (next === undefined) return;
    if (next === previous) return;
    patch[field] = next;
    changes.push({ field, from: previous, to: next });
  };

  set("sku", upsert.sku, current.sku);
  set("name", upsert.name, current.name);
  set("priceCents", upsert.priceCents, current.priceCents);
  set("compareAtCents", upsert.compareAtCents, current.compareAtCents);
  set("costCents", upsert.costCents, current.costCents);
  set("unit", upsert.unit, current.unit);
  if (upsert.status !== undefined) {
    set("active", upsert.status === "active", current.active);
  }
  if (upsert.externalRef !== undefined && upsert.externalRef !== current.externalRef) {
    set("externalRef", upsert.externalRef, current.externalRef);
  }

  // Linking a record is a sync event even when no value moved, so the
  // timestamps are stamped whenever the POS spoke about this row at all.
  patch.syncState = "synced";
  patch.syncedAt = now;
  if (changes.length > 0) patch.updatedAt = now;

  return { patch, changes };
}

/* ────────────────────────────────────────────────────────────────────────────
   Inventory
   ──────────────────────────────────────────────────────────────────────────*/

export function toPosInventoryLevel(
  product: Product,
  lastMovementAt: number | null,
  projection: PosProjection,
): PosInventoryLevel {
  const level: PosInventoryLevel = {
    id: product.id,
    externalRef: product.externalRef ?? null,
    version: versionOf(product.updatedAt),
    updatedAt: toIso(product.updatedAt),
    syncState: toPosSyncState(product.syncState),

    sku: product.sku,
    locationCode: projection.locationCode ?? DEFAULT_LOCATION_CODE,
    onHand: product.stock,
    // Nothing reserves stock today; the field exists so a POS that does can
    // send it without us changing the contract.
    reserved: 0,
    available: product.stock,
    lastMovementAt: toIso(lastMovementAt),
  };
  if (projection.includeCost) level.unitCostCents = product.costCents ?? null;
  return level;
}

export function toPosInventoryMovement(
  movement: InventoryMovement,
  context: {
    productExternalRef?: string | null;
    orderReference?: string | null;
    locationCode?: string;
  },
  projection: PosProjection,
): PosInventoryMovement {
  const dto: PosInventoryMovement = {
    id: movement.id,
    externalRef: movement.externalRef ?? null,
    version: versionOf(movement.updatedAt),
    updatedAt: toIso(movement.updatedAt),
    syncState: toPosSyncState(movement.syncState),

    productId: movement.productId,
    productExternalRef: context.productExternalRef ?? null,
    sku: movement.sku,
    locationCode: context.locationCode ?? projection.locationCode ?? DEFAULT_LOCATION_CODE,
    delta: movement.delta,
    reason: inventoryReasonToPos(movement.reason),
    balanceAfter: movement.balanceAfter,
    reference: movement.reference ?? null,
    note: movement.note ?? null,
    orderReference: context.orderReference ?? null,
    occurredAt: toIso(movement.occurredAt),
  };
  if (projection.includeCost) dto.unitCostCents = movement.unitCostCents ?? null;
  return dto;
}

/* ────────────────────────────────────────────────────────────────────────────
   Customers
   ──────────────────────────────────────────────────────────────────────────*/

export function toPosCustomer(user: User): PosCustomer {
  return {
    id: user.id,
    externalRef: user.externalRef ?? null,
    version: versionOf(user.updatedAt),
    updatedAt: toIso(user.updatedAt),
    syncState: toPosSyncState(user.syncState),

    email: user.email,
    name: user.name,
    phone: user.phone ?? null,
    city: user.city ?? null,
    customerType: user.accountType === "trade" ? "trade" : "retail",
    marketingOptIn: user.marketingOptIn,
    // A record that already carries the POS's id was either created there or
    // has been claimed by it; either way the counter is where it lives.
    createdVia: user.externalRef ? "pos" : "web",
  };
}

/**
 * Fields a customer pull may write. Credentials are absent by construction —
 * `password_hash` and `password_salt` are not in this type, so no amount of
 * POS payload can reach them.
 */
export interface CustomerPatch {
  email?: string;
  name?: string;
  phone?: string | null;
  city?: string | null;
  accountType?: string;
  externalRef?: string;
  syncState?: string;
  syncedAt?: number;
  updatedAt?: number;
}

export function customerPatchFromPos(
  current: User,
  upsert: PosCustomerUpsert,
  now: number,
): { patch: CustomerPatch; changes: { field: string; from: unknown; to: unknown }[] } {
  const patch: CustomerPatch = {};
  const changes: { field: string; from: unknown; to: unknown }[] = [];

  const set = <K extends keyof CustomerPatch>(
    field: K,
    next: CustomerPatch[K] | undefined,
    previous: unknown,
  ) => {
    if (next === undefined) return;
    if (next === previous) return;
    patch[field] = next;
    changes.push({ field, from: previous, to: next });
  };

  set("email", upsert.email ? upsert.email.trim().toLowerCase() : undefined, current.email);
  set("name", upsert.name, current.name);
  set("phone", upsert.phone, current.phone);
  set("city", upsert.city, current.city);
  set("accountType", upsert.customerType, current.accountType);
  if (upsert.externalRef !== undefined && upsert.externalRef !== current.externalRef) {
    set("externalRef", upsert.externalRef, current.externalRef);
  }

  // `marketing_opt_in` is deliberately not here: consent is captured on this
  // site under this site's wording, and a POS cannot grant it on a customer's
  // behalf. It can be revoked here by a human, never imported.

  patch.syncState = "synced";
  patch.syncedAt = now;
  if (changes.length > 0) patch.updatedAt = now;

  return { patch, changes };
}

/* ────────────────────────────────────────────────────────────────────────────
   Orders
   ──────────────────────────────────────────────────────────────────────────*/

export interface OrderBundle {
  order: Order;
  lines: OrderLine[];
  discounts: OrderDiscount[];
  customerExternalRef?: string | null;
  vehicle?: Vehicle | null;
  /** Map of product id to the POS's id, so lines carry both identities. */
  productExternalRefs?: ReadonlyMap<number, string | null>;
}

export function toPosOrderLine(
  line: OrderLine,
  productExternalRef: string | null,
  projection: PosProjection,
): PosOrderLine {
  const kind = toProductKind(line.kind);
  const dto: PosOrderLine = {
    id: line.id,
    productId: line.productId ?? null,
    productExternalRef,
    sku: line.sku,
    name: line.name,
    kind,
    category: line.category,
    brandSlug: line.brandSlug ?? null,
    qty: line.qty,
    unitPriceCents: line.unitPriceCents,
    lineSubtotalCents: line.lineSubtotalCents,
    lineDiscountCents: line.lineDiscountCents,
    lineTotalCents: line.lineTotalCents,
    ecoFeeCents: kind === "tire" ? line.qty * ECO_FEE_CENTS_PER_TIRE : 0,
    attributes:
      kind === "tire"
        ? {
            sizeCode: line.sizeCode ?? null,
            loadIndex: line.loadIndex ?? null,
            speedRating: line.speedRating ?? null,
          }
        : null,
  };
  if (projection.includeCost) dto.unitCostCents = line.unitCostCents ?? null;
  return dto;
}

export function toPosDiscountLine(discount: OrderDiscount): PosDiscountLine {
  return {
    id: discount.id,
    code: discount.code ?? null,
    label: discount.label,
    amountCents: discount.amountCents,
    scope: discount.scope === "line" ? "line" : "order",
    sku: discount.sku ?? null,
    promotionId: discount.promotionId ?? null,
    // A discount row that names one of our promotions was priced here. One
    // without a promotion id came off the till.
    source: discount.promotionId != null ? "web" : "pos",
  };
}

export function toPosOrder(bundle: OrderBundle, projection: PosProjection): PosOrder {
  const { order, lines, discounts, vehicle } = bundle;
  const refs = bundle.productExternalRefs;

  return {
    id: order.id,
    externalRef: order.externalRef ?? null,
    version: versionOf(order.updatedAt),
    updatedAt: toIso(order.updatedAt),
    syncState: toPosSyncState(order.syncState),

    reference: order.reference,
    // An order that arrived carrying a POS id was rung in at the counter.
    channel: order.externalRef ? "pos" : "web",
    status: orderStatusToPos(order.status),
    fulfilment: fulfilmentToPos(order.fulfilment),
    currency: "CAD",
    customer: {
      id: order.userId ?? null,
      externalRef: bundle.customerExternalRef ?? null,
      email: order.email,
      name: order.name,
      phone: order.phone ?? null,
    },
    vehicle: vehicle
      ? {
          year: vehicle.year,
          make: vehicle.make,
          model: vehicle.model,
          trim: vehicle.trim ?? null,
          sizeCode: vehicle.sizeCode ?? null,
          plate: vehicle.plate ?? null,
        }
      : null,
    totals: {
      subtotalCents: order.subtotalCents,
      discountTotalCents: order.discountTotalCents,
      ecoFeeCents: order.ecoFeeCents,
      installationCents: order.installationCents,
      taxCents: order.taxCents,
      totalCents: order.totalCents,
    },
    lines: lines.map((line) =>
      toPosOrderLine(line, (line.productId != null ? refs?.get(line.productId) : null) ?? null, projection),
    ),
    discounts: discounts.map(toPosDiscountLine),
    payment: {
      method: order.paymentMethod ?? null,
      last4: order.paymentLast4 ?? null,
    },
    notes: order.notes ?? null,
    placedAt: toIso(order.placedAt),
    paidAt: toIso(order.paidAt),
    fulfilledAt: toIso(order.fulfilledAt),
    cancelledAt: toIso(order.cancelledAt),
  };
}

/* ────────────────────────────────────────────────────────────────────────────
   Arithmetic checks on an inbound order

   Money is never recomputed from a pull — a counter sale's totals are the
   POS's business. What we do check is that they add up, because a POS payload
   that does not reconcile is a bug on one side or the other and silently
   storing it makes the owner's day-end report lie.
   ──────────────────────────────────────────────────────────────────────────*/

export interface TotalsProblem {
  path: string;
  message: string;
}

export function checkOrderTotals(
  totals: PosOrderTotals,
  lines: { qty: number; unitPriceCents: number; lineSubtotalCents?: number; lineTotalCents?: number }[],
  discounts: { amountCents: number }[],
): TotalsProblem[] {
  const problems: TotalsProblem[] = [];

  const lineSubtotal = lines.reduce(
    (total, line) => total + (line.lineSubtotalCents ?? line.qty * line.unitPriceCents),
    0,
  );
  if (lineSubtotal !== totals.subtotalCents) {
    problems.push({
      path: "totals.subtotalCents",
      message: `Lines sum to ${lineSubtotal}, totals.subtotalCents is ${totals.subtotalCents}.`,
    });
  }

  if (discounts.length > 0) {
    const discountSum = discounts.reduce((total, discount) => total + discount.amountCents, 0);
    if (discountSum !== totals.discountTotalCents) {
      problems.push({
        path: "totals.discountTotalCents",
        message: `Discounts sum to ${discountSum}, totals.discountTotalCents is ${totals.discountTotalCents}.`,
      });
    }
  }

  // `installationCents` is a BREAKOUT of the subtotal, not an addend — the
  // install line is already one of the order lines. Adding it here would
  // charge for the fitting twice, which is exactly the class of bug this
  // check exists to catch.
  const expectedTotal =
    totals.subtotalCents - totals.discountTotalCents + totals.ecoFeeCents + totals.taxCents;
  if (expectedTotal !== totals.totalCents) {
    problems.push({
      path: "totals.totalCents",
      message:
        `subtotal - discount + eco + tax = ${expectedTotal}, ` +
        `totals.totalCents is ${totals.totalCents}. ` +
        `installationCents is a breakout of the subtotal, not an addend.`,
    });
  }

  if (totals.installationCents > totals.subtotalCents) {
    problems.push({
      path: "totals.installationCents",
      message: "Installation is part of the subtotal and cannot exceed it.",
    });
  }

  return problems;
}

/** True when two totals blocks disagree anywhere. Drives the conflict path. */
export function totalsDiffer(a: PosOrderTotals, b: PosOrderTotals): boolean {
  return (
    a.subtotalCents !== b.subtotalCents ||
    a.discountTotalCents !== b.discountTotalCents ||
    a.ecoFeeCents !== b.ecoFeeCents ||
    a.installationCents !== b.installationCents ||
    a.taxCents !== b.taxCents ||
    a.totalCents !== b.totalCents
  );
}
