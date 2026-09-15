/**
 * Fahrenheit Tire — SQLite schema (drizzle-orm/sqlite-core).
 *
 * ┌──────────────────────────────────────────────────────────────────────────┐
 * │ MIRROR WARNING                                                           │
 * │ The raw DDL in scripts/db-reset.mjs mirrors this file column for column. │
 * │ That script must run on plain Node with no TypeScript build step, so the │
 * │ DDL cannot be generated from here. If you change anything in this file,  │
 * │ change scripts/db-reset.mjs in the same commit. src/db/README.md holds   │
 * │ the table-by-table contract.                                             │
 * └──────────────────────────────────────────────────────────────────────────┘
 *
 * Conventions, applied without exception:
 *   - Money is an INTEGER of cents, CAD, always named `...Cents`.
 *   - Timestamps are INTEGER unix milliseconds. Every table has createdAt and
 *     updatedAt.
 *   - Booleans are INTEGER 0/1 with `{ mode: "boolean" }`.
 *   - JSON-ish lists are TEXT holding a JSON array; helpers below parse them.
 *   - Externally syncable rows (products, users, orders, inventoryMovements)
 *     carry externalRef / syncedAt / syncState for the future POS adapter.
 */

import { sql } from "drizzle-orm";
import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

/* ────────────────────────────────────────────────────────────────────────────
   Shared column builders
   ──────────────────────────────────────────────────────────────────────────*/

const now = sql`(unixepoch() * 1000)`;

/** createdAt / updatedAt, unix ms. Spread into every table. */
const timestamps = {
  createdAt: integer("created_at").notNull().default(now),
  updatedAt: integer("updated_at").notNull().default(now),
};

/**
 * POS integration columns. `externalRef` is the point-of-sale system's own id
 * for this row; null means the row has never been seen by the POS.
 * See src/db/README.md for which side owns which field.
 */
const posColumns = {
  externalRef: text("external_ref"),
  syncedAt: integer("synced_at"),
  syncState: text("sync_state").notNull().default("local"),
};

/* ────────────────────────────────────────────────────────────────────────────
   Enumerations. SQLite has no enum type; these are the allowed TEXT values and
   the TypeScript unions that guard them at the application edge.
   ──────────────────────────────────────────────────────────────────────────*/

export const SYNC_STATES = ["local", "pending", "synced", "conflict", "error"] as const;
export type SyncState = (typeof SYNC_STATES)[number];

export const PRODUCT_KINDS = ["tire", "service"] as const;
export type ProductKind = (typeof PRODUCT_KINDS)[number];

export const TIRE_CATEGORIES = [
  "winter",
  "all-season",
  "all-weather",
  "performance",
  "all-terrain",
  "highway-lt",
] as const;
export type TireCategory = (typeof TIRE_CATEGORIES)[number];

export const SERVICE_KINDS = ["storage", "install", "labour"] as const;
export type ServiceKind = (typeof SERVICE_KINDS)[number];

/** Drives which three.js tread programme the viewer renders. */
export const TREAD_PATTERNS = ["winter", "touring", "allterrain"] as const;
export type TreadPattern = (typeof TREAD_PATTERNS)[number];

export const USER_ROLES = ["customer", "staff", "owner"] as const;
export type UserRole = (typeof USER_ROLES)[number];

/** Trade accounts are the B2B promotion audience. */
export const ACCOUNT_TYPES = ["retail", "trade"] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

export const CART_STATUSES = ["active", "converted", "abandoned"] as const;
export type CartStatus = (typeof CART_STATUSES)[number];

export const ORDER_STATUSES = [
  "pending",
  "paid",
  "scheduled",
  "in_service",
  "fulfilled",
  "cancelled",
  "refunded",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const FULFILMENT_MODES = ["install", "pickup", "ship", "storage"] as const;
export type FulfilmentMode = (typeof FULFILMENT_MODES)[number];

export const STORAGE_STATUSES = [
  "awaiting_dropoff",
  "active",
  "ready_for_swap",
  "completed",
  "expired",
  "cancelled",
] as const;
export type StorageStatus = (typeof STORAGE_STATUSES)[number];

export const APPOINTMENT_TYPES = [
  "install",
  "changeover",
  "storage_dropoff",
  "storage_pickup",
  "repair",
  "inspection",
] as const;
export type AppointmentType = (typeof APPOINTMENT_TYPES)[number];

export const APPOINTMENT_STATUSES = [
  "booked",
  "confirmed",
  "in_service",
  "completed",
  "no_show",
  "cancelled",
] as const;
export type AppointmentStatus = (typeof APPOINTMENT_STATUSES)[number];

/**
 * The promotion discriminator. Every popular retail discount mechanic the
 * client asked for is one of these six, and each one is expressed as a
 * promotions row plus typed promotionRules rows. See src/db/README.md.
 */
export const PROMOTION_TYPES = [
  /** N% off a product / brand / category / the whole order. */
  "percent_off",
  /** A flat $X off a product / brand / category / the whole order. */
  "amount_off",
  /** Buy X get Y: second tire half price, buy 3 get the 4th free. */
  "bogo",
  /** Quantity tiers: buy 4 tires save $80. The tire industry's core promo. */
  "quantity_tier",
  /** Fixed price for a set of things: 4 tires + install for $899. */
  "bundle",
  /** Spend over $X, unlock a reward: free install, a free storage month. */
  "threshold_reward",
] as const;
export type PromotionType = (typeof PROMOTION_TYPES)[number];

export const PROMOTION_STATUSES = ["active", "paused", "archived"] as const;
export type PromotionStatus = (typeof PROMOTION_STATUSES)[number];

/** Who a promotion is allowed to apply to. */
export const PROMOTION_AUDIENCES = ["all", "first_order", "returning", "trade"] as const;
export type PromotionAudience = (typeof PROMOTION_AUDIENCES)[number];

/** promotionRules discriminator: what part of the promotion this row describes. */
export const RULE_TYPES = ["target", "condition", "benefit"] as const;
export type RuleType = (typeof RULE_TYPES)[number];

export const RULE_SCOPES = ["order", "category", "brand", "product", "kind"] as const;
export type RuleScope = (typeof RULE_SCOPES)[number];

export const BENEFIT_KINDS = [
  "percent",
  "amount",
  "fixed_price",
  "free",
  "free_service",
] as const;
export type BenefitKind = (typeof BENEFIT_KINDS)[number];

/** Which matching lines a benefit lands on. */
export const BENEFIT_APPLY_TO = ["each", "cheapest", "most_expensive", "order"] as const;
export type BenefitApplyTo = (typeof BENEFIT_APPLY_TO)[number];

export const INVENTORY_REASONS = [
  "receive",
  "sale",
  "return",
  "adjustment",
  "damage",
  "transfer",
  "count",
  "reserve",
  "release",
] as const;
export type InventoryReason = (typeof INVENTORY_REASONS)[number];

export const POS_ENTITIES = ["product", "customer", "order", "inventory_movement"] as const;
export type PosEntity = (typeof POS_ENTITIES)[number];

export const POS_OPERATIONS = ["create", "update", "delete"] as const;
export type PosOperation = (typeof POS_OPERATIONS)[number];

export const POS_OUTBOX_STATUSES = ["pending", "claimed", "sent", "failed", "dead"] as const;
export type PosOutboxStatus = (typeof POS_OUTBOX_STATUSES)[number];

/* ────────────────────────────────────────────────────────────────────────────
   Catalogue
   ──────────────────────────────────────────────────────────────────────────*/

export const brands = sqliteTable(
  "brands",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** Stable slug from brands.json ("torch"). The catalogue's natural key. */
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    /** Fahrenheit's own house brand, merchandised differently. */
    house: integer("house", { mode: "boolean" }).notNull().default(false),
    blurb: text("blurb"),
    sortOrder: integer("sort_order").notNull().default(0),
    ...timestamps,
  },
  (table) => [uniqueIndex("brands_slug_unique").on(table.slug)],
);

/**
 * Tires AND services live in one table, discriminated by `kind`, so a cart
 * line, an order line and an inventory movement all point at the same shape
 * no matter what is being sold. Tire spec columns are null for services;
 * `unit` and the service columns are null for tires.
 */
export const products = sqliteTable(
  "products",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sku: text("sku").notNull(),
    slug: text("slug").notNull(),
    kind: text("kind").notNull(), // ProductKind
    name: text("name").notNull(),
    /** Product line, e.g. "W-1 Winter". Null for services. */
    line: text("line"),
    brandId: integer("brand_id").references(() => brands.id),
    /** TireCategory for tires, ServiceKind for services. */
    category: text("category").notNull(),
    blurb: text("blurb"),
    /** JSON array of short feature strings. */
    features: text("features"),

    priceCents: integer("price_cents").notNull(),
    /** Struck-through "was" price, or null when there is nothing to compare to. */
    compareAtCents: integer("compare_at_cents"),
    /** Landed cost. Owner-only; drives the margin column on the dashboard. */
    costCents: integer("cost_cents"),
    /** "per tire" | "per season" | "per vehicle". */
    unit: text("unit").notNull().default("per tire"),

    // ── Tire specification. All null when kind = 'service'. ──
    treadPattern: text("tread_pattern"), // TreadPattern, drives the 3D model
    width: integer("width"),
    aspect: integer("aspect"),
    rim: integer("rim"),
    /** Denormalised "225/65R17" so size search is one indexed equality test. */
    sizeCode: text("size_code"),
    loadIndex: text("load_index"),
    speedRating: text("speed_rating"),
    utqgTreadwear: integer("utqg_treadwear"),
    utqgTraction: text("utqg_traction"),
    utqgTemperature: text("utqg_temperature"),
    /** 3PMSF severe snow service rating. */
    severeSnow: integer("severe_snow", { mode: "boolean" }).notNull().default(false),
    mudSnow: integer("mud_snow", { mode: "boolean" }).notNull().default(false),
    runFlat: integer("run_flat", { mode: "boolean" }).notNull().default(false),
    warrantyKm: integer("warranty_km"),
    /** JSON array: ["passenger", "suv", "truck"]. */
    vehicleTypes: text("vehicle_types"),

    /**
     * Cached on-hand count. inventoryMovements is the ledger of record; this
     * column is the running balance so a listing page does not have to sum the
     * ledger. Rebuilt by the seed and maintained alongside every movement.
     */
    stock: integer("stock").notNull().default(0),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    featured: integer("featured", { mode: "boolean" }).notNull().default(false),

    ...posColumns,
    ...timestamps,
  },
  (table) => [
    uniqueIndex("products_sku_unique").on(table.sku),
    uniqueIndex("products_slug_unique").on(table.slug),
    index("products_kind_idx").on(table.kind),
    index("products_category_idx").on(table.category),
    index("products_brand_idx").on(table.brandId),
    index("products_size_idx").on(table.width, table.aspect, table.rim),
    index("products_size_code_idx").on(table.sizeCode),
    index("products_external_ref_idx").on(table.externalRef),
  ],
);

/* ────────────────────────────────────────────────────────────────────────────
   Fitment — year/make/model/trim to tire size
   ──────────────────────────────────────────────────────────────────────────*/

export const fitmentVehicles = sqliteTable(
  "fitment_vehicles",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    year: integer("year").notNull(),
    make: text("make").notNull(),
    model: text("model").notNull(),
    trim: text("trim"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("fitment_vehicles_unique").on(table.year, table.make, table.model, table.trim),
    index("fitment_vehicles_make_idx").on(table.make),
    index("fitment_vehicles_year_idx").on(table.year),
  ],
);

export const fitmentSizes = sqliteTable(
  "fitment_sizes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    vehicleId: integer("vehicle_id")
      .notNull()
      .references(() => fitmentVehicles.id, { onDelete: "cascade" }),
    width: integer("width").notNull(),
    aspect: integer("aspect").notNull(),
    rim: integer("rim").notNull(),
    /** "all" | "front" | "rear" — staggered setups list two rows. */
    position: text("position").notNull().default("all"),
    sizeCode: text("size_code").notNull(),
    /** OE size vs an approved alternate. */
    oem: integer("oem", { mode: "boolean" }).notNull().default(true),
    ...timestamps,
  },
  (table) => [
    index("fitment_sizes_vehicle_idx").on(table.vehicleId),
    index("fitment_sizes_size_code_idx").on(table.sizeCode),
  ],
);

/* ────────────────────────────────────────────────────────────────────────────
   Identity
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Passwords are scrypt(password, salt, 64) with a 16-byte random salt, both
 * stored hex, salt in its own column. scripts/seed.mjs and src/lib/auth must
 * agree on these parameters exactly.
 */
export const users = sqliteTable(
  "users",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    email: text("email").notNull(),
    name: text("name").notNull(),
    passwordHash: text("password_hash").notNull(),
    passwordSalt: text("password_salt").notNull(),
    role: text("role").notNull().default("customer"), // UserRole
    accountType: text("account_type").notNull().default("retail"), // AccountType
    phone: text("phone"),
    city: text("city"),
    /** Staff-visible note on the account. */
    notes: text("notes"),
    marketingOptIn: integer("marketing_opt_in", { mode: "boolean" }).notNull().default(false),
    lastLoginAt: integer("last_login_at"),
    ...posColumns,
    ...timestamps,
  },
  (table) => [
    uniqueIndex("users_email_unique").on(table.email),
    index("users_role_idx").on(table.role),
    index("users_external_ref_idx").on(table.externalRef),
  ],
);

export const sessions = sqliteTable(
  "sessions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    token: text("token").notNull(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: integer("expires_at").notNull(),
    userAgent: text("user_agent"),
    ip: text("ip"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("sessions_token_unique").on(table.token),
    index("sessions_user_idx").on(table.userId),
    index("sessions_expires_idx").on(table.expiresAt),
  ],
);

export const addresses = sqliteTable(
  "addresses",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    label: text("label"),
    line1: text("line1").notNull(),
    line2: text("line2"),
    city: text("city").notNull(),
    province: text("province").notNull().default("ON"),
    postalCode: text("postal_code").notNull(),
    country: text("country").notNull().default("CA"),
    phone: text("phone"),
    isDefault: integer("is_default", { mode: "boolean" }).notNull().default(false),
    ...timestamps,
  },
  (table) => [index("addresses_user_idx").on(table.userId)],
);

/** A customer's saved vehicle. Storage contracts and appointments hang off these. */
export const vehicles = sqliteTable(
  "vehicles",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    year: integer("year").notNull(),
    make: text("make").notNull(),
    model: text("model").notNull(),
    trim: text("trim"),
    plate: text("plate"),
    /** What the customer calls it: "The wagon". Shown on the storage card. */
    nickname: text("nickname"),
    /** Denormalised current fitment so the shop does not re-look-it-up. */
    sizeCode: text("size_code"),
    isDefault: integer("is_default", { mode: "boolean" }).notNull().default(false),
    ...timestamps,
  },
  (table) => [
    index("vehicles_user_idx").on(table.userId),
    index("vehicles_plate_idx").on(table.plate),
  ],
);

/* ────────────────────────────────────────────────────────────────────────────
   Cart
   ──────────────────────────────────────────────────────────────────────────*/

export const carts = sqliteTable(
  "carts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** Cookie token, so an anonymous cart survives until sign-in. */
    token: text("token").notNull(),
    userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
    status: text("status").notNull().default("active"), // CartStatus
    /** JSON array of coupon codes the shopper has entered, valid or not. */
    couponCodes: text("coupon_codes"),
    /** The vehicle the shopper is buying for, if they used fitment search. */
    vehicleId: integer("vehicle_id").references(() => vehicles.id, { onDelete: "set null" }),
    /** Chosen fulfilment, which decides whether installation is priced in. */
    fulfilment: text("fulfilment").notNull().default("install"), // FulfilmentMode
    convertedOrderId: integer("converted_order_id"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("carts_token_unique").on(table.token),
    index("carts_user_idx").on(table.userId),
    index("carts_status_idx").on(table.status),
  ],
);

export const cartLines = sqliteTable(
  "cart_lines",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    cartId: integer("cart_id")
      .notNull()
      .references(() => carts.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id),
    /** Denormalised so the pricing engine never has to join to price a cart. */
    sku: text("sku").notNull(),
    kind: text("kind").notNull(), // ProductKind
    category: text("category").notNull(),
    brandSlug: text("brand_slug"),
    qty: integer("qty").notNull().default(1),
    unitPriceCents: integer("unit_price_cents").notNull(),
    /** Set when the line was added by a bundle rather than by the shopper. */
    addedByPromotionId: integer("added_by_promotion_id"),
    ...timestamps,
  },
  (table) => [
    index("cart_lines_cart_idx").on(table.cartId),
    uniqueIndex("cart_lines_cart_sku_unique").on(table.cartId, table.sku),
  ],
);

/* ────────────────────────────────────────────────────────────────────────────
   Orders
   ──────────────────────────────────────────────────────────────────────────*/

export const orders = sqliteTable(
  "orders",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** Human reference printed on the invoice: "FT-2026-0142". */
    reference: text("reference").notNull(),
    userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
    /** Captured at checkout so an order survives the customer deleting the account. */
    email: text("email").notNull(),
    name: text("name").notNull(),
    phone: text("phone"),

    status: text("status").notNull().default("pending"), // OrderStatus
    fulfilment: text("fulfilment").notNull().default("install"), // FulfilmentMode
    vehicleId: integer("vehicle_id").references(() => vehicles.id, { onDelete: "set null" }),
    addressId: integer("address_id").references(() => addresses.id, { onDelete: "set null" }),

    /** Money. Every one of these is the total of its order lines / rules. */
    subtotalCents: integer("subtotal_cents").notNull().default(0),
    discountTotalCents: integer("discount_total_cents").notNull().default(0),
    ecoFeeCents: integer("eco_fee_cents").notNull().default(0),
    installationCents: integer("installation_cents").notNull().default(0),
    taxCents: integer("tax_cents").notNull().default(0),
    totalCents: integer("total_cents").notNull().default(0),
    currency: text("currency").notNull().default("CAD"),

    /** Demo payments: card brand + last four only, never a PAN. */
    paymentMethod: text("payment_method"),
    paymentLast4: text("payment_last4"),

    notes: text("notes"),
    placedAt: integer("placed_at").notNull(),
    paidAt: integer("paid_at"),
    fulfilledAt: integer("fulfilled_at"),
    cancelledAt: integer("cancelled_at"),

    ...posColumns,
    ...timestamps,
  },
  (table) => [
    uniqueIndex("orders_reference_unique").on(table.reference),
    index("orders_user_idx").on(table.userId),
    index("orders_status_idx").on(table.status),
    index("orders_placed_at_idx").on(table.placedAt),
    index("orders_external_ref_idx").on(table.externalRef),
  ],
);

export const orderLines = sqliteTable(
  "order_lines",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    orderId: integer("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    /** Nullable: the catalogue can retire a product, the order still reads. */
    productId: integer("product_id").references(() => products.id, { onDelete: "set null" }),
    /** Everything needed to render a historic line without touching products. */
    sku: text("sku").notNull(),
    name: text("name").notNull(),
    kind: text("kind").notNull(), // ProductKind
    category: text("category").notNull(),
    brandSlug: text("brand_slug"),
    sizeCode: text("size_code"),
    loadIndex: text("load_index"),
    speedRating: text("speed_rating"),

    qty: integer("qty").notNull(),
    unitPriceCents: integer("unit_price_cents").notNull(),
    lineSubtotalCents: integer("line_subtotal_cents").notNull(),
    lineDiscountCents: integer("line_discount_cents").notNull().default(0),
    lineTotalCents: integer("line_total_cents").notNull(),
    /** Cost at time of sale, frozen for the margin report. */
    unitCostCents: integer("unit_cost_cents"),
    ...timestamps,
  },
  (table) => [
    index("order_lines_order_idx").on(table.orderId),
    index("order_lines_product_idx").on(table.productId),
    index("order_lines_sku_idx").on(table.sku),
  ],
);

/** One row per discount that actually landed on an order. Mirrors AppliedDiscount. */
export const orderDiscounts = sqliteTable(
  "order_discounts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    orderId: integer("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    promotionId: integer("promotion_id").references(() => promotions.id, { onDelete: "set null" }),
    /** The code the shopper typed, or null for an automatic promotion. */
    code: text("code"),
    label: text("label").notNull(),
    amountCents: integer("amount_cents").notNull(),
    /** "line" | "order" — matches AppliedDiscount.scope. */
    scope: text("scope").notNull(),
    /** Set when scope = "line". */
    sku: text("sku"),
    ...timestamps,
  },
  (table) => [
    index("order_discounts_order_idx").on(table.orderId),
    index("order_discounts_promotion_idx").on(table.promotionId),
  ],
);

/* ────────────────────────────────────────────────────────────────────────────
   Seasonal storage — the recurring-revenue product
   ──────────────────────────────────────────────────────────────────────────*/

export const storageContracts = sqliteTable(
  "storage_contracts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** "STG-2026-0031". Printed on the bay tag. */
    reference: text("reference").notNull(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    vehicleId: integer("vehicle_id").references(() => vehicles.id, { onDelete: "set null" }),
    orderId: integer("order_id").references(() => orders.id, { onDelete: "set null" }),

    /** Physical rack location: "B-14-03" = block B, rack 14, shelf 03. */
    bay: text("bay").notNull(),
    /** Which set is IN the rack right now. */
    season: text("season").notNull(), // "winter" | "summer"
    tireCount: integer("tire_count").notNull().default(4),
    /** "225/65R17 winter on steel wheels". */
    tireDescription: text("tire_description"),
    sizeCode: text("size_code"),
    /** JSON array of tread depths in 32nds, one per tire, taken at intake. */
    treadDepths: text("tread_depths"),

    startsAt: integer("starts_at").notNull(),
    endsAt: integer("ends_at").notNull(),
    status: text("status").notNull().default("active"), // StorageStatus
    priceCents: integer("price_cents").notNull(),
    autoRenew: integer("auto_renew", { mode: "boolean" }).notNull().default(false),
    /** Set once the customer has been told their swap window is open. */
    reminderSentAt: integer("reminder_sent_at"),
    notes: text("notes"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("storage_contracts_reference_unique").on(table.reference),
    index("storage_contracts_user_idx").on(table.userId),
    index("storage_contracts_status_idx").on(table.status),
    index("storage_contracts_bay_idx").on(table.bay),
    index("storage_contracts_ends_at_idx").on(table.endsAt),
  ],
);

/* ────────────────────────────────────────────────────────────────────────────
   Shop floor
   ──────────────────────────────────────────────────────────────────────────*/

export const appointments = sqliteTable(
  "appointments",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** "APT-2026-0417". */
    reference: text("reference").notNull(),
    userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
    vehicleId: integer("vehicle_id").references(() => vehicles.id, { onDelete: "set null" }),
    orderId: integer("order_id").references(() => orders.id, { onDelete: "set null" }),
    storageContractId: integer("storage_contract_id").references(() => storageContracts.id, {
      onDelete: "set null",
    }),
    /** The service product being performed, for pricing and reporting. */
    serviceProductId: integer("service_product_id").references(() => products.id, {
      onDelete: "set null",
    }),

    type: text("type").notNull(), // AppointmentType
    /** Physical service bay, 1–4. */
    bay: integer("bay").notNull(),
    startsAt: integer("starts_at").notNull(),
    endsAt: integer("ends_at").notNull(),
    durationMinutes: integer("duration_minutes").notNull().default(60),
    status: text("status").notNull().default("booked"), // AppointmentStatus
    /** Free text the customer left, and the tech's note back. */
    customerNote: text("customer_note"),
    techNote: text("tech_note"),
    assignedTo: integer("assigned_to").references(() => users.id, { onDelete: "set null" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("appointments_reference_unique").on(table.reference),
    index("appointments_starts_at_idx").on(table.startsAt),
    index("appointments_user_idx").on(table.userId),
    index("appointments_status_idx").on(table.status),
    uniqueIndex("appointments_bay_slot_unique").on(table.bay, table.startsAt),
  ],
);

/* ────────────────────────────────────────────────────────────────────────────
   Promotions
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * The promotion header. `type` is the discriminator; the actual mechanics live
 * in promotionRules so that adding a mechanic never means adding a nullable
 * column here.
 *
 * Evaluation order: promotions are sorted by `priority` ascending (0 first).
 * The first matching promotion with `exclusive = 1` wins outright and
 * suppresses every promotion below it. Promotions with `stackable = 0` may
 * combine with higher-priority promotions already applied but block any that
 * follow them.
 */
export const promotions = sqliteTable(
  "promotions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    type: text("type").notNull(), // PromotionType

    /** 1 = the shopper must enter a coupon code; 0 = applies automatically. */
    requiresCode: integer("requires_code", { mode: "boolean" }).notNull().default(false),
    stackable: integer("stackable", { mode: "boolean" }).notNull().default(true),
    exclusive: integer("exclusive", { mode: "boolean" }).notNull().default(false),
    /** Lower runs first and wins ties. */
    priority: integer("priority").notNull().default(100),

    /** Null start = always started. Null end = no expiry. */
    startsAt: integer("starts_at"),
    endsAt: integer("ends_at"),
    status: text("status").notNull().default("active"), // PromotionStatus
    audience: text("audience").notNull().default("all"), // PromotionAudience

    /** Global redemption cap across all customers, null = unlimited. */
    usageLimit: integer("usage_limit"),
    perCustomerLimit: integer("per_customer_limit"),
    usageCount: integer("usage_count").notNull().default(0),

    /** Short merchandising label, e.g. "SAVE $80 ON 4". */
    badgeLabel: text("badge_label"),
    termsText: text("terms_text"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("promotions_slug_unique").on(table.slug),
    index("promotions_status_idx").on(table.status),
    index("promotions_window_idx").on(table.startsAt, table.endsAt),
    index("promotions_priority_idx").on(table.priority),
  ],
);

/**
 * Typed rules. `ruleType` is the discriminator and decides which other columns
 * are meaningful:
 *
 *   target    — scope + selectorKind/selectorValue: which lines this promotion
 *               looks at. A promotion with no target row targets the order.
 *   condition — minQty / maxQty / minSubtotalCents / buyQty: what has to be
 *               true of the targeted lines before the benefit fires.
 *   benefit   — benefitKind + percentBps | amountCents | fixedPriceCents |
 *               freeSku, plus applyTo and getQty: what the shopper gets.
 *
 * A BOGO is one target + one condition (buyQty) + one benefit (getQty,
 * applyTo = "cheapest"). A quantity tier is one target + one condition
 * (minQty) + one benefit. A bundle is two targets + one benefit with
 * fixedPriceCents. Ladders (4 tires save $80, 6 save $150) are two rule
 * triples on one promotion, distinguished by `tier`.
 */
export const promotionRules = sqliteTable(
  "promotion_rules",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    promotionId: integer("promotion_id")
      .notNull()
      .references(() => promotions.id, { onDelete: "cascade" }),
    ruleType: text("rule_type").notNull(), // RuleType

    /** Rules sharing a `tier` form one ladder rung; highest satisfied tier wins. */
    tier: integer("tier").notNull().default(0),
    sortOrder: integer("sort_order").notNull().default(0),

    // ── target ──
    scope: text("scope"), // RuleScope
    /** "sku" | "brand" | "category" | "kind" | "any". */
    selectorKind: text("selector_kind"),
    /** The value to match; JSON array when comparator = "in". */
    selectorValue: text("selector_value"),
    comparator: text("comparator").default("eq"), // "eq" | "in" | "not_in"

    // ── condition ──
    minQty: integer("min_qty"),
    maxQty: integer("max_qty"),
    minSubtotalCents: integer("min_subtotal_cents"),
    /** BOGO: buy this many at full price. */
    buyQty: integer("buy_qty"),

    // ── benefit ──
    benefitKind: text("benefit_kind"), // BenefitKind
    /** Percentages are integer basis points: 1000 = 10%. No floats in money. */
    percentBps: integer("percent_bps"),
    amountCents: integer("amount_cents"),
    /** Bundle / set price for everything the targets matched. */
    fixedPriceCents: integer("fixed_price_cents"),
    /** BOGO / threshold reward: how many units the benefit covers. */
    getQty: integer("get_qty"),
    /** The service or product handed over free by a threshold reward. */
    freeSku: text("free_sku"),
    applyTo: text("apply_to").default("each"), // BenefitApplyTo
    /** Ceiling on what this rule can take off, null = uncapped. */
    maxDiscountCents: integer("max_discount_cents"),

    notes: text("notes"),
    ...timestamps,
  },
  (table) => [
    index("promotion_rules_promotion_idx").on(table.promotionId),
    index("promotion_rules_type_idx").on(table.ruleType),
  ],
);

/**
 * Codes are separate from promotions so one promotion can run several codes
 * (a public code and a per-influencer code) each with their own caps.
 */
export const coupons = sqliteTable(
  "coupons",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** Always stored uppercase; look up with the input uppercased. */
    code: text("code").notNull(),
    promotionId: integer("promotion_id")
      .notNull()
      .references(() => promotions.id, { onDelete: "cascade" }),
    /** Null falls back to the promotion's cap. */
    usageLimit: integer("usage_limit"),
    perCustomerLimit: integer("per_customer_limit"),
    usageCount: integer("usage_count").notNull().default(0),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    /** Narrower window than the promotion's, when set. */
    startsAt: integer("starts_at"),
    endsAt: integer("ends_at"),
    /** Single-customer code, e.g. a service-recovery gesture. */
    restrictedToUserId: integer("restricted_to_user_id").references(() => users.id, {
      onDelete: "cascade",
    }),
    note: text("note"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("coupons_code_unique").on(table.code),
    index("coupons_promotion_idx").on(table.promotionId),
  ],
);

/** One row per discount actually consumed, so usage caps are enforceable. */
export const promotionRedemptions = sqliteTable(
  "promotion_redemptions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    promotionId: integer("promotion_id")
      .notNull()
      .references(() => promotions.id, { onDelete: "cascade" }),
    couponId: integer("coupon_id").references(() => coupons.id, { onDelete: "set null" }),
    orderId: integer("order_id").references(() => orders.id, { onDelete: "cascade" }),
    userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
    code: text("code"),
    amountCents: integer("amount_cents").notNull(),
    redeemedAt: integer("redeemed_at").notNull(),
    ...timestamps,
  },
  (table) => [
    index("promotion_redemptions_promotion_idx").on(table.promotionId),
    index("promotion_redemptions_user_idx").on(table.userId),
    index("promotion_redemptions_order_idx").on(table.orderId),
  ],
);

/* ────────────────────────────────────────────────────────────────────────────
   Inventory — an audit trail, not a mutable number
   ──────────────────────────────────────────────────────────────────────────*/

export const inventoryMovements = sqliteTable(
  "inventory_movements",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    sku: text("sku").notNull(),
    /** Signed: positive receives stock, negative consumes it. Never zero. */
    delta: integer("delta").notNull(),
    reason: text("reason").notNull(), // InventoryReason
    /** Running balance after this movement, so the ledger is self-checking. */
    balanceAfter: integer("balance_after").notNull(),
    orderId: integer("order_id").references(() => orders.id, { onDelete: "set null" }),
    /** PO number, supplier packing slip, or the order reference. */
    reference: text("reference"),
    /** The staff member who recorded it, null for system-generated movements. */
    userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
    unitCostCents: integer("unit_cost_cents"),
    note: text("note"),
    occurredAt: integer("occurred_at").notNull(),
    ...posColumns,
    ...timestamps,
  },
  (table) => [
    index("inventory_movements_product_idx").on(table.productId),
    index("inventory_movements_occurred_at_idx").on(table.occurredAt),
    index("inventory_movements_order_idx").on(table.orderId),
    index("inventory_movements_external_ref_idx").on(table.externalRef),
  ],
);

/* ────────────────────────────────────────────────────────────────────────────
   POS integration. No adapter exists yet; these tables are the contract it
   will be written against. See src/db/README.md.
   ──────────────────────────────────────────────────────────────────────────*/

/** Append-only queue of local changes waiting for the POS adapter to drain. */
export const posOutbox = sqliteTable(
  "pos_outbox",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    entity: text("entity").notNull(), // PosEntity
    entityId: integer("entity_id").notNull(),
    operation: text("operation").notNull(), // PosOperation
    /** JSON snapshot of the row as it was when queued. */
    payload: text("payload").notNull(),
    status: text("status").notNull().default("pending"), // PosOutboxStatus
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    /** Backoff gate: a worker only claims rows whose availableAt has passed. */
    availableAt: integer("available_at").notNull(),
    claimedAt: integer("claimed_at"),
    claimedBy: text("claimed_by"),
    sentAt: integer("sent_at"),
    /** entity:entityId:revision — lets a worker collapse repeat writes. */
    dedupeKey: text("dedupe_key"),
    ...timestamps,
  },
  (table) => [
    index("pos_outbox_status_idx").on(table.status, table.availableAt),
    index("pos_outbox_entity_idx").on(table.entity, table.entityId),
    index("pos_outbox_dedupe_idx").on(table.dedupeKey),
  ],
);

/** Every sync attempt in either direction, kept for reconciliation. */
export const posSyncLog = sqliteTable(
  "pos_sync_log",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** "push" = we sent it to the POS. "pull" = the POS sent it to us. */
    direction: text("direction").notNull(),
    entity: text("entity").notNull(), // PosEntity
    entityId: integer("entity_id"),
    externalRef: text("external_ref"),
    operation: text("operation").notNull(),
    /** "ok" | "error" | "skipped" | "conflict". */
    status: text("status").notNull(),
    message: text("message"),
    payload: text("payload"),
    durationMs: integer("duration_ms"),
    outboxId: integer("outbox_id").references(() => posOutbox.id, { onDelete: "set null" }),
    occurredAt: integer("occurred_at").notNull(),
    ...timestamps,
  },
  (table) => [
    index("pos_sync_log_entity_idx").on(table.entity, table.entityId),
    index("pos_sync_log_occurred_at_idx").on(table.occurredAt),
    index("pos_sync_log_status_idx").on(table.status),
  ],
);

/* ────────────────────────────────────────────────────────────────────────────
   Audit
   ──────────────────────────────────────────────────────────────────────────*/

export const auditLog = sqliteTable(
  "audit_log",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
    /** Frozen copies so the log still reads after the account is gone. */
    actorEmail: text("actor_email"),
    actorRole: text("actor_role"),
    action: text("action").notNull(),
    entity: text("entity").notNull(),
    entityId: integer("entity_id"),
    /** One line a human can scan: "Marked FT-2026-0142 fulfilled". */
    summary: text("summary").notNull(),
    /** JSON snapshots of the changed fields only, not the whole row. */
    before: text("before"),
    after: text("after"),
    ip: text("ip"),
    occurredAt: integer("occurred_at").notNull(),
    ...timestamps,
  },
  (table) => [
    index("audit_log_entity_idx").on(table.entity, table.entityId),
    index("audit_log_occurred_at_idx").on(table.occurredAt),
    index("audit_log_user_idx").on(table.userId),
  ],
);

/* ────────────────────────────────────────────────────────────────────────────
   Kaissa, the shop's POS. Spec: docs/KAISSA_STOREFRONT_INTEGRATION.md
   Kaissa never calls the website; the website pulls. These tables hold the
   catalogue copy it browses, the orders it hands over, the payment each order
   rides on, and the shop's email outbox. scripts/db-migrate.mjs adds them to a
   database built before they existed.
   ──────────────────────────────────────────────────────────────────────────*/

export const KAISSA_SYNC_KINDS = ["catalog_full", "catalog_incremental"] as const;
export type KaissaSyncKind = (typeof KAISSA_SYNC_KINDS)[number];

export const KAISSA_SYNC_STATUSES = ["running", "ok", "failed"] as const;
export type KaissaSyncStatus = (typeof KAISSA_SYNC_STATUSES)[number];

/**
 * Where a web order stands with Kaissa (spec section 6.4):
 *   pending    saved before the payment is authorised; the only state ever resent
 *   sent       201, or 200 with idempotent_replay; the payment was captured
 *   refused    422 VAL_ORDER_UNFULFILLABLE or 409 VAL_CHANNEL_INACTIVE; voided
 *   failed     400, 401, 413 or another 4xx, a bug or a bad key; voided
 *   abandoned  never confirmed, voided before the authorisation lapsed
 */
export const KAISSA_ORDER_STATES = ["pending", "sent", "refused", "failed", "abandoned"] as const;
export type KaissaOrderState = (typeof KAISSA_ORDER_STATES)[number];

export const PAYMENT_PROVIDER_IDS = ["simulated"] as const;
export type PaymentProviderId = (typeof PAYMENT_PROVIDER_IDS)[number];

/** authorised -> captured | voided. `refunded` and `failed` are for a real provider to record. */
export const PAYMENT_STATES = ["authorised", "captured", "voided", "refunded", "failed"] as const;
export type PaymentState = (typeof PAYMENT_STATES)[number];

export const EMAIL_KINDS = [
  "order_exception",
  "order_delayed",
  "customer_order_delayed",
  "order_refused",
  "order_cancelled",
  "order_returned",
  "appointment_request",
  "customer_cancel_request",
  "integration_alert",
] as const;
export type EmailKind = (typeof EMAIL_KINDS)[number];

/** Nothing sends email yet, so every row stays `queued`. */
export const EMAIL_STATUSES = ["queued", "sent", "failed"] as const;
export type EmailStatus = (typeof EMAIL_STATUSES)[number];

/** One row per catalogue sync, so admin can see when Kaissa was last read and what it said. */
export const kaissaSyncRuns = sqliteTable(
  "kaissa_sync_runs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kind: text("kind").notNull(), // KaissaSyncKind
    startedAt: integer("started_at").notNull().default(now),
    finishedAt: integer("finished_at"),
    status: text("status").notNull().default("running"), // KaissaSyncStatus
    pages: integer("pages").notNull().default(0),
    productsSeen: integer("products_seen").notNull().default(0),
    productsUpserted: integer("products_upserted").notNull().default(0),
    productsDeactivated: integer("products_deactivated").notNull().default(0),
    /** What Kaissa reported on failure. Never the key, never a request. */
    errorCode: text("error_code"),
    requestId: text("request_id"),
    message: text("message"),
    ...timestamps,
  },
  (table) => [
    index("kaissa_sync_runs_kind_started_idx").on(table.kind, table.startedAt),
    index("kaissa_sync_runs_status_idx").on(table.status),
  ],
);

/**
 * The website's copy of Kaissa's catalogue, for browsing and search only.
 * Nothing is sold from it: add to cart and checkout re-read availability live
 * (hard rule 3, spec section 8). `updated_since` misses price, stock and
 * listing changes, so a full resync runs at least nightly.
 */
export const kaissaListings = sqliteTable(
  "kaissa_listings",
  {
    /** Kaissa's website SKU. Orders go against this. */
    sku: text("sku").primaryKey(),
    kaissaProductId: text("kaissa_product_id").notNull(),
    /** The shop's internal code. Display only; never order against it. */
    customSku: text("custom_sku"),
    /** Typed by shop staff. Render as text, never as HTML. */
    name: text("name").notNull(),
    brand: text("brand"),
    category: text("category"),
    subcategory: text("subcategory"),
    /** Before tax, converted from Kaissa's dollars on arrival. Null when Kaissa has no price. */
    priceCents: integer("price_cents"),
    tireSize: text("tire_size"),
    season: text("season"),
    loadIndex: text("load_index"),
    speedRating: text("speed_rating"),
    unitOfMeasure: text("unit_of_measure"),
    // The boolean defaults fail closed: a row written without them caps quantity and cannot be ordered.
    stocked: integer("stocked", { mode: "boolean" }).notNull().default(true),
    imageUrl: text("image_url"),
    /** Units Kaissa may promise. Null when not stocked. */
    available: integer("available"),
    inStock: integer("in_stock", { mode: "boolean" }).notNull().default(false),
    backorderable: integer("backorderable", { mode: "boolean" }).notNull().default(false),
    orderable: integer("orderable", { mode: "boolean" }).notNull().default(false),
    /** Kaissa's updated_at, verbatim ISO 8601. */
    kaissaUpdatedAt: text("kaissa_updated_at"),
    /** A local products row this listing was matched to, if any. */
    productId: integer("product_id").references(() => products.id, { onDelete: "set null" }),
    syncedAt: integer("synced_at"),
    /** Not a foreign key: sync runs are a log and can be pruned without touching listings. */
    syncRunId: integer("sync_run_id"),
    ...timestamps,
  },
  (table) => [
    index("kaissa_listings_product_idx").on(table.productId),
    index("kaissa_listings_kaissa_product_idx").on(table.kaissaProductId),
    index("kaissa_listings_tire_size_idx").on(table.tireSize),
  ],
);

/**
 * One row per payment authorisation. No card data, ever: the provider's opaque
 * reference, the amount, the state and when it changed. `amountCents` is the
 * order's channel_total. Written only through src/lib/payments.
 */
export const payments = sqliteTable(
  "payments",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    provider: text("provider").notNull(), // PaymentProviderId
    /** The provider's opaque id for this authorisation. */
    reference: text("reference").notNull(),
    /** No ON DELETE action: an order holding a payment cannot be deleted by accident. */
    orderId: integer("order_id")
      .notNull()
      .references(() => orders.id),
    amountCents: integer("amount_cents").notNull(),
    currency: text("currency").notNull().default("CAD"),
    state: text("state").notNull(), // PaymentState
    authorisedAt: integer("authorised_at"),
    capturedAt: integer("captured_at"),
    voidedAt: integer("voided_at"),
    voidReason: text("void_reason"),
    /** The hold lapses here. Capture refuses after it; void still works. */
    expiresAt: integer("expires_at"),
    lastError: text("last_error"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("payments_reference_unique").on(table.reference),
    index("payments_order_idx").on(table.orderId),
    index("payments_state_expires_idx").on(table.state, table.expiresAt),
  ],
);

/**
 * The pending record of spec section 6.4: one row per web order handed to
 * Kaissa, written before the payment is authorised. `requestBody` is the exact
 * JSON sent on the first attempt and on every retry, and `externalOrderId` is
 * created once and never regenerated (hard rule 6). Kaissa owns the order's
 * status; the website only reads it back.
 */
export const kaissaOrders = sqliteTable(
  "kaissa_orders",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** No ON DELETE action: an order that reached Kaissa cannot be deleted by accident. */
    orderId: integer("order_id")
      .notNull()
      .references(() => orders.id),
    /** "web-" + the order reference, 24 characters at most. */
    externalOrderId: text("external_order_id").notNull(),
    /** JSON CreateOrderRequest. Dollars, because it is the wire body; money is worked out in cents first. */
    requestBody: text("request_body").notNull(),
    state: text("state").notNull().default("pending"), // KaissaOrderState
    attempts: integer("attempts").notNull().default(0),
    /** Backoff gate for the retry job. */
    nextAttemptAt: integer("next_attempt_at"),
    firstAttemptAt: integer("first_attempt_at"),
    /** The last failure as Kaissa reported it. Never the key. */
    lastErrorCode: text("last_error_code"),
    lastHttpStatus: integer("last_http_status"),
    lastRequestId: text("last_request_id"),
    lastUserMessage: text("last_user_message"),
    paymentId: integer("payment_id").references(() => payments.id, { onDelete: "set null" }),
    /** From Kaissa's response once it holds the order. */
    kaissaOrderId: text("kaissa_order_id"),
    kaissaOrderNumber: text("kaissa_order_number"),
    kaissaStatus: text("kaissa_status"), // received | accepted | fulfilled | cancelled | returned
    /** JSON array of OrderException. */
    exceptions: text("exceptions"),
    idempotentReplay: integer("idempotent_replay", { mode: "boolean" }).notNull().default(false),
    statusCheckedAt: integer("status_checked_at"),
    /** Set once the shop and the customer have been told the order is delayed. */
    delayNotifiedAt: integer("delay_notified_at"),
    /** The Kaissa status the shop was last emailed about, so each change notifies once. */
    lastNotifiedStatus: text("last_notified_status"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("kaissa_orders_order_unique").on(table.orderId),
    uniqueIndex("kaissa_orders_external_order_id_unique").on(table.externalOrderId),
    index("kaissa_orders_state_next_attempt_idx").on(table.state, table.nextAttemptAt),
    index("kaissa_orders_kaissa_status_idx").on(table.kaissaStatus),
    index("kaissa_orders_payment_idx").on(table.paymentId),
  ],
);

/**
 * The shop's email as rows: nothing is sent, staff read them in admin. Plain
 * text only, rendered as text. A non-null `dedupeKey` makes a notification
 * once-only however often the code path runs; NULL keys never collide.
 */
export const emailOutbox = sqliteTable(
  "email_outbox",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kind: text("kind").notNull(), // EmailKind
    toAddress: text("to_address").notNull(),
    subject: text("subject").notNull(),
    bodyText: text("body_text").notNull(),
    orderId: integer("order_id").references(() => orders.id, { onDelete: "set null" }),
    /** Order number, external order id or appointment reference: whatever staff search by. */
    relatedRef: text("related_ref"),
    status: text("status").notNull().default("queued"), // EmailStatus
    dedupeKey: text("dedupe_key"),
    sentAt: integer("sent_at"),
    lastError: text("last_error"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("email_outbox_dedupe_key_unique").on(table.dedupeKey),
    index("email_outbox_status_created_idx").on(table.status, table.createdAt),
    index("email_outbox_order_idx").on(table.orderId),
  ],
);

export type KaissaSyncRun = typeof kaissaSyncRuns.$inferSelect;
export type NewKaissaSyncRun = typeof kaissaSyncRuns.$inferInsert;
export type KaissaListing = typeof kaissaListings.$inferSelect;
export type NewKaissaListing = typeof kaissaListings.$inferInsert;
export type Payment = typeof payments.$inferSelect;
export type NewPayment = typeof payments.$inferInsert;
export type KaissaOrderRow = typeof kaissaOrders.$inferSelect;
export type NewKaissaOrderRow = typeof kaissaOrders.$inferInsert;
export type EmailOutboxRow = typeof emailOutbox.$inferSelect;
export type NewEmailOutboxRow = typeof emailOutbox.$inferInsert;

/* ────────────────────────────────────────────────────────────────────────────
   Row types
   ──────────────────────────────────────────────────────────────────────────*/

export type Brand = typeof brands.$inferSelect;
export type NewBrand = typeof brands.$inferInsert;
export type Product = typeof products.$inferSelect;
export type NewProduct = typeof products.$inferInsert;
export type FitmentVehicle = typeof fitmentVehicles.$inferSelect;
export type FitmentSize = typeof fitmentSizes.$inferSelect;
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Session = typeof sessions.$inferSelect;
export type Address = typeof addresses.$inferSelect;
export type Vehicle = typeof vehicles.$inferSelect;
export type Cart = typeof carts.$inferSelect;
export type CartLine = typeof cartLines.$inferSelect;
export type Order = typeof orders.$inferSelect;
export type NewOrder = typeof orders.$inferInsert;
export type OrderLine = typeof orderLines.$inferSelect;
export type OrderDiscount = typeof orderDiscounts.$inferSelect;
export type StorageContract = typeof storageContracts.$inferSelect;
export type Appointment = typeof appointments.$inferSelect;
export type Promotion = typeof promotions.$inferSelect;
export type PromotionRule = typeof promotionRules.$inferSelect;
export type Coupon = typeof coupons.$inferSelect;
export type PromotionRedemption = typeof promotionRedemptions.$inferSelect;
export type InventoryMovement = typeof inventoryMovements.$inferSelect;
export type PosOutboxRow = typeof posOutbox.$inferSelect;
export type PosSyncLogRow = typeof posSyncLog.$inferSelect;
export type AuditLogRow = typeof auditLog.$inferSelect;

/* ────────────────────────────────────────────────────────────────────────────
   Helpers for the TEXT-encoded JSON columns
   ──────────────────────────────────────────────────────────────────────────*/

/** Parse a TEXT column holding a JSON array. Bad data degrades to []. */
export function parseJsonArray<T = string>(value: string | null | undefined): T[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/** Encode a list for a TEXT column. Empty lists are stored as null. */
export function toJsonArray(value: readonly unknown[] | null | undefined): string | null {
  if (!value || value.length === 0) return null;
  return JSON.stringify(value);
}

/** "225/65R17" — the one place the display size is assembled. */
export function sizeCodeOf(width: number, aspect: number, rim: number): string {
  return `${width}/${aspect}R${rim}`;
}

/** "225/65R17 102H" — size plus load/speed. Always rendered in font-mono. */
export function fullSizeCode(
  width: number,
  aspect: number,
  rim: number,
  loadIndex?: string | null,
  speedRating?: string | null,
): string {
  const base = sizeCodeOf(width, aspect, rim);
  return loadIndex && speedRating ? `${base} ${loadIndex}${speedRating}` : base;
}
