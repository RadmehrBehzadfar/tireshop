#!/usr/bin/env node
/**
 * Fahrenheit Tire — database reset.
 *
 *   node scripts/db-reset.mjs            drop everything, recreate, seed
 *   node scripts/db-reset.mjs --no-seed  schema only
 *
 * ┌──────────────────────────────────────────────────────────────────────────┐
 * │ MIRROR WARNING                                                           │
 * │ The DDL below mirrors src/db/schema.ts column for column, in the same    │
 * │ order. This script has to run on plain Node with no TypeScript build     │
 * │ step, which is why the DDL is hand-written rather than generated. If you │
 * │ change one file, change the other in the same commit.                    │
 * │ src/db/README.md holds the table-by-table contract.                      │
 * └──────────────────────────────────────────────────────────────────────────┘
 *
 * Idempotent: every object is dropped and recreated, so running it twice
 * leaves the same database. It drops objects rather than deleting the file so
 * a running dev server holding an open handle does not block the reset on
 * Windows.
 */

import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, "..");

// DATABASE_PATH may be relative (.env.example ships it as data/fahrenheit.db).
// Resolve it against the repo root, not the shell's cwd, so the reset writes
// the same file whichever directory it is invoked from.
export const DB_PATH = path.resolve(ROOT, process.env.DATABASE_PATH ?? "data/fahrenheit.db");

/** Bump when the DDL changes shape, so a stale file is obvious via PRAGMA user_version. */
export const SCHEMA_VERSION = 2;

/* ────────────────────────────────────────────────────────────────────────────
   DDL — mirrors src/db/schema.ts
   ──────────────────────────────────────────────────────────────────────────*/

/** Reverse dependency order, so dropping never trips a foreign key. */
const TABLES_IN_DROP_ORDER = [
  "email_outbox",
  "kaissa_orders",
  "payments",
  "kaissa_listings",
  "kaissa_sync_runs",
  "audit_log",
  "pos_sync_log",
  "pos_outbox",
  "inventory_movements",
  "promotion_redemptions",
  "coupons",
  "promotion_rules",
  "promotions",
  "appointments",
  "storage_contracts",
  "order_discounts",
  "order_lines",
  "orders",
  "cart_lines",
  "carts",
  "vehicles",
  "addresses",
  "sessions",
  "users",
  "fitment_sizes",
  "fitment_vehicles",
  "products",
  "brands",
];

export const DDL = /* sql */ `
-- ── catalogue ──────────────────────────────────────────────────────────────

CREATE TABLE brands (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  slug        TEXT    NOT NULL,
  name        TEXT    NOT NULL,
  house       INTEGER NOT NULL DEFAULT 0,
  blurb       TEXT,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at  INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE UNIQUE INDEX brands_slug_unique ON brands (slug);

-- Tires AND services in one table, discriminated by kind. Tire spec columns
-- are NULL for services.
CREATE TABLE products (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  sku               TEXT    NOT NULL,
  slug              TEXT    NOT NULL,
  kind              TEXT    NOT NULL,           -- 'tire' | 'service'
  name              TEXT    NOT NULL,
  line              TEXT,
  brand_id          INTEGER REFERENCES brands (id),
  category          TEXT    NOT NULL,           -- tire category | service kind
  blurb             TEXT,
  features          TEXT,                       -- JSON array
  price_cents       INTEGER NOT NULL,
  compare_at_cents  INTEGER,
  cost_cents        INTEGER,
  unit              TEXT    NOT NULL DEFAULT 'per tire',
  tread_pattern     TEXT,                       -- 'winter' | 'touring' | 'allterrain'
  width             INTEGER,
  aspect            INTEGER,
  rim               INTEGER,
  size_code         TEXT,                       -- '225/65R17'
  load_index        TEXT,
  speed_rating      TEXT,
  utqg_treadwear    INTEGER,
  utqg_traction     TEXT,
  utqg_temperature  TEXT,
  severe_snow       INTEGER NOT NULL DEFAULT 0,
  mud_snow          INTEGER NOT NULL DEFAULT 0,
  run_flat          INTEGER NOT NULL DEFAULT 0,
  warranty_km       INTEGER,
  vehicle_types     TEXT,                       -- JSON array
  stock             INTEGER NOT NULL DEFAULT 0, -- cached balance of inventory_movements
  active            INTEGER NOT NULL DEFAULT 1,
  featured          INTEGER NOT NULL DEFAULT 0,
  external_ref      TEXT,
  synced_at         INTEGER,
  sync_state        TEXT    NOT NULL DEFAULT 'local',
  created_at        INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at        INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE UNIQUE INDEX products_sku_unique       ON products (sku);
CREATE UNIQUE INDEX products_slug_unique      ON products (slug);
CREATE INDEX        products_kind_idx         ON products (kind);
CREATE INDEX        products_category_idx     ON products (category);
CREATE INDEX        products_brand_idx        ON products (brand_id);
CREATE INDEX        products_size_idx         ON products (width, aspect, rim);
CREATE INDEX        products_size_code_idx    ON products (size_code);
CREATE INDEX        products_external_ref_idx ON products (external_ref);

-- ── fitment ────────────────────────────────────────────────────────────────

CREATE TABLE fitment_vehicles (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  year        INTEGER NOT NULL,
  make        TEXT    NOT NULL,
  model       TEXT    NOT NULL,
  trim        TEXT,
  created_at  INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at  INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE UNIQUE INDEX fitment_vehicles_unique   ON fitment_vehicles (year, make, model, trim);
CREATE INDEX        fitment_vehicles_make_idx ON fitment_vehicles (make);
CREATE INDEX        fitment_vehicles_year_idx ON fitment_vehicles (year);

CREATE TABLE fitment_sizes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  vehicle_id  INTEGER NOT NULL REFERENCES fitment_vehicles (id) ON DELETE CASCADE,
  width       INTEGER NOT NULL,
  aspect      INTEGER NOT NULL,
  rim         INTEGER NOT NULL,
  position    TEXT    NOT NULL DEFAULT 'all',   -- 'all' | 'front' | 'rear'
  size_code   TEXT    NOT NULL,
  oem         INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at  INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE INDEX fitment_sizes_vehicle_idx   ON fitment_sizes (vehicle_id);
CREATE INDEX fitment_sizes_size_code_idx ON fitment_sizes (size_code);

-- ── identity ───────────────────────────────────────────────────────────────

-- Passwords: scrypt(password, salt, 64), 16-byte random salt, both stored hex.
CREATE TABLE users (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  email             TEXT    NOT NULL,
  name              TEXT    NOT NULL,
  password_hash     TEXT    NOT NULL,
  password_salt     TEXT    NOT NULL,
  role              TEXT    NOT NULL DEFAULT 'customer',  -- customer | staff | owner
  account_type      TEXT    NOT NULL DEFAULT 'retail',    -- retail | trade
  phone             TEXT,
  city              TEXT,
  notes             TEXT,
  marketing_opt_in  INTEGER NOT NULL DEFAULT 0,
  last_login_at     INTEGER,
  external_ref      TEXT,
  synced_at         INTEGER,
  sync_state        TEXT    NOT NULL DEFAULT 'local',
  created_at        INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at        INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE UNIQUE INDEX users_email_unique     ON users (email);
CREATE INDEX        users_role_idx         ON users (role);
CREATE INDEX        users_external_ref_idx ON users (external_ref);

CREATE TABLE sessions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  token       TEXT    NOT NULL,
  user_id     INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  expires_at  INTEGER NOT NULL,
  user_agent  TEXT,
  ip          TEXT,
  created_at  INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at  INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE UNIQUE INDEX sessions_token_unique ON sessions (token);
CREATE INDEX        sessions_user_idx     ON sessions (user_id);
CREATE INDEX        sessions_expires_idx  ON sessions (expires_at);

CREATE TABLE addresses (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  label        TEXT,
  line1        TEXT    NOT NULL,
  line2        TEXT,
  city         TEXT    NOT NULL,
  province     TEXT    NOT NULL DEFAULT 'ON',
  postal_code  TEXT    NOT NULL,
  country      TEXT    NOT NULL DEFAULT 'CA',
  phone        TEXT,
  is_default   INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at   INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE INDEX addresses_user_idx ON addresses (user_id);

CREATE TABLE vehicles (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  year        INTEGER NOT NULL,
  make        TEXT    NOT NULL,
  model       TEXT    NOT NULL,
  trim        TEXT,
  plate       TEXT,
  nickname    TEXT,
  size_code   TEXT,
  is_default  INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at  INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE INDEX vehicles_user_idx  ON vehicles (user_id);
CREATE INDEX vehicles_plate_idx ON vehicles (plate);

-- ── cart ───────────────────────────────────────────────────────────────────

CREATE TABLE carts (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  token               TEXT    NOT NULL,
  user_id             INTEGER REFERENCES users (id) ON DELETE SET NULL,
  status              TEXT    NOT NULL DEFAULT 'active',    -- active | converted | abandoned
  coupon_codes        TEXT,                                 -- JSON array
  vehicle_id          INTEGER REFERENCES vehicles (id) ON DELETE SET NULL,
  fulfilment          TEXT    NOT NULL DEFAULT 'install',
  -- deliberately not a foreign key: a cart is marked converted in the same
  -- transaction that creates the order, and SQLite has no deferred FKs here.
  converted_order_id  INTEGER,
  created_at          INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at          INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE UNIQUE INDEX carts_token_unique ON carts (token);
CREATE INDEX        carts_user_idx     ON carts (user_id);
CREATE INDEX        carts_status_idx   ON carts (status);

CREATE TABLE cart_lines (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  cart_id                INTEGER NOT NULL REFERENCES carts (id) ON DELETE CASCADE,
  product_id             INTEGER NOT NULL REFERENCES products (id),
  sku                    TEXT    NOT NULL,
  kind                   TEXT    NOT NULL,
  category               TEXT    NOT NULL,
  brand_slug             TEXT,
  qty                    INTEGER NOT NULL DEFAULT 1,
  unit_price_cents       INTEGER NOT NULL,
  added_by_promotion_id  INTEGER,
  created_at             INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at             INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE INDEX        cart_lines_cart_idx        ON cart_lines (cart_id);
CREATE UNIQUE INDEX cart_lines_cart_sku_unique ON cart_lines (cart_id, sku);

-- ── orders ─────────────────────────────────────────────────────────────────

CREATE TABLE orders (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  reference             TEXT    NOT NULL,                 -- 'FT-2026-0142'
  user_id               INTEGER REFERENCES users (id) ON DELETE SET NULL,
  email                 TEXT    NOT NULL,
  name                  TEXT    NOT NULL,
  phone                 TEXT,
  status                TEXT    NOT NULL DEFAULT 'pending',
  fulfilment            TEXT    NOT NULL DEFAULT 'install',
  vehicle_id            INTEGER REFERENCES vehicles (id) ON DELETE SET NULL,
  address_id            INTEGER REFERENCES addresses (id) ON DELETE SET NULL,
  subtotal_cents        INTEGER NOT NULL DEFAULT 0,
  discount_total_cents  INTEGER NOT NULL DEFAULT 0,
  eco_fee_cents         INTEGER NOT NULL DEFAULT 0,
  installation_cents    INTEGER NOT NULL DEFAULT 0,       -- breakout of subtotal, not an addend
  tax_cents             INTEGER NOT NULL DEFAULT 0,
  total_cents           INTEGER NOT NULL DEFAULT 0,
  currency              TEXT    NOT NULL DEFAULT 'CAD',
  payment_method        TEXT,
  payment_last4         TEXT,
  notes                 TEXT,
  placed_at             INTEGER NOT NULL,
  paid_at               INTEGER,
  fulfilled_at          INTEGER,
  cancelled_at          INTEGER,
  external_ref          TEXT,
  synced_at             INTEGER,
  sync_state            TEXT    NOT NULL DEFAULT 'local',
  created_at            INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at            INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE UNIQUE INDEX orders_reference_unique  ON orders (reference);
CREATE INDEX        orders_user_idx          ON orders (user_id);
CREATE INDEX        orders_status_idx        ON orders (status);
CREATE INDEX        orders_placed_at_idx     ON orders (placed_at);
CREATE INDEX        orders_external_ref_idx  ON orders (external_ref);

CREATE TABLE order_lines (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id             INTEGER NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  product_id           INTEGER REFERENCES products (id) ON DELETE SET NULL,
  sku                  TEXT    NOT NULL,
  name                 TEXT    NOT NULL,
  kind                 TEXT    NOT NULL,
  category             TEXT    NOT NULL,
  brand_slug           TEXT,
  size_code            TEXT,
  load_index           TEXT,
  speed_rating         TEXT,
  qty                  INTEGER NOT NULL,
  unit_price_cents     INTEGER NOT NULL,
  line_subtotal_cents  INTEGER NOT NULL,
  line_discount_cents  INTEGER NOT NULL DEFAULT 0,
  line_total_cents     INTEGER NOT NULL,
  unit_cost_cents      INTEGER,
  created_at           INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at           INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE INDEX order_lines_order_idx   ON order_lines (order_id);
CREATE INDEX order_lines_product_idx ON order_lines (product_id);
CREATE INDEX order_lines_sku_idx     ON order_lines (sku);

CREATE TABLE order_discounts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id      INTEGER NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  promotion_id  INTEGER REFERENCES promotions (id) ON DELETE SET NULL,
  code          TEXT,
  label         TEXT    NOT NULL,
  amount_cents  INTEGER NOT NULL,
  scope         TEXT    NOT NULL,   -- 'line' | 'order'
  sku           TEXT,
  created_at    INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at    INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE INDEX order_discounts_order_idx     ON order_discounts (order_id);
CREATE INDEX order_discounts_promotion_idx ON order_discounts (promotion_id);

-- ── seasonal storage: the recurring-revenue product ────────────────────────

CREATE TABLE storage_contracts (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  reference         TEXT    NOT NULL,                 -- 'STG-2026-0031'
  user_id           INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  vehicle_id        INTEGER REFERENCES vehicles (id) ON DELETE SET NULL,
  order_id          INTEGER REFERENCES orders (id) ON DELETE SET NULL,
  bay               TEXT    NOT NULL,                 -- 'B-14-03'
  season            TEXT    NOT NULL,                 -- which set is in the rack
  tire_count        INTEGER NOT NULL DEFAULT 4,
  tire_description  TEXT,
  size_code         TEXT,
  tread_depths      TEXT,                             -- JSON array, 32nds
  starts_at         INTEGER NOT NULL,
  ends_at           INTEGER NOT NULL,
  status            TEXT    NOT NULL DEFAULT 'active',
  price_cents       INTEGER NOT NULL,
  auto_renew        INTEGER NOT NULL DEFAULT 0,
  reminder_sent_at  INTEGER,
  notes             TEXT,
  created_at        INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at        INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE UNIQUE INDEX storage_contracts_reference_unique ON storage_contracts (reference);
CREATE INDEX        storage_contracts_user_idx         ON storage_contracts (user_id);
CREATE INDEX        storage_contracts_status_idx       ON storage_contracts (status);
CREATE INDEX        storage_contracts_bay_idx          ON storage_contracts (bay);
CREATE INDEX        storage_contracts_ends_at_idx      ON storage_contracts (ends_at);

-- ── shop floor ─────────────────────────────────────────────────────────────

CREATE TABLE appointments (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  reference            TEXT    NOT NULL,              -- 'APT-2026-0417'
  user_id              INTEGER REFERENCES users (id) ON DELETE SET NULL,
  vehicle_id           INTEGER REFERENCES vehicles (id) ON DELETE SET NULL,
  order_id             INTEGER REFERENCES orders (id) ON DELETE SET NULL,
  storage_contract_id  INTEGER REFERENCES storage_contracts (id) ON DELETE SET NULL,
  service_product_id   INTEGER REFERENCES products (id) ON DELETE SET NULL,
  type                 TEXT    NOT NULL,
  bay                  INTEGER NOT NULL,              -- service bay 1-4
  starts_at            INTEGER NOT NULL,
  ends_at              INTEGER NOT NULL,
  duration_minutes     INTEGER NOT NULL DEFAULT 60,
  status               TEXT    NOT NULL DEFAULT 'booked',
  customer_note        TEXT,
  tech_note            TEXT,
  assigned_to          INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at           INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at           INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE UNIQUE INDEX appointments_reference_unique ON appointments (reference);
CREATE INDEX        appointments_starts_at_idx    ON appointments (starts_at);
CREATE INDEX        appointments_user_idx         ON appointments (user_id);
CREATE INDEX        appointments_status_idx       ON appointments (status);
CREATE UNIQUE INDEX appointments_bay_slot_unique  ON appointments (bay, starts_at);

-- ── promotions ─────────────────────────────────────────────────────────────

-- type is the discriminator: percent_off | amount_off | bogo | quantity_tier
--                          | bundle | threshold_reward
CREATE TABLE promotions (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  slug                TEXT    NOT NULL,
  name                TEXT    NOT NULL,
  description         TEXT,
  type                TEXT    NOT NULL,
  requires_code       INTEGER NOT NULL DEFAULT 0,
  stackable           INTEGER NOT NULL DEFAULT 1,
  "exclusive"         INTEGER NOT NULL DEFAULT 0,
  priority            INTEGER NOT NULL DEFAULT 100,
  starts_at           INTEGER,
  ends_at             INTEGER,
  status              TEXT    NOT NULL DEFAULT 'active',  -- active | paused | archived
  audience            TEXT    NOT NULL DEFAULT 'all',     -- all | first_order | returning | trade
  usage_limit         INTEGER,
  per_customer_limit  INTEGER,
  usage_count         INTEGER NOT NULL DEFAULT 0,
  badge_label         TEXT,
  terms_text          TEXT,
  created_at          INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at          INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE UNIQUE INDEX promotions_slug_unique  ON promotions (slug);
CREATE INDEX        promotions_status_idx   ON promotions (status);
CREATE INDEX        promotions_window_idx   ON promotions (starts_at, ends_at);
CREATE INDEX        promotions_priority_idx ON promotions (priority);

-- rule_type is the discriminator: 'target' | 'condition' | 'benefit'.
-- See src/db/README.md for which columns each rule_type reads.
CREATE TABLE promotion_rules (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  promotion_id         INTEGER NOT NULL REFERENCES promotions (id) ON DELETE CASCADE,
  rule_type            TEXT    NOT NULL,
  tier                 INTEGER NOT NULL DEFAULT 0,
  sort_order           INTEGER NOT NULL DEFAULT 0,
  scope                TEXT,                             -- order|category|brand|product|kind
  selector_kind        TEXT,                             -- sku|brand|category|kind|any
  selector_value       TEXT,
  comparator           TEXT    DEFAULT 'eq',             -- eq|in|not_in
  min_qty              INTEGER,
  max_qty              INTEGER,
  min_subtotal_cents   INTEGER,
  buy_qty              INTEGER,
  benefit_kind         TEXT,                             -- percent|amount|fixed_price|free|free_service
  percent_bps          INTEGER,                          -- 1000 = 10%
  amount_cents         INTEGER,
  fixed_price_cents    INTEGER,
  get_qty              INTEGER,
  free_sku             TEXT,
  apply_to             TEXT    DEFAULT 'each',           -- each|cheapest|most_expensive|order
  max_discount_cents   INTEGER,
  notes                TEXT,
  created_at           INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at           INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE INDEX promotion_rules_promotion_idx ON promotion_rules (promotion_id);
CREATE INDEX promotion_rules_type_idx      ON promotion_rules (rule_type);

CREATE TABLE coupons (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  code                  TEXT    NOT NULL,               -- stored uppercase
  promotion_id          INTEGER NOT NULL REFERENCES promotions (id) ON DELETE CASCADE,
  usage_limit           INTEGER,
  per_customer_limit    INTEGER,
  usage_count           INTEGER NOT NULL DEFAULT 0,
  active                INTEGER NOT NULL DEFAULT 1,
  starts_at             INTEGER,
  ends_at               INTEGER,
  restricted_to_user_id INTEGER REFERENCES users (id) ON DELETE CASCADE,
  note                  TEXT,
  created_at            INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at            INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE UNIQUE INDEX coupons_code_unique    ON coupons (code);
CREATE INDEX        coupons_promotion_idx  ON coupons (promotion_id);

CREATE TABLE promotion_redemptions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  promotion_id  INTEGER NOT NULL REFERENCES promotions (id) ON DELETE CASCADE,
  coupon_id     INTEGER REFERENCES coupons (id) ON DELETE SET NULL,
  order_id      INTEGER REFERENCES orders (id) ON DELETE CASCADE,
  user_id       INTEGER REFERENCES users (id) ON DELETE SET NULL,
  code          TEXT,
  amount_cents  INTEGER NOT NULL,
  redeemed_at   INTEGER NOT NULL,
  created_at    INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at    INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE INDEX promotion_redemptions_promotion_idx ON promotion_redemptions (promotion_id);
CREATE INDEX promotion_redemptions_user_idx      ON promotion_redemptions (user_id);
CREATE INDEX promotion_redemptions_order_idx     ON promotion_redemptions (order_id);

-- ── inventory: an audit trail, not a mutable number ────────────────────────

CREATE TABLE inventory_movements (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id       INTEGER NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  sku              TEXT    NOT NULL,
  delta            INTEGER NOT NULL,          -- signed, never zero
  reason           TEXT    NOT NULL,
  balance_after    INTEGER NOT NULL,
  order_id         INTEGER REFERENCES orders (id) ON DELETE SET NULL,
  reference        TEXT,
  user_id          INTEGER REFERENCES users (id) ON DELETE SET NULL,
  unit_cost_cents  INTEGER,
  note             TEXT,
  occurred_at      INTEGER NOT NULL,
  external_ref     TEXT,
  synced_at        INTEGER,
  sync_state       TEXT    NOT NULL DEFAULT 'local',
  created_at       INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at       INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE INDEX inventory_movements_product_idx      ON inventory_movements (product_id);
CREATE INDEX inventory_movements_occurred_at_idx  ON inventory_movements (occurred_at);
CREATE INDEX inventory_movements_order_idx        ON inventory_movements (order_id);
CREATE INDEX inventory_movements_external_ref_idx ON inventory_movements (external_ref);

-- ── POS integration ────────────────────────────────────────────────────────

-- Append-only queue for a future POS adapter to drain.
CREATE TABLE pos_outbox (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  entity        TEXT    NOT NULL,   -- product | customer | order | inventory_movement
  entity_id     INTEGER NOT NULL,
  operation     TEXT    NOT NULL,   -- create | update | delete
  payload       TEXT    NOT NULL,   -- JSON snapshot at queue time
  status        TEXT    NOT NULL DEFAULT 'pending',
  attempts      INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  available_at  INTEGER NOT NULL,   -- backoff gate
  claimed_at    INTEGER,
  claimed_by    TEXT,
  sent_at       INTEGER,
  dedupe_key    TEXT,
  created_at    INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at    INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE INDEX pos_outbox_status_idx ON pos_outbox (status, available_at);
CREATE INDEX pos_outbox_entity_idx ON pos_outbox (entity, entity_id);
CREATE INDEX pos_outbox_dedupe_idx ON pos_outbox (dedupe_key);

CREATE TABLE pos_sync_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  direction     TEXT    NOT NULL,   -- push | pull
  entity        TEXT    NOT NULL,
  entity_id     INTEGER,
  external_ref  TEXT,
  operation     TEXT    NOT NULL,
  status        TEXT    NOT NULL,   -- ok | error | skipped | conflict
  message       TEXT,
  payload       TEXT,
  duration_ms   INTEGER,
  outbox_id     INTEGER REFERENCES pos_outbox (id) ON DELETE SET NULL,
  occurred_at   INTEGER NOT NULL,
  created_at    INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at    INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE INDEX pos_sync_log_entity_idx      ON pos_sync_log (entity, entity_id);
CREATE INDEX pos_sync_log_occurred_at_idx ON pos_sync_log (occurred_at);
CREATE INDEX pos_sync_log_status_idx      ON pos_sync_log (status);

-- ── audit ──────────────────────────────────────────────────────────────────

CREATE TABLE audit_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id      INTEGER REFERENCES users (id) ON DELETE SET NULL,
  actor_email  TEXT,
  actor_role   TEXT,
  "action"     TEXT    NOT NULL,
  entity       TEXT    NOT NULL,
  entity_id    INTEGER,
  summary      TEXT    NOT NULL,
  "before"     TEXT,                -- JSON, changed fields only
  "after"      TEXT,
  ip           TEXT,
  occurred_at  INTEGER NOT NULL,
  created_at   INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at   INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE INDEX audit_log_entity_idx      ON audit_log (entity, entity_id);
CREATE INDEX audit_log_occurred_at_idx ON audit_log (occurred_at);
CREATE INDEX audit_log_user_idx        ON audit_log (user_id);

-- ── Kaissa, the shop's POS ─────────────────────────────────────────────────
-- Spec: docs/KAISSA_STOREFRONT_INTEGRATION.md. scripts/db-migrate.mjs adds
-- these to a database built before them without touching a row.

CREATE TABLE kaissa_sync_runs (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  kind                  TEXT    NOT NULL,                    -- catalog_full | catalog_incremental
  started_at            INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  finished_at           INTEGER,
  status                TEXT    NOT NULL DEFAULT 'running',  -- running | ok | failed
  pages                 INTEGER NOT NULL DEFAULT 0,
  products_seen         INTEGER NOT NULL DEFAULT 0,
  products_upserted     INTEGER NOT NULL DEFAULT 0,
  products_deactivated  INTEGER NOT NULL DEFAULT 0,
  error_code            TEXT,                                -- never the key
  request_id            TEXT,
  message               TEXT,
  created_at            INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at            INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE INDEX kaissa_sync_runs_kind_started_idx ON kaissa_sync_runs (kind, started_at);
CREATE INDEX kaissa_sync_runs_status_idx       ON kaissa_sync_runs (status);

-- Browsing copy of the Kaissa catalogue. Nothing is sold from it: add to cart
-- and checkout re-read availability live. Boolean defaults fail closed.
CREATE TABLE kaissa_listings (
  sku                TEXT    PRIMARY KEY NOT NULL,    -- website SKU; orders go against this
  kaissa_product_id  TEXT    NOT NULL,
  custom_sku         TEXT,                            -- shop's internal code, display only
  name               TEXT    NOT NULL,                -- typed by staff: render as text
  brand              TEXT,
  category           TEXT,
  subcategory        TEXT,
  price_cents        INTEGER,
  tire_size          TEXT,                            -- '225/65R17'
  season             TEXT,
  load_index         TEXT,
  speed_rating       TEXT,
  unit_of_measure    TEXT,
  stocked            INTEGER NOT NULL DEFAULT 1,
  image_url          TEXT,
  available          INTEGER,                         -- NULL when not stocked
  in_stock           INTEGER NOT NULL DEFAULT 0,
  backorderable      INTEGER NOT NULL DEFAULT 0,
  orderable          INTEGER NOT NULL DEFAULT 0,
  kaissa_updated_at  TEXT,                            -- ISO 8601, verbatim
  product_id         INTEGER REFERENCES products (id) ON DELETE SET NULL,
  synced_at          INTEGER,
  -- deliberately not a foreign key: sync runs are a log and can be pruned
  -- without touching the listings they wrote.
  sync_run_id        INTEGER,
  created_at         INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at         INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE INDEX kaissa_listings_product_idx        ON kaissa_listings (product_id);
CREATE INDEX kaissa_listings_kaissa_product_idx ON kaissa_listings (kaissa_product_id);
CREATE INDEX kaissa_listings_tire_size_idx      ON kaissa_listings (tire_size);

-- No card data, ever: an opaque provider reference, the amount and the state.
CREATE TABLE payments (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  provider       TEXT    NOT NULL,                    -- 'simulated'
  reference      TEXT    NOT NULL,                    -- provider's opaque id
  -- no ON DELETE action: an order holding a payment cannot be deleted by accident
  order_id       INTEGER NOT NULL REFERENCES orders (id),
  amount_cents   INTEGER NOT NULL,                    -- the order's channel_total
  currency       TEXT    NOT NULL DEFAULT 'CAD',
  state          TEXT    NOT NULL,                    -- authorised | captured | voided | refunded | failed
  authorised_at  INTEGER,
  captured_at    INTEGER,
  voided_at      INTEGER,
  void_reason    TEXT,
  expires_at     INTEGER,                             -- capture refuses after this
  last_error     TEXT,
  created_at     INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at     INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE UNIQUE INDEX payments_reference_unique  ON payments (reference);
CREATE INDEX        payments_order_idx         ON payments (order_id);
CREATE INDEX        payments_state_expires_idx ON payments (state, expires_at);

-- The pending record of spec section 6.4, written before the payment is
-- authorised. request_body is resent verbatim; external_order_id never changes.
CREATE TABLE kaissa_orders (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  -- no ON DELETE action: an order that reached Kaissa cannot be deleted by accident
  order_id              INTEGER NOT NULL REFERENCES orders (id),
  external_order_id     TEXT    NOT NULL,                   -- 'web-' + reference, <= 24 chars
  request_body          TEXT    NOT NULL,                   -- JSON CreateOrderRequest
  state                 TEXT    NOT NULL DEFAULT 'pending', -- pending | sent | refused | failed | abandoned
  attempts              INTEGER NOT NULL DEFAULT 0,
  next_attempt_at       INTEGER,                            -- retry backoff gate
  first_attempt_at      INTEGER,
  last_error_code       TEXT,                               -- never the key
  last_http_status      INTEGER,
  last_request_id       TEXT,
  last_user_message     TEXT,
  payment_id            INTEGER REFERENCES payments (id) ON DELETE SET NULL,
  kaissa_order_id       TEXT,
  kaissa_order_number   TEXT,
  kaissa_status         TEXT,                               -- received | accepted | fulfilled | cancelled | returned
  exceptions            TEXT,                               -- JSON array of OrderException
  idempotent_replay     INTEGER NOT NULL DEFAULT 0,
  status_checked_at     INTEGER,
  delay_notified_at     INTEGER,
  last_notified_status  TEXT,
  created_at            INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at            INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE UNIQUE INDEX kaissa_orders_order_unique             ON kaissa_orders (order_id);
CREATE UNIQUE INDEX kaissa_orders_external_order_id_unique ON kaissa_orders (external_order_id);
CREATE INDEX        kaissa_orders_state_next_attempt_idx   ON kaissa_orders (state, next_attempt_at);
CREATE INDEX        kaissa_orders_kaissa_status_idx        ON kaissa_orders (kaissa_status);
CREATE INDEX        kaissa_orders_payment_idx              ON kaissa_orders (payment_id);

-- The shop's email as rows. Nothing is sent; admin reads them. Plain text only.
CREATE TABLE email_outbox (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  kind         TEXT    NOT NULL,
  to_address   TEXT    NOT NULL,
  subject      TEXT    NOT NULL,
  body_text    TEXT    NOT NULL,
  order_id     INTEGER REFERENCES orders (id) ON DELETE SET NULL,
  related_ref  TEXT,
  status       TEXT    NOT NULL DEFAULT 'queued',     -- queued | sent | failed
  dedupe_key   TEXT,                                  -- unique; NULLs never collide
  sent_at      INTEGER,
  last_error   TEXT,
  created_at   INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at   INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE UNIQUE INDEX email_outbox_dedupe_key_unique  ON email_outbox (dedupe_key);
CREATE INDEX        email_outbox_status_created_idx ON email_outbox (status, created_at);
CREATE INDEX        email_outbox_order_idx          ON email_outbox (order_id);
`;

/* ────────────────────────────────────────────────────────────────────────────
   Runner
   ──────────────────────────────────────────────────────────────────────────*/

/** Open the demo database, creating the data/ directory if needed. */
export function openDatabase(dbPath = DB_PATH) {
  const directory = path.dirname(dbPath);
  if (!existsSync(directory)) mkdirSync(directory, { recursive: true });

  const database = new Database(dbPath);
  database.pragma("journal_mode = WAL");
  database.pragma("synchronous = NORMAL");
  database.pragma("busy_timeout = 5000");
  return database;
}

/**
 * Drop every table this schema owns, then recreate it.
 *
 * Objects are dropped rather than the file being unlinked: on Windows a
 * running `next dev` keeps an open handle and unlink would fail.
 */
export function applySchema(database) {
  database.pragma("foreign_keys = OFF");
  database.exec("BEGIN");
  try {
    for (const table of TABLES_IN_DROP_ORDER) {
      database.exec(`DROP TABLE IF EXISTS ${table};`);
    }
    database.exec(DDL);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
  database.pragma(`user_version = ${SCHEMA_VERSION}`);
  database.pragma("foreign_keys = ON");
}

async function main() {
  const skipSeed = process.argv.includes("--no-seed");
  const started = Date.now();

  console.log("");
  console.log("  FAHRENHEIT TIRE — database reset");
  console.log(`  ${DB_PATH}`);
  console.log("");

  const database = openDatabase();
  try {
    applySchema(database);
    const tableCount = database
      .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'")
      .get().n;
    console.log(`  schema applied — ${TABLES_IN_DROP_ORDER.length} tables (${tableCount} incl. internal)`);

    if (skipSeed) {
      console.log("  --no-seed: skipping seed");
    } else {
      const { seed } = await import("./seed.mjs");
      await seed(database);
    }

    // Reclaim the pages the dropped tables left behind so the committed demo
    // database stays small.
    database.exec("VACUUM;");
  } finally {
    database.close();
  }

  console.log(`\n  done in ${Date.now() - started}ms\n`);
}

// Only run when invoked directly, so db-reset can also be imported for its DDL.
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("db-reset.mjs")) {
  main().catch((error) => {
    console.error("\n  db-reset failed:\n");
    console.error(error);
    process.exitCode = 1;
  });
}
