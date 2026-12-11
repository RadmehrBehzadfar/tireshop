/**
 * The storefront's Postgres schema (drizzle-orm/pg-core).
 *
 * ── HOW THIS FILE REACHES A DATABASE ────────────────────────────────────────
 * This file is the single source of truth. `npm run db:generate` diffs it
 * against drizzle/ and writes a numbered SQL migration; `npm run db:migrate`
 * applies the migrations in order. There is no hand-written DDL anywhere any
 * more — the old SQLite build kept a second copy in scripts/db-reset.mjs that
 * had to be edited in lockstep, and "change both files" is a rule that fails
 * exactly once, in production.
 *
 * Production is Supabase. Local development and the test suite run the SAME
 * migrations against PGlite (Postgres compiled to WebAssembly), so a query that
 * works in a test works against Supabase — there is no second dialect.
 * ────────────────────────────────────────────────────────────────────────────
 *
 * Conventions, applied without exception:
 *   - Money is an INTEGER of cents, CAD, always named `...Cents`.
 *   - Timestamps are BIGINT unix milliseconds, read as JS numbers. Postgres
 *     `integer` is 32-bit and overflows on the first millisecond timestamp,
 *     which is why no `*_at` column is ever `integer`.
 *   - Booleans are real booleans.
 *   - JSON-ish lists are TEXT holding a JSON array, parsed in JS. Nothing
 *     queries inside them, and kaissa_orders.request_body must stay the exact
 *     bytes that went on the wire.
 *   - Enumerated text columns carry a CHECK constraint generated from the
 *     lists in ./enums.ts, so the database and TypeScript refuse the same values.
 *   - Row-level security is ENABLED on every table with NO policies. The app
 *     connects as the table owner, which RLS does not restrict; Supabase's
 *     public API roles (anon, authenticated) therefore see nothing at all, even
 *     if the Data API is left switched on by mistake.
 *   - Financial records are ON DELETE RESTRICT. A business must keep them for
 *     six years; a cascade that quietly deletes an order's lines is not an
 *     accident the database should permit.
 */

import { sql, type SQL } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  index,
  integer,
  pgSequence,
  pgTable,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import {
  ACCOUNT_TYPES,
  APPOINTMENT_STATUSES,
  APPOINTMENT_TYPES,
  AUTH_TOKEN_PURPOSES,
  CART_STATUSES,
  CONSENT_ACTIONS,
  CONSENT_KINDS,
  CONSENT_SOURCES,
  EMAIL_CATEGORIES,
  EMAIL_STATUSES,
  FULFILMENT_MODES,
  INVENTORY_REASONS,
  JOB_RUN_STATUSES,
  KAISSA_ORDER_STATES,
  KAISSA_SYNC_STATUSES,
  ORDER_STATUSES,
  PAYMENT_STATES,
  PAYMENT_STATUSES,
  PRODUCT_KINDS,
  PROMOTION_AUDIENCES,
  PROMOTION_STATUSES,
  PROMOTION_TYPES,
  REFUND_METHODS,
  STORAGE_OCCUPYING_STATUSES,
  STORAGE_STATUSES,
  USER_ROLES,
} from "./enums";

/* Every enum list and helper used to be exported from here. They now live in
   ./enums, which has no imports and is safe in a client component; re-export
   them so every existing `import { ORDER_STATUSES } from "@/db"` still works. */
export * from "./enums";

/* ────────────────────────────────────────────────────────────────────────────
   Shared column builders
   ──────────────────────────────────────────────────────────────────────────*/

/** Now, in unix milliseconds, as a bigint. The default for every `*_at` stamp. */
const now = sql`((extract(epoch from now()) * 1000)::bigint)`;

/** A millisecond timestamp column. Always bigint, always read as a JS number. */
const ms = (name: string) => bigint(name, { mode: "number" });

/** createdAt / updatedAt, unix ms. Spread into every table. */
const timestamps = {
  createdAt: ms("created_at").notNull().default(now),
  updatedAt: ms("updated_at").notNull().default(now),
};

/**
 * POS integration columns. `externalRef` is the point-of-sale system's own id
 * for this row; null means the row has never been seen by the POS.
 */
const posColumns = {
  externalRef: text("external_ref"),
  syncedAt: ms("synced_at"),
  syncState: text("sync_state").notNull().default("local"),
};

/**
 * `column IN ('a', 'b', ...)` for a CHECK constraint, from one of the enum
 * lists. The values are this file's own constants, never input, so inlining
 * them as literals is safe — and it has to be literal SQL, because a CHECK
 * constraint cannot hold a bound parameter.
 */
function oneOf(column: AnyPgColumn, values: readonly string[]): SQL {
  const list = values.map((value) => `'${value.replaceAll("'", "''")}'`).join(", ");
  return sql`${column} in (${sql.raw(list)})`;
}

/* ────────────────────────────────────────────────────────────────────────────
   Catalogue
   ──────────────────────────────────────────────────────────────────────────*/

export const brands = pgTable(
  "brands",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    /** Stable slug from brands.json ("torch"). The catalogue's natural key. */
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    /** The shop's own house brand, merchandised differently. */
    house: boolean("house").notNull().default(false),
    blurb: text("blurb"),
    sortOrder: integer("sort_order").notNull().default(0),
    ...timestamps,
  },
  (table) => [uniqueIndex("brands_slug_unique").on(table.slug)],
).enableRLS();

/**
 * Tires AND services live in one table, discriminated by `kind`, so a cart
 * line, an order line and an inventory movement all point at the same shape
 * no matter what is being sold. Tire spec columns are null for services;
 * `unit` and the service columns are null for tires.
 */
export const products = pgTable(
  "products",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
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
    severeSnow: boolean("severe_snow").notNull().default(false),
    mudSnow: boolean("mud_snow").notNull().default(false),
    runFlat: boolean("run_flat").notNull().default(false),
    warrantyKm: integer("warranty_km"),
    /** JSON array: ["passenger", "suv", "truck"]. */
    vehicleTypes: text("vehicle_types"),

    /**
     * Cached on-hand count. inventoryMovements is the ledger of record; this
     * column is the running balance so a listing page does not have to sum the
     * ledger. Rebuilt by the seed and maintained alongside every movement.
     */
    stock: integer("stock").notNull().default(0),
    active: boolean("active").notNull().default(true),
    featured: boolean("featured").notNull().default(false),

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
    check("products_kind_check", oneOf(table.kind, PRODUCT_KINDS)),
    check("products_stock_nonnegative", sql`${table.stock} >= 0`),
    check("products_price_nonnegative", sql`${table.priceCents} >= 0`),
  ],
).enableRLS();

/* ────────────────────────────────────────────────────────────────────────────
   Fitment — year/make/model/trim to tire size
   ──────────────────────────────────────────────────────────────────────────*/

export const fitmentVehicles = pgTable(
  "fitment_vehicles",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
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
).enableRLS();

export const fitmentSizes = pgTable(
  "fitment_sizes",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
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
    oem: boolean("oem").notNull().default(true),
    ...timestamps,
  },
  (table) => [
    index("fitment_sizes_vehicle_idx").on(table.vehicleId),
    index("fitment_sizes_size_code_idx").on(table.sizeCode),
  ],
).enableRLS();

/* ────────────────────────────────────────────────────────────────────────────
   Identity
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Passwords are scrypt(password, salt, 64) with a 16-byte random salt, both
 * stored hex, salt in its own column. scripts/seed.mjs and src/lib/auth must
 * agree on these parameters exactly.
 */
export const users = pgTable(
  "users",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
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
    marketingOptIn: boolean("marketing_opt_in").notNull().default(false),
    lastLoginAt: bigint("last_login_at", { mode: "number" }),
    /**
     * When the customer asked to be erased. The row survives because the
     * orders hanging off it are financial records the shop must keep, so the
     * personal fields are overwritten with tombstones instead and this marks
     * when. A row with this set can never sign in again.
     */
    deletedAt: bigint("deleted_at", { mode: "number" }),
    /** When the customer proved they read mail at `email`. Null until then. */
    emailVerifiedAt: ms("email_verified_at"),
    /**
     * TOTP second factor, required for owner and staff. The secret is stored
     * ENCRYPTED with APP_ENCRYPTION_KEY: with sessions and reset links hashed,
     * a database read would otherwise be the one thing that still defeated 2FA.
     */
    totpSecretEnc: text("totp_secret_enc"),
    totpEnabledAt: ms("totp_enabled_at"),
    /** JSON array of SHA-256 hashes of unused one-time recovery codes. */
    totpRecoveryHashes: text("totp_recovery_hashes"),
    ...posColumns,
    ...timestamps,
  },
  (table) => [
    /* On lower(email), because every lookup is on lower(email) and a unique
       index on the raw column let "A@x.ca" and "a@x.ca" become two accounts. */
    uniqueIndex("users_email_lower_unique").on(sql`lower(${table.email})`),
    index("users_role_idx").on(table.role),
    index("users_external_ref_idx").on(table.externalRef),
    check("users_role_check", oneOf(table.role, USER_ROLES)),
    check("users_account_type_check", oneOf(table.accountType, ACCOUNT_TYPES)),
  ],
).enableRLS();

export const sessions = pgTable(
  "sessions",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    /**
     * SHA-256 of the cookie value. The cookie holds the token; the database
     * never does, so read access to a backup is not a pile of live 30-day
     * logins — including the owner's.
     */
    tokenHash: text("token_hash").notNull(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
    /**
     * True between a correct password and a correct second factor. A session
     * in this state authorises exactly one thing: the verification step.
     */
    mfaPending: boolean("mfa_pending").notNull().default(false),
    userAgent: text("user_agent"),
    ip: text("ip"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("sessions_token_hash_unique").on(table.tokenHash),
    index("sessions_user_idx").on(table.userId),
    index("sessions_expires_idx").on(table.expiresAt),
  ],
).enableRLS();

export const addresses = pgTable(
  "addresses",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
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
    isDefault: boolean("is_default").notNull().default(false),
    ...timestamps,
  },
  (table) => [index("addresses_user_idx").on(table.userId)],
).enableRLS();

/** A customer's saved vehicle. Storage contracts and appointments hang off these. */
export const vehicles = pgTable(
  "vehicles",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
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
    isDefault: boolean("is_default").notNull().default(false),
    ...timestamps,
  },
  (table) => [
    index("vehicles_user_idx").on(table.userId),
    index("vehicles_plate_idx").on(table.plate),
  ],
).enableRLS();

/* ────────────────────────────────────────────────────────────────────────────
   Cart
   ──────────────────────────────────────────────────────────────────────────*/

export const carts = pgTable(
  "carts",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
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
    /**
     * When checkout took the `checking_out` lock. A lock older than the
     * checkout budget belongs to a request that died, and may be released —
     * without this, a killed checkout stranded the customer's cart forever.
     */
    checkoutClaimedAt: ms("checkout_claimed_at"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("carts_token_unique").on(table.token),
    index("carts_user_idx").on(table.userId),
    index("carts_status_idx").on(table.status),
    check("carts_status_check", oneOf(table.status, CART_STATUSES)),
    check("carts_fulfilment_check", oneOf(table.fulfilment, FULFILMENT_MODES)),
  ],
).enableRLS();

export const cartLines = pgTable(
  "cart_lines",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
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
    check("cart_lines_qty_positive", sql`${table.qty} > 0`),
  ],
).enableRLS();

/* ────────────────────────────────────────────────────────────────────────────
   Orders
   ──────────────────────────────────────────────────────────────────────────*/

export const orders = pgTable(
  "orders",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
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

    /** PaymentMethod. Card brand and last four only, never a PAN. */
    paymentMethod: text("payment_method"),
    paymentLast4: text("payment_last4"),
    /**
     * Where the money stands, separately from where the work stands. See
     * PAYMENT_STATUSES: a reservation paid at the counter is `unpaid` until
     * staff take the money, whatever `status` says about the fitting.
     */
    paymentStatus: text("payment_status").notNull().default("unpaid"),
    /** Running total of refunds recorded against this order. */
    refundedCents: integer("refunded_cents").notNull().default(0),

    /** What the CUSTOMER wrote at checkout. Staff never overwrite it. */
    notes: text("notes"),
    /** The shop's own note. Never shown to the customer. */
    staffNote: text("staff_note"),

    /** Which version of the terms of sale the customer accepted, and when. */
    termsVersion: text("terms_version"),
    termsAcceptedAt: ms("terms_accepted_at"),
    /**
     * SHA-256 of the long random token in a guest's confirmation link. The
     * reference alone (a few characters) is not a secret and must not be
     * enough to read somebody's order.
     */
    accessTokenHash: text("access_token_hash"),
    /** Set when an account closure de-identified this order's contact fields. */
    personalDataErasedAt: ms("personal_data_erased_at"),

    placedAt: bigint("placed_at", { mode: "number" }).notNull(),
    paidAt: bigint("paid_at", { mode: "number" }),
    fulfilledAt: bigint("fulfilled_at", { mode: "number" }),
    cancelledAt: bigint("cancelled_at", { mode: "number" }),

    ...posColumns,
    ...timestamps,
  },
  (table) => [
    uniqueIndex("orders_reference_unique").on(table.reference),
    index("orders_user_idx").on(table.userId),
    index("orders_status_idx").on(table.status),
    index("orders_placed_at_idx").on(table.placedAt),
    index("orders_external_ref_idx").on(table.externalRef),
    index("orders_payment_status_idx").on(table.paymentStatus),
    check("orders_status_check", oneOf(table.status, ORDER_STATUSES)),
    check("orders_payment_status_check", oneOf(table.paymentStatus, PAYMENT_STATUSES)),
    check("orders_fulfilment_check", oneOf(table.fulfilment, FULFILMENT_MODES)),
    check("orders_refund_bounds", sql`${table.refundedCents} >= 0 and ${table.refundedCents} <= ${table.totalCents}`),
  ],
).enableRLS();

export const orderLines = pgTable(
  "order_lines",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    orderId: integer("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "restrict" }),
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
).enableRLS();

/** One row per discount that actually landed on an order. Mirrors AppliedDiscount. */
export const orderDiscounts = pgTable(
  "order_discounts",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    orderId: integer("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "restrict" }),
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
).enableRLS();

/* ────────────────────────────────────────────────────────────────────────────
   Seasonal storage — the recurring-revenue product
   ──────────────────────────────────────────────────────────────────────────*/

export const storageContracts = pgTable(
  "storage_contracts",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    /** "STG-2026-0031". Printed on the bay tag. */
    reference: text("reference").notNull(),
    /* Restrict, not cascade: deleting a user must never silently delete the
       only record of whose tires are on which rack. */
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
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

    startsAt: bigint("starts_at", { mode: "number" }).notNull(),
    endsAt: bigint("ends_at", { mode: "number" }).notNull(),
    status: text("status").notNull().default("active"), // StorageStatus
    priceCents: integer("price_cents").notNull(),
    autoRenew: boolean("auto_renew").notNull().default(false),
    /** Set once the customer has been told their swap window is open. */
    reminderSentAt: bigint("reminder_sent_at", { mode: "number" }),
    notes: text("notes"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("storage_contracts_reference_unique").on(table.reference),
    index("storage_contracts_user_idx").on(table.userId),
    index("storage_contracts_status_idx").on(table.status),
    index("storage_contracts_bay_idx").on(table.bay),
    index("storage_contracts_ends_at_idx").on(table.endsAt),
    /* One live contract per physical bay. Nothing stopped two sets being
       assigned the same rack location before; now the database refuses it. */
    uniqueIndex("storage_contracts_bay_live_unique")
      .on(table.bay)
      .where(oneOf(table.status, STORAGE_OCCUPYING_STATUSES)),
    check("storage_contracts_status_check", oneOf(table.status, STORAGE_STATUSES)),
  ],
).enableRLS();

/* ────────────────────────────────────────────────────────────────────────────
   Shop floor
   ──────────────────────────────────────────────────────────────────────────*/

export const appointments = pgTable(
  "appointments",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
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
    startsAt: bigint("starts_at", { mode: "number" }).notNull(),
    endsAt: bigint("ends_at", { mode: "number" }).notNull(),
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
    /* Cancelled appointments no longer hold their slot. The old index counted
       them, so a cancellation made its slot unbookable forever. */
    uniqueIndex("appointments_bay_slot_live_unique")
      .on(table.bay, table.startsAt)
      .where(sql`${table.status} <> 'cancelled'`),
    check("appointments_status_check", oneOf(table.status, APPOINTMENT_STATUSES)),
    check("appointments_type_check", oneOf(table.type, APPOINTMENT_TYPES)),
    check("appointments_window_check", sql`${table.endsAt} > ${table.startsAt}`),
  ],
).enableRLS();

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
export const promotions = pgTable(
  "promotions",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    type: text("type").notNull(), // PromotionType

    /** 1 = the shopper must enter a coupon code; 0 = applies automatically. */
    requiresCode: boolean("requires_code").notNull().default(false),
    stackable: boolean("stackable").notNull().default(true),
    exclusive: boolean("exclusive").notNull().default(false),
    /** Lower runs first and wins ties. */
    priority: integer("priority").notNull().default(100),

    /** Null start = always started. Null end = no expiry. */
    startsAt: bigint("starts_at", { mode: "number" }),
    endsAt: bigint("ends_at", { mode: "number" }),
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
    check("promotions_type_check", oneOf(table.type, PROMOTION_TYPES)),
    check("promotions_status_check", oneOf(table.status, PROMOTION_STATUSES)),
    check("promotions_audience_check", oneOf(table.audience, PROMOTION_AUDIENCES)),
    check(
      "promotions_usage_within_limit",
      sql`${table.usageLimit} is null or ${table.usageCount} <= ${table.usageLimit}`,
    ),
  ],
).enableRLS();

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
export const promotionRules = pgTable(
  "promotion_rules",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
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
).enableRLS();

/**
 * Codes are separate from promotions so one promotion can run several codes
 * (a public code and a per-influencer code) each with their own caps.
 */
export const coupons = pgTable(
  "coupons",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    /** Always stored uppercase; look up with the input uppercased. */
    code: text("code").notNull(),
    promotionId: integer("promotion_id")
      .notNull()
      .references(() => promotions.id, { onDelete: "cascade" }),
    /** Null falls back to the promotion's cap. */
    usageLimit: integer("usage_limit"),
    perCustomerLimit: integer("per_customer_limit"),
    usageCount: integer("usage_count").notNull().default(0),
    active: boolean("active").notNull().default(true),
    /** Narrower window than the promotion's, when set. */
    startsAt: bigint("starts_at", { mode: "number" }),
    endsAt: bigint("ends_at", { mode: "number" }),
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
    check(
      "coupons_usage_within_limit",
      sql`${table.usageLimit} is null or ${table.usageCount} <= ${table.usageLimit}`,
    ),
  ],
).enableRLS();

/** One row per discount actually consumed, so usage caps are enforceable. */
export const promotionRedemptions = pgTable(
  "promotion_redemptions",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    promotionId: integer("promotion_id")
      .notNull()
      .references(() => promotions.id, { onDelete: "cascade" }),
    couponId: integer("coupon_id").references(() => coupons.id, { onDelete: "set null" }),
    orderId: integer("order_id").references(() => orders.id, { onDelete: "restrict" }),
    userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
    code: text("code"),
    amountCents: integer("amount_cents").notNull(),
    redeemedAt: bigint("redeemed_at", { mode: "number" }).notNull(),
    ...timestamps,
  },
  (table) => [
    index("promotion_redemptions_promotion_idx").on(table.promotionId),
    index("promotion_redemptions_user_idx").on(table.userId),
    index("promotion_redemptions_order_idx").on(table.orderId),
  ],
).enableRLS();

/* ────────────────────────────────────────────────────────────────────────────
   Inventory — an audit trail, not a mutable number
   ──────────────────────────────────────────────────────────────────────────*/

export const inventoryMovements = pgTable(
  "inventory_movements",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "restrict" }),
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
    occurredAt: bigint("occurred_at", { mode: "number" }).notNull(),
    ...posColumns,
    ...timestamps,
  },
  (table) => [
    index("inventory_movements_product_idx").on(table.productId),
    index("inventory_movements_occurred_at_idx").on(table.occurredAt),
    index("inventory_movements_order_idx").on(table.orderId),
    index("inventory_movements_external_ref_idx").on(table.externalRef),
    check("inventory_movements_reason_check", oneOf(table.reason, INVENTORY_REASONS)),
  ],
).enableRLS();

/* ────────────────────────────────────────────────────────────────────────────
   Audit
   ──────────────────────────────────────────────────────────────────────────*/

export const auditLog = pgTable(
  "audit_log",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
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
    occurredAt: bigint("occurred_at", { mode: "number" }).notNull(),
    ...timestamps,
  },
  (table) => [
    index("audit_log_entity_idx").on(table.entity, table.entityId),
    index("audit_log_occurred_at_idx").on(table.occurredAt),
    index("audit_log_user_idx").on(table.userId),
  ],
).enableRLS();

/* ────────────────────────────────────────────────────────────────────────────
   The storefront assistant

   Conversations are kept for two reasons: so the shop can read what customers
   actually ask, which is the most honest product research available; and so a
   complaint about a wrong answer can be traced to the turn that gave it.

   ── PERSONAL DATA ──────────────────────────────────────────────────────────
   Visitors type names, plates and phone numbers into chat windows. This table
   therefore holds personal information and needs to be named in the shop's
   privacy notice, with a retention period the shop is willing to honour.
   Card-shaped digit runs are replaced before a row is written (see
   src/lib/chat/guardrails.ts) because a card number in here would be in every
   backup from that moment on.
   ──────────────────────────────────────────────────────────────────────────*/

/* ────────────────────────────────────────────────────────────────────────────
   One-time emailed tokens: password reset, email verification, staff invite,
   email change.

   Each is a bearer credential, so each is stored HASHED like a password — a
   leaked backup yields no usable links. Single use, short lived, and one table
   so the rules cannot drift between four near-copies.
   ──────────────────────────────────────────────────────────────────────────*/

export const authTokens = pgTable(
  "auth_tokens",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** AuthTokenPurpose. */
    purpose: text("purpose").notNull(),
    /** SHA-256 of the token. The plaintext exists only in the email. */
    tokenHash: text("token_hash").notNull(),
    /** For email_change: the address being proved. For staff_invite: who it went to. */
    targetEmail: text("target_email"),
    expiresAt: ms("expires_at").notNull(),
    /** Set the moment it is spent, so a second use is refused. */
    usedAt: ms("used_at"),
    /** Who asked. Kept for abuse investigation, not for authorisation. */
    requestedIp: text("requested_ip"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("auth_tokens_hash_unique").on(table.tokenHash),
    index("auth_tokens_user_purpose_idx").on(table.userId, table.purpose),
    index("auth_tokens_expires_idx").on(table.expiresAt),
    check("auth_tokens_purpose_check", oneOf(table.purpose, AUTH_TOKEN_PURPOSES)),
  ],
).enableRLS();

export const chatConversations = pgTable(
  "chat_conversations",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    /**
     * Opaque id held by the browser. NOT a credential: it grants nothing, and
     * identity always comes from the session cookie. Its only job is to join a
     * visitor's turns together across a page navigation.
     */
    token: text("token").notNull(),
    /** Set if they were signed in. Survives as null if the account is deleted. */
    userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
    /** Which backend answered: "gemini" or "scripted". */
    provider: text("provider").notNull(),
    startedAt: bigint("started_at", { mode: "number" }).notNull(),
    lastMessageAt: bigint("last_message_at", { mode: "number" }).notNull(),
    messageCount: integer("message_count").notNull().default(0),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("chat_conversations_token_unique").on(table.token),
    index("chat_conversations_user_idx").on(table.userId),
    index("chat_conversations_last_idx").on(table.lastMessageAt),
  ],
).enableRLS();

export const chatMessages = pgTable(
  "chat_messages",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    conversationId: integer("conversation_id")
      .notNull()
      .references(() => chatConversations.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    content: text("content").notNull(),
    /** JSON array of the tool names this turn used. Empty for a user turn. */
    toolsUsed: text("tools_used"),
    /** End to end, including tool round-trips. Null on a user turn. */
    latencyMs: integer("latency_ms"),
    ...timestamps,
  },
  (table) => [index("chat_messages_conversation_idx").on(table.conversationId, table.id)],
).enableRLS();

/* ────────────────────────────────────────────────────────────────────────────
   Kaissa, the shop's POS. Spec: docs/KAISSA_STOREFRONT_INTEGRATION.md
   Kaissa never calls the website; the website pulls. These tables hold the
   catalogue copy it browses, the orders it hands over, the payment each order
   rides on, and the shop's email outbox. scripts/db-migrate.mjs adds them to a
   database built before they existed.
   ──────────────────────────────────────────────────────────────────────────*/

/** One row per catalogue sync, so admin can see when Kaissa was last read and what it said. */
export const kaissaSyncRuns = pgTable(
  "kaissa_sync_runs",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    kind: text("kind").notNull(), // KaissaSyncKind
    startedAt: bigint("started_at", { mode: "number" }).notNull().default(now),
    finishedAt: bigint("finished_at", { mode: "number" }),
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
    check("kaissa_sync_runs_status_check", oneOf(table.status, KAISSA_SYNC_STATUSES)),
  ],
).enableRLS();

/**
 * The website's copy of Kaissa's catalogue, for browsing and search only.
 * Nothing is sold from it: add to cart and checkout re-read availability live
 * (hard rule 3, spec section 8). `updated_since` misses price, stock and
 * listing changes, so a full resync runs at least nightly.
 */
export const kaissaListings = pgTable(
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
    stocked: boolean("stocked").notNull().default(true),
    imageUrl: text("image_url"),
    /** Units Kaissa may promise. Null when not stocked. */
    available: integer("available"),
    inStock: boolean("in_stock").notNull().default(false),
    backorderable: boolean("backorderable").notNull().default(false),
    orderable: boolean("orderable").notNull().default(false),
    /** Kaissa's updated_at, verbatim ISO 8601. */
    kaissaUpdatedAt: text("kaissa_updated_at"),
    /** A local products row this listing was matched to, if any. */
    productId: integer("product_id").references(() => products.id, { onDelete: "set null" }),
    syncedAt: bigint("synced_at", { mode: "number" }),
    /** Not a foreign key: sync runs are a log and can be pruned without touching listings. */
    syncRunId: integer("sync_run_id"),
    ...timestamps,
  },
  (table) => [
    index("kaissa_listings_product_idx").on(table.productId),
    index("kaissa_listings_kaissa_product_idx").on(table.kaissaProductId),
    index("kaissa_listings_tire_size_idx").on(table.tireSize),
  ],
).enableRLS();

/**
 * One row per payment authorisation. No card data, ever: the provider's opaque
 * reference, the amount, the state and when it changed. `amountCents` is the
 * order's channel_total. Written only through src/lib/payments.
 */
export const payments = pgTable(
  "payments",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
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
    authorisedAt: bigint("authorised_at", { mode: "number" }),
    capturedAt: bigint("captured_at", { mode: "number" }),
    voidedAt: bigint("voided_at", { mode: "number" }),
    voidReason: text("void_reason"),
    /** The hold lapses here. Capture refuses after it; void still works. */
    expiresAt: bigint("expires_at", { mode: "number" }),
    lastError: text("last_error"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("payments_reference_unique").on(table.reference),
    index("payments_order_idx").on(table.orderId),
    index("payments_state_expires_idx").on(table.state, table.expiresAt),
    check("payments_state_check", oneOf(table.state, PAYMENT_STATES)),
  ],
).enableRLS();

/**
 * The pending record of spec section 6.4: one row per web order handed to
 * Kaissa, written before the payment is authorised. `requestBody` is the exact
 * JSON sent on the first attempt and on every retry, and `externalOrderId` is
 * created once and never regenerated (hard rule 6). Kaissa owns the order's
 * status; the website only reads it back.
 */
export const kaissaOrders = pgTable(
  "kaissa_orders",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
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
    nextAttemptAt: bigint("next_attempt_at", { mode: "number" }),
    firstAttemptAt: bigint("first_attempt_at", { mode: "number" }),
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
    idempotentReplay: boolean("idempotent_replay").notNull().default(false),
    statusCheckedAt: bigint("status_checked_at", { mode: "number" }),
    /** Set once the shop and the customer have been told the order is delayed. */
    delayNotifiedAt: bigint("delay_notified_at", { mode: "number" }),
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
    check("kaissa_orders_state_check", oneOf(table.state, KAISSA_ORDER_STATES)),
  ],
).enableRLS();

/**
 * Every email the system sends, as a delivery queue with a record of what
 * happened. See src/lib/email for the rules; the two that shape this table:
 *
 *   - An `auth` email's body is NEVER stored. A password-reset link in this
 *     table was readable by any staff member through /admin/emails, which let
 *     staff take over the owner's account. Auth mail is sent at once and the
 *     row keeps a placeholder as the record that it went.
 *   - Delivery is claimed (`sending`) before it is attempted, so two senders
 *     cannot deliver one row twice, and retried with backoff up to a limit.
 *
 * A non-null `dedupeKey` makes a notification once-only however often the code
 * path runs; NULL keys never collide.
 */
export const emailOutbox = pgTable(
  "email_outbox",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    kind: text("kind").notNull(), // EmailKind
    /** EmailCategory: decides consent rules, retention and whether the body is kept. */
    category: text("category").notNull().default("transactional"),
    toAddress: text("to_address").notNull(),
    subject: text("subject").notNull(),
    /** Plain text. For `auth` mail, a placeholder — the real body is never persisted. */
    bodyText: text("body_text").notNull(),
    orderId: integer("order_id").references(() => orders.id, { onDelete: "set null" }),
    /** Order number, external order id or appointment reference: whatever staff search by. */
    relatedRef: text("related_ref"),
    status: text("status").notNull().default("queued"), // EmailStatus
    dedupeKey: text("dedupe_key"),
    attempts: integer("attempts").notNull().default(0),
    /** Backoff gate: a sender only claims rows whose nextAttemptAt has passed. */
    nextAttemptAt: ms("next_attempt_at"),
    /** When a sender took the `sending` claim. A stale claim is released and retried. */
    claimedAt: ms("claimed_at"),
    /** Which transport sent it, and that transport's id for the message. */
    provider: text("provider"),
    providerMessageId: text("provider_message_id"),
    sentAt: ms("sent_at"),
    lastError: text("last_error"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("email_outbox_dedupe_key_unique").on(table.dedupeKey),
    index("email_outbox_status_created_idx").on(table.status, table.createdAt),
    index("email_outbox_status_next_attempt_idx").on(table.status, table.nextAttemptAt),
    index("email_outbox_order_idx").on(table.orderId),
    check("email_outbox_status_check", oneOf(table.status, EMAIL_STATUSES)),
    check("email_outbox_category_check", oneOf(table.category, EMAIL_CATEGORIES)),
  ],
).enableRLS();

/* ────────────────────────────────────────────────────────────────────────────
   Money that went back
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * One row per refund, full or partial. `orders.refundedCents` is the running
 * total and must equal the sum of these; a status label alone ("refunded") was
 * all the old flow recorded, which told the accountant nothing about how much,
 * when, how, or on whose authority.
 */
export const refunds = pgTable(
  "refunds",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    orderId: integer("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "restrict" }),
    amountCents: integer("amount_cents").notNull(),
    /** RefundMethod: at the counter, back to a card, or recorded in Kaissa. */
    method: text("method").notNull(),
    reason: text("reason").notNull(),
    /** The provider's reference for a card refund. */
    providerRef: text("provider_ref"),
    /** Who authorised it. Always the owner (see the refund authority rule). */
    recordedBy: integer("recorded_by").references(() => users.id, { onDelete: "set null" }),
    /** Whether the tires went back on the shelf. Fitted tires do not. */
    restocked: boolean("restocked").notNull().default(false),
    ...timestamps,
  },
  (table) => [
    index("refunds_order_idx").on(table.orderId),
    check("refunds_amount_positive", sql`${table.amountCents} > 0`),
    check("refunds_method_check", oneOf(table.method, REFUND_METHODS)),
  ],
).enableRLS();

/* ────────────────────────────────────────────────────────────────────────────
   Consent — CASL and PIPEDA
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Append-only. CASL puts the burden of proving express consent on the sender:
 * when it was given, how, and under what wording. A boolean on the user row
 * proves none of that. `users.marketingOptIn` remains as the CURRENT state for
 * fast reads; this table is the evidence behind it and must agree with it.
 */
export const consentEvents = pgTable(
  "consent_events",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    /** Null for someone with no account, e.g. an unsubscribe by address. */
    userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
    /** The address the consent was about, frozen at the time. */
    email: text("email").notNull(),
    kind: text("kind").notNull(), // ConsentKind
    action: text("action").notNull(), // ConsentAction
    source: text("source").notNull(), // ConsentSource
    /** The exact wording or document version the person was shown. */
    wording: text("wording").notNull(),
    ip: text("ip"),
    userAgent: text("user_agent"),
    /** Staff member who recorded a verbal or phone consent. */
    recordedBy: integer("recorded_by").references(() => users.id, { onDelete: "set null" }),
    occurredAt: ms("occurred_at").notNull(),
    ...timestamps,
  },
  (table) => [
    index("consent_events_user_idx").on(table.userId),
    index("consent_events_email_idx").on(sql`lower(${table.email})`),
    check("consent_events_kind_check", oneOf(table.kind, CONSENT_KINDS)),
    check("consent_events_action_check", oneOf(table.action, CONSENT_ACTIONS)),
    check("consent_events_source_check", oneOf(table.source, CONSENT_SOURCES)),
  ],
).enableRLS();

/* ────────────────────────────────────────────────────────────────────────────
   Shared counters and scheduled work
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Attempt counters for sign-in, registration, resets and the rest.
 *
 * In the database rather than in memory because a serverless deployment runs
 * many copies of the app at once: an in-memory limit of ten attempts was ten
 * per copy, which is no limit at all. One upsert per attempt is the whole cost.
 */
export const rateLimits = pgTable(
  "rate_limits",
  {
    /** "login:account:42", "register:ip:1.2.3.4" — bucket and caller together. */
    key: text("key").primaryKey(),
    count: integer("count").notNull().default(0),
    resetAt: ms("reset_at").notNull(),
    updatedAt: ms("updated_at").notNull().default(now),
  },
  (table) => [index("rate_limits_reset_idx").on(table.resetAt)],
).enableRLS();

/**
 * One row per scheduled-job run. Two jobs: the health check reads the most
 * recent run of each to say "email last drained 40 seconds ago" (or "3 days
 * ago", which is the point), and a stuck `running` row is how an operator sees
 * a job that died mid-flight.
 */
export const jobRuns = pgTable(
  "job_runs",
  {
    id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
    name: text("name").notNull(),
    status: text("status").notNull().default("running"), // JobRunStatus
    startedAt: ms("started_at").notNull(),
    finishedAt: ms("finished_at"),
    durationMs: integer("duration_ms"),
    /** A short summary: "sent 4, failed 0". Never personal data. */
    detail: text("detail"),
    ...timestamps,
  },
  (table) => [
    index("job_runs_name_started_idx").on(table.name, table.startedAt),
    /* The overlap lease. At most one `running` row per job, so two cron
       invocations of the same job cannot both start — the second insert fails
       and that run records itself as skipped. This is a table constraint
       rather than pg_advisory_lock because Supabase's transaction pooler hands
       each statement to whichever backend is free, and a session-level lock
       taken on one backend is not held on the next. A run that dies without
       finishing is expired by the job runner before it tries to start. */
    uniqueIndex("job_runs_one_running_unique")
      .on(table.name)
      .where(sql`${table.status} = 'running'`),
    check("job_runs_status_check", oneOf(table.status, JOB_RUN_STATUSES)),
  ],
).enableRLS();

/**
 * Counters for the human references on appointments and storage contracts.
 * These were `max(reference) + 1`, which two simultaneous checkouts both read
 * and both used — the unique index then failed one of them at the last step.
 */
export const appointmentReferenceSeq = pgSequence("appointment_reference_seq", { startWith: 1 });
export const storageReferenceSeq = pgSequence("storage_reference_seq", { startWith: 1 });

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
export type AuditLogRow = typeof auditLog.$inferSelect;
export type AuthTokenRow = typeof authTokens.$inferSelect;
export type RefundRow = typeof refunds.$inferSelect;
export type ConsentEventRow = typeof consentEvents.$inferSelect;
export type RateLimitRow = typeof rateLimits.$inferSelect;
export type JobRunRow = typeof jobRuns.$inferSelect;
export type ChatConversationRow = typeof chatConversations.$inferSelect;
export type NewChatConversation = typeof chatConversations.$inferInsert;
export type ChatMessageRow = typeof chatMessages.$inferSelect;
export type NewChatMessage = typeof chatMessages.$inferInsert;
