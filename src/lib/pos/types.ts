/**
 * Fahrenheit Tire — the canonical POS data model.
 *
 * ┌──────────────────────────────────────────────────────────────────────────┐
 * │ These DTOs are DELIBERATELY NOT our database shape.                      │
 * │                                                                          │
 * │ The client has not told us which point-of-sale system they will connect. │
 * │ When they do, the integrator maps that system onto the types in this     │
 * │ file — not onto `src/db/schema.ts`. Our column names, our unix-ms         │
 * │ timestamps, our `products` table holding tires and services together are │
 * │ all implementation detail that must not leak across the boundary, or the │
 * │ POS ends up wired to our schema and the schema stops being ours to       │
 * │ change.                                                                  │
 * └──────────────────────────────────────────────────────────────────────────┘
 *
 * The rules the canonical layer keeps:
 *
 *   - **Money is an integer number of cents, CAD.** Every field ends in
 *     `Cents`. There are no floats anywhere in this file.
 *   - **Timestamps are ISO-8601 strings on the wire**, not unix ms. Inbound
 *     payloads may send either; `InboundInstantSchema` normalises to ms.
 *   - **Every record carries both identities** — `id` (ours) and
 *     `externalRef` (the POS's) — plus `version` and `updatedAt` so either
 *     side can resolve a conflict without guessing.
 *   - **Field authority is visible in the shape.** A product's POS-owned
 *     numbers sit under `pricing` and `inventory`; the website's copy sits
 *     under `content`. docs/POS-INTEGRATION.md is the authority table.
 *   - **`costCents` is never present** unless the caller's API key carries the
 *     `catalog:cost` scope.
 */

import { z } from "zod";

/* ────────────────────────────────────────────────────────────────────────────
   Primitives
   ──────────────────────────────────────────────────────────────────────────*/

/** The API surface this file describes. Bump only for a breaking change. */
export const POS_API_VERSION = "v1";

/** Largest value the boundary will accept as money: $10,000,000.00. */
const MAX_CENTS = 1_000_000_000;

/** A signed integer number of cents. Never a float, never a string. */
export const CentsSchema = z.number().int().min(-MAX_CENTS).max(MAX_CENTS);

/** An unsigned integer number of cents. */
export const NonNegativeCentsSchema = z.number().int().min(0).max(MAX_CENTS);

/** Outbound instants: ISO-8601 UTC, e.g. `2026-09-09T13:00:00.000Z`. */
export const IsoInstantSchema = z.iso.datetime({ offset: true });

/**
 * Inbound instants: an ISO-8601 string (offset allowed) or unix milliseconds,
 * normalised to unix milliseconds. A POS that speaks epoch seconds should
 * convert on its side — a bare 10-digit number is ambiguous and we refuse to
 * guess.
 */
export const InboundInstantSchema = z
  .union([z.iso.datetime({ offset: true }), z.number().int().min(0)])
  .transform((value) => (typeof value === "number" ? value : Date.parse(value)));

/** The POS's own identifier for a record. Opaque to us. */
export const ExternalRefSchema = z.string().min(1).max(200);

const SkuSchema = z.string().min(1).max(64);

/* ────────────────────────────────────────────────────────────────────────────
   Canonical vocabularies

   These are the boundary's words, not the database's. `mapping.ts` owns the
   translation in both directions and is the only place that knows both.
   ──────────────────────────────────────────────────────────────────────────*/

/** The four record kinds that cross the boundary. Matches `pos_outbox.entity`. */
export const POS_ENTITY_NAMES = [
  "product",
  "customer",
  "order",
  "inventory_movement",
] as const;
export type PosEntityName = (typeof POS_ENTITY_NAMES)[number];

export const POS_OPERATIONS = ["create", "update", "delete"] as const;
export type PosOperation = (typeof POS_OPERATIONS)[number];

/**
 * Canonical order lifecycle. Deliberately a different vocabulary from
 * `ORDER_STATUSES`: `pending` means nothing to a till, `open` does.
 */
export const POS_ORDER_STATUSES = [
  "open",
  "paid",
  "scheduled",
  "in_progress",
  "completed",
  "cancelled",
  "refunded",
] as const;
export type PosOrderStatus = (typeof POS_ORDER_STATUSES)[number];
export const PosOrderStatusSchema = z.enum(POS_ORDER_STATUSES);

export const POS_FULFILMENTS = ["install", "pickup", "ship", "storage"] as const;
export type PosFulfilment = (typeof POS_FULFILMENTS)[number];
export const PosFulfilmentSchema = z.enum(POS_FULFILMENTS);

export const POS_PRODUCT_KINDS = ["tire", "service"] as const;
export type PosProductKind = (typeof POS_PRODUCT_KINDS)[number];

export const POS_PRODUCT_STATUSES = ["active", "archived"] as const;
export type PosProductStatus = (typeof POS_PRODUCT_STATUSES)[number];
export const PosProductStatusSchema = z.enum(POS_PRODUCT_STATUSES);

/**
 * Canonical stock-movement reasons. `receipt` rather than our `receive`,
 * because that is what every POS in this trade calls a goods-in line.
 */
export const POS_INVENTORY_REASONS = [
  "receipt",
  "sale",
  "return",
  "adjustment",
  "damage",
  "transfer",
  "count",
  "reserve",
  "release",
] as const;
export type PosInventoryReason = (typeof POS_INVENTORY_REASONS)[number];
export const PosInventoryReasonSchema = z.enum(POS_INVENTORY_REASONS);

export const POS_CUSTOMER_TYPES = ["retail", "trade"] as const;
export type PosCustomerType = (typeof POS_CUSTOMER_TYPES)[number];
export const PosCustomerTypeSchema = z.enum(POS_CUSTOMER_TYPES);

/** Where a record was born. Drives which side wins a field-level disagreement. */
export const POS_CHANNELS = ["web", "pos"] as const;
export type PosChannel = (typeof POS_CHANNELS)[number];
export const PosChannelSchema = z.enum(POS_CHANNELS);

/** Mirrors `sync_state` on the syncable tables. */
export const POS_SYNC_STATES = ["local", "pending", "synced", "conflict", "error"] as const;
export type PosSyncState = (typeof POS_SYNC_STATES)[number];

/**
 * There is one physical location. The field exists so a second bay, a van or a
 * warehouse can be added without a schema change on either side.
 */
export const DEFAULT_LOCATION_CODE = "MARKHAM-01";

/* ────────────────────────────────────────────────────────────────────────────
   Record metadata — on every DTO, in both directions
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * `version` is the record's `updated_at` in unix milliseconds. It is
 * monotonic per record, cheap to compare, and needs no extra column. A POS
 * that keeps its own integer revision should send that instead; we store and
 * echo whatever we are given without interpreting it beyond `>`.
 */
export const PosRecordMetaSchema = z.object({
  /** Our primary key. Null when the POS knows a record we have never stored. */
  id: z.number().int().positive().nullable(),
  /** The POS's identifier. Null until the POS has acknowledged the record. */
  externalRef: ExternalRefSchema.nullable(),
  version: z.number().int().min(0),
  updatedAt: IsoInstantSchema,
  syncState: z.enum(POS_SYNC_STATES),
});
export type PosRecordMeta = z.infer<typeof PosRecordMetaSchema>;

/* ────────────────────────────────────────────────────────────────────────────
   PosProduct
   ──────────────────────────────────────────────────────────────────────────*/

/** Tire specification. Null on a service line. Physical fact, owned by us. */
export const PosTireAttributesSchema = z.object({
  width: z.number().int().min(100).max(500),
  aspect: z.number().int().min(20).max(95),
  rim: z.number().int().min(10).max(26),
  /** `225/65R17`. Denormalised because every POS wants it as one string. */
  sizeCode: z.string(),
  /** A dual LT rating arrives as `121/118`, hence a string. */
  loadIndex: z.string().nullable(),
  speedRating: z.string().nullable(),
  severeSnow: z.boolean(),
  mudSnow: z.boolean(),
  runFlat: z.boolean(),
  warrantyKm: z.number().int().min(0).nullable(),
  utqg: z
    .object({
      treadwear: z.number().int().min(0),
      traction: z.string(),
      temperature: z.string(),
    })
    .nullable(),
  vehicleTypes: z.array(z.string()),
});
export type PosTireAttributes = z.infer<typeof PosTireAttributesSchema>;

/** Money and cost. The POS is authoritative for `priceCents` and `costCents`. */
export const PosProductPricingSchema = z.object({
  currency: z.literal("CAD"),
  priceCents: NonNegativeCentsSchema,
  compareAtCents: NonNegativeCentsSchema.nullable(),
  /**
   * Landed cost. **Omitted entirely** unless the API key carries
   * `catalog:cost`. Absent and null mean different things: absent = you are
   * not allowed to see it, null = we do not know it.
   */
  costCents: NonNegativeCentsSchema.nullable().optional(),
  taxable: z.boolean(),
  /** Ontario stewardship fee charged per unit. Zero on services. */
  ecoFeeCents: NonNegativeCentsSchema,
  /** "per tire" | "per season" | "per vehicle". */
  unit: z.string(),
});
export type PosProductPricing = z.infer<typeof PosProductPricingSchema>;

/** Merchandising. Owned by the website; a pull must never overwrite these. */
export const PosProductContentSchema = z.object({
  slug: z.string(),
  blurb: z.string().nullable(),
  features: z.array(z.string()),
  featured: z.boolean(),
  /** Which three.js tread programme the site renders: winter/touring/allterrain. */
  treadPattern: z.string().nullable(),
});
export type PosProductContent = z.infer<typeof PosProductContentSchema>;

export const PosProductSchema = PosRecordMetaSchema.extend({
  sku: SkuSchema,
  kind: z.enum(POS_PRODUCT_KINDS),
  name: z.string(),
  /** Tire category or service kind, depending on `kind`. */
  category: z.string(),
  brandSlug: z.string().nullable(),
  brandName: z.string().nullable(),
  status: PosProductStatusSchema,
  pricing: PosProductPricingSchema,
  inventory: z.object({
    locationCode: z.string(),
    onHand: z.number().int(),
    /** Services are sold without stock; a POS should not try to decrement them. */
    tracked: z.boolean(),
  }),
  attributes: PosTireAttributesSchema.nullable(),
  content: PosProductContentSchema,
});
export type PosProduct = z.infer<typeof PosProductSchema>;

/**
 * What a POS may push at us. Only POS-authoritative fields are accepted; a
 * `blurb` or a `slug` in this payload is ignored rather than rejected, so an
 * integrator echoing a whole record back does not get a 400 for it.
 */
export const PosProductUpsertSchema = z
  .object({
    id: z.number().int().positive().optional(),
    externalRef: ExternalRefSchema.optional(),
    sku: SkuSchema.optional(),
    name: z.string().min(1).max(200).optional(),
    status: PosProductStatusSchema.optional(),
    priceCents: NonNegativeCentsSchema.optional(),
    compareAtCents: NonNegativeCentsSchema.nullable().optional(),
    costCents: NonNegativeCentsSchema.nullable().optional(),
    unit: z.string().min(1).max(32).optional(),
    updatedAt: InboundInstantSchema.optional(),
    version: z.number().int().min(0).optional(),
  })
  .refine((value) => value.id != null || value.externalRef != null || value.sku != null, {
    message: "Identify the product by at least one of `id`, `externalRef` or `sku`.",
  });
export type PosProductUpsert = z.infer<typeof PosProductUpsertSchema>;

/* ────────────────────────────────────────────────────────────────────────────
   PosInventoryLevel
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * An absolute on-hand reading. `id` is the product id, because a level is a
 * property of a product at a location, not a record in its own right.
 */
export const PosInventoryLevelSchema = PosRecordMetaSchema.extend({
  sku: SkuSchema,
  locationCode: z.string(),
  onHand: z.number().int(),
  /** Held for a booked install that has not been picked yet. Always 0 today. */
  reserved: z.number().int().min(0),
  available: z.number().int(),
  /** Omitted without the `catalog:cost` scope. */
  unitCostCents: NonNegativeCentsSchema.nullable().optional(),
  lastMovementAt: IsoInstantSchema.nullable(),
});
export type PosInventoryLevel = z.infer<typeof PosInventoryLevelSchema>;

/**
 * A stock change pushed by the POS.
 *
 * Send `delta` for a movement the POS already reasoned about (it sold two), or
 * `onHand` for a physical count (the shelf holds nine). An `onHand` is turned
 * into a `count` movement of `onHand - current`; we never write the stock
 * column from a POS number directly, because that would silently discard any
 * movement the website recorded in between.
 */
export const PosInventoryAdjustmentSchema = z
  .object({
    productId: z.number().int().positive().optional(),
    externalRef: ExternalRefSchema.optional(),
    sku: SkuSchema.optional(),
    locationCode: z.string().min(1).max(40).optional(),
    delta: z.number().int().min(-100_000).max(100_000).optional(),
    onHand: z.number().int().min(0).max(1_000_000).optional(),
    reason: PosInventoryReasonSchema,
    /** PO number, packing slip, till receipt — whatever the POS can give us. */
    reference: z.string().max(120).optional(),
    note: z.string().max(500).optional(),
    occurredAt: InboundInstantSchema.optional(),
    unitCostCents: NonNegativeCentsSchema.optional(),
  })
  .refine((value) => value.productId != null || value.externalRef != null || value.sku != null, {
    message: "Identify the product by at least one of `productId`, `externalRef` or `sku`.",
  })
  .refine((value) => (value.delta == null) !== (value.onHand == null), {
    message: "Send exactly one of `delta` (a movement) or `onHand` (a physical count).",
  })
  .refine((value) => value.delta == null || value.delta !== 0, {
    message: "`delta` may not be zero — a movement that changes nothing is not a movement.",
  });
export type PosInventoryAdjustment = z.infer<typeof PosInventoryAdjustmentSchema>;

/** The append-only ledger row, as pushed out to the POS. */
export const PosInventoryMovementSchema = PosRecordMetaSchema.extend({
  productId: z.number().int().positive().nullable(),
  productExternalRef: ExternalRefSchema.nullable(),
  sku: SkuSchema,
  locationCode: z.string(),
  delta: z.number().int(),
  reason: PosInventoryReasonSchema,
  balanceAfter: z.number().int(),
  reference: z.string().nullable(),
  note: z.string().nullable(),
  orderReference: z.string().nullable(),
  occurredAt: IsoInstantSchema,
  /** Omitted without the `catalog:cost` scope. */
  unitCostCents: NonNegativeCentsSchema.nullable().optional(),
});
export type PosInventoryMovement = z.infer<typeof PosInventoryMovementSchema>;

/* ────────────────────────────────────────────────────────────────────────────
   PosCustomer
   ──────────────────────────────────────────────────────────────────────────*/

export const PosCustomerSchema = PosRecordMetaSchema.extend({
  email: z.string(),
  name: z.string(),
  phone: z.string().nullable(),
  city: z.string().nullable(),
  customerType: PosCustomerTypeSchema,
  marketingOptIn: z.boolean(),
  /** Set when the counter created the account; never a credential. */
  createdVia: PosChannelSchema,
});
export type PosCustomer = z.infer<typeof PosCustomerSchema>;

export const PosCustomerUpsertSchema = z
  .object({
    id: z.number().int().positive().optional(),
    externalRef: ExternalRefSchema.optional(),
    email: z.email().max(200).optional(),
    name: z.string().min(1).max(160).optional(),
    phone: z.string().max(40).nullable().optional(),
    city: z.string().max(80).nullable().optional(),
    customerType: PosCustomerTypeSchema.optional(),
    marketingOptIn: z.boolean().optional(),
    updatedAt: InboundInstantSchema.optional(),
    version: z.number().int().min(0).optional(),
  })
  .refine((value) => value.id != null || value.externalRef != null || value.email != null, {
    message: "Identify the customer by at least one of `id`, `externalRef` or `email`.",
  });
export type PosCustomerUpsert = z.infer<typeof PosCustomerUpsertSchema>;

/* ────────────────────────────────────────────────────────────────────────────
   PosOrder
   ──────────────────────────────────────────────────────────────────────────*/

export const PosOrderLineSchema = z.object({
  id: z.number().int().positive().nullable(),
  productId: z.number().int().positive().nullable(),
  productExternalRef: ExternalRefSchema.nullable(),
  sku: SkuSchema,
  name: z.string(),
  kind: z.enum(POS_PRODUCT_KINDS),
  category: z.string(),
  brandSlug: z.string().nullable(),
  qty: z.number().int().min(1),
  unitPriceCents: NonNegativeCentsSchema,
  lineSubtotalCents: NonNegativeCentsSchema,
  lineDiscountCents: NonNegativeCentsSchema,
  lineTotalCents: NonNegativeCentsSchema,
  /** Derived: tire lines only, qty x the per-tire stewardship fee. */
  ecoFeeCents: NonNegativeCentsSchema,
  attributes: z
    .object({
      sizeCode: z.string().nullable(),
      loadIndex: z.string().nullable(),
      speedRating: z.string().nullable(),
    })
    .nullable(),
  /** Cost frozen at the time of sale. Omitted without the `catalog:cost` scope. */
  unitCostCents: NonNegativeCentsSchema.nullable().optional(),
});
export type PosOrderLine = z.infer<typeof PosOrderLineSchema>;

export const PosDiscountLineSchema = z.object({
  id: z.number().int().positive().nullable(),
  /** The code the shopper typed, or null for an automatic promotion. */
  code: z.string().nullable(),
  label: z.string(),
  amountCents: NonNegativeCentsSchema,
  scope: z.enum(["line", "order"]),
  /** Set when `scope` is `line`. */
  sku: SkuSchema.nullable(),
  promotionId: z.number().int().positive().nullable(),
  source: PosChannelSchema,
});
export type PosDiscountLine = z.infer<typeof PosDiscountLineSchema>;

export const PosOrderTotalsSchema = z.object({
  subtotalCents: NonNegativeCentsSchema,
  discountTotalCents: NonNegativeCentsSchema,
  ecoFeeCents: NonNegativeCentsSchema,
  installationCents: NonNegativeCentsSchema,
  taxCents: NonNegativeCentsSchema,
  totalCents: NonNegativeCentsSchema,
});
export type PosOrderTotals = z.infer<typeof PosOrderTotalsSchema>;

export const PosOrderCustomerSchema = z.object({
  id: z.number().int().positive().nullable(),
  externalRef: ExternalRefSchema.nullable(),
  email: z.string(),
  name: z.string(),
  phone: z.string().nullable(),
});

export const PosOrderVehicleSchema = z.object({
  year: z.number().int(),
  make: z.string(),
  model: z.string(),
  trim: z.string().nullable(),
  sizeCode: z.string().nullable(),
  plate: z.string().nullable(),
});

export const PosOrderSchema = PosRecordMetaSchema.extend({
  /** Our human reference, `FT-2026-0142`. Printed on the invoice. */
  reference: z.string(),
  channel: PosChannelSchema,
  status: PosOrderStatusSchema,
  fulfilment: PosFulfilmentSchema,
  currency: z.literal("CAD"),
  customer: PosOrderCustomerSchema,
  vehicle: PosOrderVehicleSchema.nullable(),
  totals: PosOrderTotalsSchema,
  lines: z.array(PosOrderLineSchema),
  discounts: z.array(PosDiscountLineSchema),
  payment: z.object({
    /** Demo payments carry a brand and last four only, never a PAN. */
    method: z.string().nullable(),
    last4: z.string().nullable(),
  }),
  notes: z.string().nullable(),
  placedAt: IsoInstantSchema,
  paidAt: IsoInstantSchema.nullable(),
  fulfilledAt: IsoInstantSchema.nullable(),
  cancelledAt: IsoInstantSchema.nullable(),
});
export type PosOrder = z.infer<typeof PosOrderSchema>;

/** A line on an order the POS is pushing at us. */
export const PosOrderLineInputSchema = z.object({
  sku: SkuSchema,
  name: z.string().min(1).max(200).optional(),
  qty: z.number().int().min(1).max(999),
  unitPriceCents: NonNegativeCentsSchema,
  lineSubtotalCents: NonNegativeCentsSchema.optional(),
  lineDiscountCents: NonNegativeCentsSchema.optional(),
  lineTotalCents: NonNegativeCentsSchema.optional(),
  unitCostCents: NonNegativeCentsSchema.nullable().optional(),
});
export type PosOrderLineInput = z.infer<typeof PosOrderLineInputSchema>;

export const PosDiscountLineInputSchema = z.object({
  code: z.string().max(60).nullable().optional(),
  label: z.string().min(1).max(160),
  amountCents: NonNegativeCentsSchema,
  scope: z.enum(["line", "order"]).default("order"),
  sku: SkuSchema.nullable().optional(),
});
export type PosDiscountLineInput = z.infer<typeof PosDiscountLineInputSchema>;

/**
 * An order arriving from the POS — either a counter sale we have never seen,
 * or a status transition on an order that started on the website.
 *
 * `externalRef` is mandatory: an order the POS is telling us about necessarily
 * exists in the POS, and it is the only key that survives a reference change.
 * Everything else is optional so a status-only update stays a two-field body;
 * the route re-validates against `PosOrderCreateSchema` when the order is new.
 */
export const PosOrderUpsertSchema = z.object({
  externalRef: ExternalRefSchema,
  reference: z.string().min(1).max(40).optional(),
  status: PosOrderStatusSchema,
  fulfilment: PosFulfilmentSchema.optional(),
  currency: z.literal("CAD").optional(),
  customer: z
    .object({
      externalRef: ExternalRefSchema.optional(),
      email: z.email().max(200),
      name: z.string().min(1).max(160),
      phone: z.string().max(40).nullable().optional(),
    })
    .optional(),
  totals: PosOrderTotalsSchema.optional(),
  lines: z.array(PosOrderLineInputSchema).min(1).max(100).optional(),
  discounts: z.array(PosDiscountLineInputSchema).max(50).optional(),
  payment: z
    .object({
      method: z.string().max(40).nullable().optional(),
      last4: z.string().max(4).nullable().optional(),
    })
    .optional(),
  notes: z.string().max(2000).nullable().optional(),
  placedAt: InboundInstantSchema.optional(),
  paidAt: InboundInstantSchema.nullable().optional(),
  fulfilledAt: InboundInstantSchema.nullable().optional(),
  cancelledAt: InboundInstantSchema.nullable().optional(),
  updatedAt: InboundInstantSchema.optional(),
  version: z.number().int().min(0).optional(),
});
export type PosOrderUpsert = z.infer<typeof PosOrderUpsertSchema>;

/** The extra fields a brand-new POS order must carry. */
export const PosOrderCreateSchema = PosOrderUpsertSchema.safeExtend({
  customer: z.object({
    externalRef: ExternalRefSchema.optional(),
    email: z.email().max(200),
    name: z.string().min(1).max(160),
    phone: z.string().max(40).nullable().optional(),
  }),
  totals: PosOrderTotalsSchema,
  lines: z.array(PosOrderLineInputSchema).min(1).max(100),
  placedAt: InboundInstantSchema,
});

/* ────────────────────────────────────────────────────────────────────────────
   Webhooks
   ──────────────────────────────────────────────────────────────────────────*/

export const POS_WEBHOOK_EVENT_TYPES = [
  "ping",
  "inventory.updated",
  "product.updated",
  "order.updated",
  "customer.updated",
] as const;
export type PosWebhookEventType = (typeof POS_WEBHOOK_EVENT_TYPES)[number];

/**
 * The envelope every inbound webhook shares. `type` is an open string rather
 * than an enum: an unrecognised event is acknowledged and ignored, never
 * rejected, because a 4xx makes most POS systems retry a delivery that will
 * never succeed and eventually disable the endpoint.
 */
export const PosWebhookEnvelopeSchema = z.object({
  /** The POS's id for this delivery. Used to reject a replay. */
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(80),
  occurredAt: InboundInstantSchema.optional(),
  data: z.unknown().optional(),
});
export type PosWebhookEnvelope = z.infer<typeof PosWebhookEnvelopeSchema>;

/* ────────────────────────────────────────────────────────────────────────────
   API-key scopes
   ──────────────────────────────────────────────────────────────────────────*/

export const POS_SCOPES = [
  "catalog:read",
  "catalog:write",
  /** Landed cost and margin. NOT in the default set. Grant deliberately. */
  "catalog:cost",
  "inventory:read",
  "inventory:write",
  "orders:read",
  "orders:write",
  "customers:read",
  "customers:write",
  /** Permission to run the outbox drain over HTTP. */
  "sync:drain",
] as const;
export type PosScope = (typeof POS_SCOPES)[number];

/**
 * What a key gets when `POS_API_KEY_SCOPES` is unset: everything except
 * `catalog:cost`. Cost and margin never travel by accident.
 */
export const DEFAULT_POS_SCOPES: readonly PosScope[] = POS_SCOPES.filter(
  (scope) => scope !== "catalog:cost",
);

/* ────────────────────────────────────────────────────────────────────────────
   Errors
   ──────────────────────────────────────────────────────────────────────────*/

export const POS_ERROR_CODES = [
  "unauthorized",
  "forbidden_scope",
  "pos_not_configured",
  "invalid_request",
  "invalid_signature",
  "not_found",
  "conflict",
  "totals_mismatch",
  "idempotency_key_required",
  "idempotency_key_reuse",
  "request_in_progress",
  "unsupported_media_type",
  "payload_too_large",
  "internal_error",
] as const;
export type PosErrorCode = (typeof POS_ERROR_CODES)[number];

/** The one error envelope. Every non-2xx response from /api/pos/v1 is this. */
export interface PosErrorBody {
  error: {
    code: PosErrorCode;
    message: string;
    details?: { path: string; message: string }[];
    requestId: string;
  };
}

/* ────────────────────────────────────────────────────────────────────────────
   Pagination
   ──────────────────────────────────────────────────────────────────────────*/

/** Every list response. `nextCursor` is opaque — pass it back verbatim. */
export interface PosListResponse<T> {
  data: T[];
  page: {
    limit: number;
    count: number;
    hasMore: boolean;
    nextCursor: string | null;
  };
  requestId: string;
}

export interface PosPullQuery {
  cursor?: string | null;
  limit: number;
  /** Unix ms. Only records changed strictly after this are returned. */
  updatedSince?: number | null;
}

export interface PosPage<T> {
  data: T[];
  nextCursor: string | null;
  hasMore: boolean;
}

/* ────────────────────────────────────────────────────────────────────────────
   The adapter contract
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * One local change, ready to hand to a POS. This is what is stored in
 * `pos_outbox.payload` — a canonical DTO, not a database row, so a later edit
 * cannot rewrite history that is still in flight.
 */
export type PosOutboundEvent =
  | { entity: "product"; operation: PosOperation; entityId: number; occurredAt: string; data: PosProduct }
  | { entity: "customer"; operation: PosOperation; entityId: number; occurredAt: string; data: PosCustomer }
  | { entity: "order"; operation: PosOperation; entityId: number; occurredAt: string; data: PosOrder }
  | {
      entity: "inventory_movement";
      operation: PosOperation;
      entityId: number;
      occurredAt: string;
      data: PosInventoryMovement;
    };

export type PosPushOutcome = "ok" | "skipped" | "conflict" | "error";

export interface PosPushResult {
  outcome: PosPushOutcome;
  /**
   * The POS's id for the record it just accepted. On `ok` this is written back
   * to the entity's `external_ref` and its `sync_state` becomes `synced`.
   */
  externalRef?: string | null;
  message?: string;
  /** Honoured only for `error`. Defaults to true — most failures are transient. */
  retryable?: boolean;
  /** Anything the adapter wants kept on the sync log for reconciliation. */
  detail?: unknown;
  /**
   * Set when the adapter has already written its own `pos_sync_log` row, so
   * `drain()` does not write a second one for the same event.
   */
  logged?: boolean;
}

export interface PosHealthReport {
  ok: boolean;
  status: "ready" | "not_configured" | "degraded" | "unreachable";
  message: string;
  checkedAt: string;
  latencyMs?: number;
}

export interface PosCapabilities {
  /** Entities this adapter can push. Anything else is dead-lettered on sight. */
  push: readonly PosEntityName[];
  /** Entities this adapter can pull. Empty means the POS must use webhooks. */
  pull: readonly PosEntityName[];
  /** The POS signs and delivers webhooks to /api/pos/v1/webhooks. */
  webhooks: boolean;
  /** A successful push returns the POS's own id for the record. */
  returnsExternalRef: boolean;
}

/** What `drain()` hands an adapter alongside the event. */
export interface PosAdapterContext {
  /** The `pos_outbox` row driving this push, or null for an ad-hoc send. */
  outboxId: number | null;
  /** 1 on the first delivery, 2 on the first retry, and so on. */
  attempt: number;
  now: Date;
  /**
   * Write an extra `pos_sync_log` row. Set `logged: true` on the result if
   * this is the row that should stand for the event.
   */
  recordSyncLog: (entry: PosSyncLogInput) => void;
}

/**
 * A row for `pos_sync_log`, in canonical vocabulary.
 *
 * `entity` allows `"webhook"` on top of the four record kinds, for deliveries
 * that concern no single record: a signed ping, a rejected signature, an
 * event type we do not handle.
 */
export interface PosSyncLogInput {
  direction: "push" | "pull";
  entity: PosEntityName | "webhook";
  entityId: number | null;
  externalRef?: string | null;
  operation: string;
  status: "ok" | "error" | "skipped" | "conflict";
  message?: string | null;
  payload?: unknown;
  durationMs?: number | null;
  outboxId?: number | null;
  occurredAt?: Date;
}

/**
 * The interface a real POS integration implements. Everything optional is
 * genuinely optional — an adapter that only accepts orders is a valid
 * adapter, as long as its `capabilities.push` says so.
 *
 * A worked example lives in docs/POS-INTEGRATION.md.
 */
export interface PosAdapter {
  /** Matched against `POS_ADAPTER`. Lower-case, no spaces. */
  readonly id: string;
  /** Shown on /admin/integrations. */
  readonly label: string;
  readonly capabilities: PosCapabilities;

  health(): Promise<PosHealthReport>;

  /** Deliver one local change. Must not throw for an expected failure. */
  push(event: PosOutboundEvent, context: PosAdapterContext): Promise<PosPushResult>;

  pullProducts?(query: PosPullQuery): Promise<PosPage<PosProduct>>;
  pullInventory?(query: PosPullQuery): Promise<PosPage<PosInventoryLevel>>;
  pullCustomers?(query: PosPullQuery): Promise<PosPage<PosCustomer>>;
  pullOrders?(query: PosPullQuery): Promise<PosPage<PosOrder>>;
}
