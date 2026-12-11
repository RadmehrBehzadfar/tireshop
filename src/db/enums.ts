/**
 * The allowed values of every text-enumerated column, and a few pure helpers.
 *
 * ── WHY THIS FILE HAS NO IMPORTS ────────────────────────────────────────────
 * These lists used to live in schema.ts and were reached through "@/db", which
 * also initialises the database client. So any page or client component that
 * only wanted ORDER_STATUSES dragged a database connection in behind it. This
 * module imports nothing, is safe in a client component, and is the single
 * source the schema's CHECK constraints are generated from — a value the
 * database refuses and a value TypeScript refuses are the same list.
 *
 * Changing a list here changes a CHECK constraint, which means a migration:
 * run `npm run db:generate` and commit what it writes.
 * ────────────────────────────────────────────────────────────────────────────
 */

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

/**
 * `checking_out` is the lock checkout takes on a cart so two tabs cannot place
 * it twice. It was written by the code for months without being in this list,
 * which a CHECK constraint now makes impossible to repeat.
 */
export const CART_STATUSES = ["active", "checking_out", "converted", "abandoned"] as const;
export type CartStatus = (typeof CART_STATUSES)[number];

/**
 * Where the WORK stands. Whether it has been paid for is a separate question
 * with its own column (`PAYMENT_STATUSES`) — a fitted set can be unpaid and a
 * paid set can be waiting for its slot, and folding both into one status is
 * how a shop ends up fitting tires nobody paid for.
 */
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

/** Where the MONEY stands, independently of the work. */
export const PAYMENT_STATUSES = [
  /** Reserved online, paid at the counter. Nothing has been taken. */
  "unpaid",
  /** A card hold exists and has not been captured. */
  "authorised",
  "paid",
  "partially_refunded",
  "refunded",
  /** A hold was released without being captured. */
  "voided",
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

/**
 * How the customer is paying. `pay_in_store` is a real mode, not a demo: the
 * order is a reservation and money changes hands at the counter.
 */
export const PAYMENT_METHODS = ["pay_in_store", "card", "demo"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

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

/** The storage statuses that mean a physical bay is spoken for. */
export const STORAGE_OCCUPYING_STATUSES = ["awaiting_dropoff", "active", "ready_for_swap"] as const;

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

export const BENEFIT_KINDS = ["percent", "amount", "fixed_price", "free", "free_service"] as const;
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
  /** Kaissa's catalogue sync set the on-hand number from the shop's system. */
  "sync",
] as const;
export type InventoryReason = (typeof INVENTORY_REASONS)[number];

/* ───────────────────────────────────────────────────────────────── identity ── */

/**
 * What a one-time emailed token is for. All four are bearer credentials of
 * some strength, so they share one table, one hashing rule and one expiry
 * discipline instead of four slightly different ones.
 */
export const AUTH_TOKEN_PURPOSES = [
  "password_reset",
  "verify_email",
  /** Owner invites a staff member; the link sets their first password. */
  "staff_invite",
  /** Proves control of a NEW address before an account's email changes to it. */
  "email_change",
] as const;
export type AuthTokenPurpose = (typeof AUTH_TOKEN_PURPOSES)[number];

/* ─────────────────────────────────────────────────────────────── consent ── */

/**
 * CASL wants proof of express consent: when, how, and what the person was
 * shown. PIPEDA wants a record of what was agreed to. Each change is an
 * append-only event rather than an overwritten boolean.
 */
export const CONSENT_KINDS = [
  "marketing_email",
  /** Swap-season reminders for a live storage contract. */
  "service_reminders",
  "terms_of_sale",
  "privacy_policy",
] as const;
export type ConsentKind = (typeof CONSENT_KINDS)[number];

export const CONSENT_ACTIONS = ["granted", "withdrawn"] as const;
export type ConsentAction = (typeof CONSENT_ACTIONS)[number];

export const CONSENT_SOURCES = [
  "register",
  "account",
  "checkout",
  "unsubscribe_link",
  /** Recorded by staff for a customer who asked in person or on the phone. */
  "staff",
  "import",
] as const;
export type ConsentSource = (typeof CONSENT_SOURCES)[number];

/* ────────────────────────────────────────────────────────────────── email ── */

export const EMAIL_KINDS = [
  // ── to the shop ──
  "order_exception",
  "order_delayed",
  "order_refused",
  "order_cancelled",
  "order_returned",
  "appointment_request",
  "customer_cancel_request",
  "integration_alert",
  // ── to the customer ──
  "order_confirmation",
  "customer_order_delayed",
  /** Was sharing kind `order_refused` with the shop's alert, which is a different letter to a different person. */
  "customer_order_not_placed",
  "storage_reminder",
  // ── identity (bodies are never persisted: see email/outbox.ts) ──
  "password_reset",
  "password_changed",
  "verify_email",
  "staff_invite",
  "email_change",
  "email_changed_notice",
  "account_closed",
] as const;
export type EmailKind = (typeof EMAIL_KINDS)[number];

/**
 * Why the email exists, which decides the rules it follows.
 *   auth           carries a credential; the body is never stored
 *   transactional  about something the customer did; no consent needed
 *   operational    to the shop's own staff
 *   marketing      needs CASL consent and an unsubscribe link, always
 */
export const EMAIL_CATEGORIES = ["auth", "transactional", "operational", "marketing"] as const;
export type EmailCategory = (typeof EMAIL_CATEGORIES)[number];

/**
 * queued -> sending -> sent | failed (retried with backoff) -> dead
 * `sending` is the claim a sender takes so two workers never send one row twice.
 */
export const EMAIL_STATUSES = ["queued", "sending", "sent", "failed", "dead"] as const;
export type EmailStatus = (typeof EMAIL_STATUSES)[number];

/* ──────────────────────────────────────────────────────────────── money ── */

/** `in_store` covers money that moved at the counter; `simulated` is tests only. */
export const PAYMENT_PROVIDER_IDS = ["simulated", "in_store", "stripe"] as const;
export type PaymentProviderId = (typeof PAYMENT_PROVIDER_IDS)[number];

/** authorised -> captured | voided. `refunded` and `failed` are for a real provider to record. */
export const PAYMENT_STATES = ["authorised", "captured", "voided", "refunded", "failed"] as const;
export type PaymentState = (typeof PAYMENT_STATES)[number];

export const REFUND_METHODS = ["in_store", "card", "kaissa"] as const;
export type RefundMethod = (typeof REFUND_METHODS)[number];

/* ─────────────────────────────────────────────────────────────── kaissa ── */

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

/* ──────────────────────────────────────────────────────────── scheduled jobs ── */

export const JOB_RUN_STATUSES = ["running", "ok", "failed", "skipped"] as const;
export type JobRunStatus = (typeof JOB_RUN_STATUSES)[number];

/* ──────────────────────────────────────────────────────────────── assistant ── */

export const CHAT_ROLES = ["user", "assistant"] as const;
export type ChatRoleValue = (typeof CHAT_ROLES)[number];

/* ────────────────────────────────────────────────────────── pure helpers ── */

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
