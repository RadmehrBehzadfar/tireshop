/**
 * The demo shop: a deterministic seed for a freshly migrated, EMPTY database.
 *
 *   npm run db:reset      local Postgres: drop, migrate, seed (or a dry run in memory)
 *   npm run db:seed       seed a local Postgres that is already migrated
 *   npm run db:snapshot   build data/demo-snapshot.tar.gz, which DEMO_MODE loads
 *
 * `seed(db)` takes any drizzle handle, so the scripts above, the snapshot
 * builder and the test suite all fill a database the same way. It writes
 * everything in ONE transaction: a failure part-way leaves the database as
 * empty as it found it, not half a shop.
 *
 * ── DETERMINISM ─────────────────────────────────────────────────────────────
 * Every date is an offset from BASE_TS and every random choice comes from a
 * seeded mulberry32, created fresh for each call, so two seeds produce the
 * same shop row for row. Nothing here calls Date.now(). The exceptions are the
 * password salts, which are random by design (see src/lib/auth/password.ts);
 * compare two seeds on everything but password_hash and password_salt.
 *
 * The draw order is load-bearing. This is a port of the SQLite seed, and the
 * catalogue, customers, 40 orders, storage contracts and appointments it
 * produces are the ones that seed produced, draw for draw. Order references
 * therefore come from a SECOND generator: drawing them from the main one
 * would shift every later draw and quietly change the whole demo.
 * ────────────────────────────────────────────────────────────────────────────
 *
 * ── PRIVILEGED ACCOUNTS ─────────────────────────────────────────────────────
 * Customer demo accounts share the published password "demo1234"; that is
 * what a demo is for. The owner and staff accounts can read every customer's
 * details, so they get it only on a developer's machine. See
 * `privilegedPasswordFromEnvironment()` below.
 * ────────────────────────────────────────────────────────────────────────────
 */

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { and, asc, eq, isNull, sql } from "drizzle-orm";

import { hashPassword, MIN_PASSWORD_LENGTH } from "@/lib/auth/password";
import { MARKETING_CONSENT_WORDING_V1 } from "@/lib/compliance/consent";
import { appointmentReference, orderReference, storageReference } from "@/lib/platform/references";

import type { Db, Tx } from "../client";
import { firstRow } from "../rows";
import {
  addresses,
  appointments,
  auditLog,
  brands,
  cartLines,
  carts,
  consentEvents,
  coupons,
  fitmentSizes,
  fitmentVehicles,
  inventoryMovements,
  orderDiscounts,
  orderLines,
  orders,
  payments,
  products,
  promotionRedemptions,
  promotionRules,
  promotions,
  refunds,
  storageContracts,
  users,
  vehicles,
} from "../schema";
import type { AppointmentStatus, AppointmentType, OrderStatus, PaymentStatus, StorageStatus, UserRole } from "../enums";
import {
  EXTRA_CUSTOMERS,
  FALLBACK_BRANDS,
  FALLBACK_CUSTOMERS,
  FALLBACK_FITMENT,
  FALLBACK_SERVICES,
  FALLBACK_TIRES,
  NICKNAMES,
  ROLE_TARGETS,
  STAFF,
  STREETS,
  VEHICLE_POOL,
  type BrandInput,
  type FitmentInput,
  type ServiceInput,
  type TireInput,
  type UserInput,
  type VehicleSpec,
} from "./fixtures";
import { isHostedEnvironment } from "./guard";

/* ────────────────────────────────────────────────────────────────────────────
   Fixed clock
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * 2026-09-09 09:00 America/Toronto (EDT, UTC-4). Every timestamp in the demo
 * is an offset from this. Change it and the whole dataset slides together.
 */
export const BASE_TS = Date.UTC(2026, 8, 9, 13, 0, 0);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const daysBefore = (days: number, extraMs = 0) => BASE_TS - days * DAY + extraMs;
const daysAfter = (days: number, extraMs = 0) => BASE_TS + days * DAY + extraMs;

/* ────────────────────────────────────────────────────────────────────────────
   Money — the demo orders are priced the way checkout prices them
   ──────────────────────────────────────────────────────────────────────────*/

const HST_BPS = 1300; // 13% Ontario HST
const ECO_FEE_CENTS_PER_TIRE = 585;

const roundHalfAwayFromZero = (value: number) => (value < 0 ? -Math.round(-value) : Math.round(value));
const percentOfBps = (cents: number, bps: number) => roundHalfAwayFromZero((cents * bps) / 10_000);
const taxOn = (cents: number) => percentOfBps(cents, HST_BPS);
const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/* ────────────────────────────────────────────────────────────────────────────
   Deterministic PRNG
   ──────────────────────────────────────────────────────────────────────────*/

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** "FAhrenheit tIRE". The main stream: every draw the SQLite seed made, in its order. */
const MAIN_SEED = 0xfa4e17;
/** Order references only. Separate so they cannot shift a single draw of the main stream. */
const REFERENCE_SEED = 0x5eed_0f7e;

function randomTools(seed: number) {
  const rng = mulberry32(seed);
  const intBetween = (min: number, max: number) => min + Math.floor(rng() * (max - min + 1));
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)]!;
  const chance = (probability: number) => rng() < probability;
  const shuffled = <T>(items: readonly T[]): T[] => {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      [copy[i], copy[j]] = [copy[j]!, copy[i]!];
    }
    return copy;
  };
  return { rng, intBetween, pick, chance, shuffled };
}

/* ────────────────────────────────────────────────────────────────────────────
   Small helpers
   ──────────────────────────────────────────────────────────────────────────*/

const sizeCodeOf = (width: number, aspect: number, rim: number) => `${width}/${aspect}R${rim}`;
const jsonOrNull = (value: readonly unknown[] | null | undefined) => (value && value.length ? JSON.stringify(value) : null);

function slugify(value: string): string {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function uniqueSlug(base: string, taken: Set<string>): string {
  let candidate = base;
  let n = 2;
  while (taken.has(candidate)) {
    candidate = `${base}-${n}`;
    n += 1;
  }
  taken.add(candidate);
  return candidate;
}

/** The id from `insert ... returning { id }`. A missing row is a bug, not a case. */
async function insertedId(query: PromiseLike<{ id: number }[]>): Promise<number> {
  const row = (await query)[0];
  if (!row) throw new Error("seed: an insert returned no row");
  return row.id;
}

const DEFAULT_DATA_DIR = fileURLToPath(new URL("../seed-data/", import.meta.url));

function loadJson<T>(dataDir: string, fileName: string, fallback: T[], describe: string, warnings: string[]): T[] {
  const filePath = path.join(dataDir, fileName);
  if (!existsSync(filePath)) {
    warnings.push(`${fileName} is missing — used the inline fallback (${describe})`);
    return fallback;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!Array.isArray(parsed) || parsed.length === 0) {
      warnings.push(`${fileName} is empty or not an array — used the inline fallback`);
      return fallback;
    }
    return parsed as T[];
  } catch (error) {
    warnings.push(
      `${fileName} did not parse (${error instanceof Error ? error.message : "unknown error"}) — used the inline fallback`,
    );
    return fallback;
  }
}

/* ────────────────────────────────────────────────────────────────────────────
   Privileged passwords
   ──────────────────────────────────────────────────────────────────────────*/

/** The published password every customer demo account uses. */
export const DEMO_PASSWORD = "demo1234";

export type PrivilegedLogins =
  /** Owner and staff use DEMO_PASSWORD. Developer machines only. */
  | "demo"
  /** Owner and staff use DEMO_ADMIN_PASSWORD, which is never printed. */
  | "custom"
  /** Owner and staff have an unusable random password nobody knows. */
  | "disabled";

/**
 * What the owner and staff demo accounts' password should be.
 *
 *   DEMO_ADMIN_PASSWORD set   that, on any machine. On hosted infrastructure it
 *                             may not be the published demo password.
 *   hosted, no override       null: an unusable random password, and a warning.
 *                             A hosted demo site never has owner / demo1234.
 *   local, no override        DEMO_PASSWORD, so a developer can sign in.
 *
 * Throws on a configuration that would put a published or trivial password
 * on a privileged account somebody else can reach.
 */
export function privilegedPasswordFromEnvironment(env: NodeJS.ProcessEnv = process.env): {
  password: string | null;
  logins: PrivilegedLogins;
  warning: string | null;
} {
  const hosted = isHostedEnvironment(env);
  const override = env.DEMO_ADMIN_PASSWORD ?? "";

  if (override !== "") {
    if (override.length < MIN_PASSWORD_LENGTH) {
      throw new Error(`DEMO_ADMIN_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters.`);
    }
    if (hosted && override === DEMO_PASSWORD) {
      throw new Error(
        "DEMO_ADMIN_PASSWORD is the published demo password. On a hosted build that would make the " +
          "owner account's login public. Choose another, or unset it to disable owner/staff sign-in.",
      );
    }
    return { password: override, logins: "custom", warning: null };
  }

  if (hosted) {
    return {
      password: null,
      logins: "disabled",
      warning:
        "DEMO_ADMIN_PASSWORD is not set on this hosted build: the owner and staff demo accounts get an " +
        "unusable random password (customer demo logins still work).",
    };
  }
  return { password: DEMO_PASSWORD, logins: "demo", warning: null };
}

/* ────────────────────────────────────────────────────────────────────────────
   Seed
   ──────────────────────────────────────────────────────────────────────────*/

export type SeedOptions = {
  /**
   * Password for owner and staff accounts; null gives them an unusable random
   * one. Omitted: decided by privilegedPasswordFromEnvironment().
   */
  privilegedPassword?: string | null;
  /** Where the catalogue JSON lives. Default: SEED_DATA_DIR, else src/db/seed-data. */
  dataDir?: string;
  /** Progress and summary output. Default console.log; pass `() => {}` for silence. */
  log?: (line: string) => void;
};

export type SeedResult = {
  /** Rows per table after seeding, for the tables the seed writes. */
  counts: Record<string, number>;
  /** Catalogue files that were missing or unreadable, so fallbacks were used. */
  warnings: string[];
  privilegedLogins: PrivilegedLogins;
};

/** Every table the seed writes, in the order the summary prints them. */
export const SEEDED_TABLES = [
  "brands", "products", "fitment_vehicles", "fitment_sizes", "users", "consent_events",
  "addresses", "vehicles", "carts", "cart_lines", "orders", "order_lines",
  "order_discounts", "payments", "refunds", "storage_contracts", "appointments", "promotions",
  "promotion_rules", "coupons", "promotion_redemptions", "inventory_movements",
  "audit_log",
] as const;

type ProductRecord = {
  id: number;
  sku: string;
  name: string;
  kind: "tire" | "service";
  category: string;
  priceCents: number;
  compareAtCents: number | null;
  costCents: number | null;
  sizeCode: string | null;
  loadIndex: string | null;
  speedRating: string | null;
  brandSlug: string | null;
  targetStock: number;
  featured: boolean;
};

type SeededVehicle = VehicleSpec & { id: number };

type SeededUser = {
  id: number;
  email: string;
  name: string;
  role: UserRole;
  accountType: "retail" | "trade";
  phone: string | null;
  city: string;
  createdAt: number;
  marketingOptIn: boolean;
  addressId: number | null;
  vehicles: SeededVehicle[];
};

type Discount = {
  promotionId: number;
  code: string | null;
  label: string;
  amountCents: number;
  scope: "line" | "order";
  sku: string | null;
};

type Line = {
  product: ProductRecord;
  qty: number;
  unitPriceCents: number;
  unitCostCents: number | null;
  lineSubtotalCents: number;
  lineDiscountCents: number;
  lineTotalCents: number;
};

type SeededOrder = {
  id: number;
  reference: string;
  customer: SeededUser | null;
  placedAt: number;
  status: OrderStatus;
  totalCents: number;
  discounts: Discount[];
  includeStorage: boolean;
};

/**
 * Fill an empty, migrated database with the demo shop. Refuses a database
 * that already holds users or products rather than colliding half-way.
 */
export async function seed(database: Db, options: SeedOptions = {}): Promise<SeedResult> {
  const log = options.log ?? ((line: string) => console.log(line));
  const warnings: string[] = [];
  const dataDir = options.dataDir ?? process.env.SEED_DATA_DIR ?? DEFAULT_DATA_DIR;

  let privilegedPassword: string | null;
  let privilegedLogins: PrivilegedLogins;
  if (options.privilegedPassword !== undefined) {
    privilegedPassword = options.privilegedPassword;
    privilegedLogins =
      privilegedPassword === null ? "disabled" : privilegedPassword === DEMO_PASSWORD ? "demo" : "custom";
  } else {
    const decided = privilegedPasswordFromEnvironment();
    privilegedPassword = decided.password;
    privilegedLogins = decided.logins;
    if (decided.warning) log(`  WARNING: ${decided.warning}`);
  }

  const brandsFile = loadJson<BrandInput>(dataDir, "brands.json", FALLBACK_BRANDS, "3 brands", warnings);
  const tiresFile = loadJson<TireInput>(dataDir, "tires.json", FALLBACK_TIRES, "3 tires", warnings);
  const servicesFile = loadJson<ServiceInput>(dataDir, "services.json", FALLBACK_SERVICES, "2 services", warnings);
  const fitmentFile = loadJson<FitmentInput>(dataDir, "fitment.json", FALLBACK_FITMENT, "3 vehicles", warnings);
  const customersFile = loadJson<UserInput>(dataDir, "customers.json", FALLBACK_CUSTOMERS, "3 customers", warnings);

  if (warnings.length > 0) {
    const width = 76;
    const rule = `  ${"#".repeat(width)}`;
    const row = (text: string) => `  #${` ${text}`.padEnd(width - 2).slice(0, width - 2)}#`;
    log("");
    log(rule);
    log(row(" CATALOGUE JSON NOT FOUND — SEEDING WITH INLINE FALLBACK DATA"));
    log(row(""));
    for (const warning of warnings) log(row(` - ${warning}`));
    log(row(""));
    log(row(" Re-run `npm run db:reset` once src/db/seed-data/ is filled."));
    log(rule);
    log("");
  }

  const existing = firstRow<{ users: number; products: number }>(
    await database.execute(
      sql`select (select count(*) from users)::int as "users", (select count(*) from products)::int as "products"`,
    ),
  );
  if (existing && (existing.users > 0 || existing.products > 0)) {
    throw new Error(
      `seed: the database is not empty (${existing.users} users, ${existing.products} products). ` +
        "The seed only fills an empty, freshly migrated database; use `npm run db:reset` locally.",
    );
  }

  const { staffUsers, customers } = await database.transaction(async (tx) =>
    fill(tx, {
      brands: brandsFile,
      tires: tiresFile,
      services: servicesFile,
      fitment: fitmentFile,
      customers: customersFile,
      privilegedPassword,
    }),
  );

  /* ── summary ─────────────────────────────────────────────────────────── */

  const counted: { table: string; rows: number }[] = [];
  for (const table of SEEDED_TABLES) {
    // Table names are this file's own constants, never input.
    const row = firstRow<{ n: number }>(await database.execute(sql.raw(`select count(*)::int as n from ${table}`)));
    counted.push({ table, rows: row?.n ?? 0 });
  }

  const nameWidth = Math.max(...counted.map((r) => r.table.length), 5);
  const line = `  +-${"-".repeat(nameWidth)}-+-------+`;
  log("");
  log(line);
  log(`  | ${"table".padEnd(nameWidth)} | rows  |`);
  log(line);
  for (const row of counted) log(`  | ${row.table.padEnd(nameWidth)} | ${String(row.rows).padStart(5)} |`);
  log(line);
  log(`  | ${"TOTAL".padEnd(nameWidth)} | ${String(counted.reduce((t, r) => t + r.rows, 0)).padStart(5)} |`);
  log(line);

  const revenue = firstRow<{ n: number }>(
    await database.execute(
      sql`select coalesce(sum(total_cents), 0)::bigint as n from orders
          where status in ('paid', 'scheduled', 'in_service', 'fulfilled')`,
    ),
  );
  const repeat = firstRow<{ n: number }>(
    await database.execute(
      sql`select count(*)::int as n from (
            select user_id from orders where user_id is not null group by user_id having count(*) >= 3
          ) as repeaters`,
    ),
  );

  const owner = staffUsers.find((u) => u.role === "owner") ?? staffUsers[0];
  const staff = staffUsers.find((u) => u.role === "staff");
  const privilegedNote =
    privilegedLogins === "demo"
      ? `password "${DEMO_PASSWORD}" (local build only)`
      : privilegedLogins === "custom"
        ? "password from DEMO_ADMIN_PASSWORD"
        : "sign-in DISABLED (random password)";

  log("");
  log(`  booked revenue      ${money(Number(revenue?.n ?? 0))}`);
  log(`  repeat customers    ${repeat?.n ?? 0} with 3 or more orders`);
  log(`  demo logins         ${customers[0]?.email ?? "-"}  (customer)  password "${DEMO_PASSWORD}"`);
  log(`                      ${owner?.email ?? "-"}  (owner)  ${privilegedNote}`);
  log(`                      ${staff?.email ?? "-"}  (staff)  ${privilegedNote}`);
  if (warnings.length > 0) {
    log("");
    log("  NOTE: seeded with fallback catalogue data — see the warning above.");
  }

  return {
    counts: Object.fromEntries(counted.map((r) => [r.table, r.rows])),
    warnings,
    privilegedLogins,
  };
}

type FillInput = {
  brands: BrandInput[];
  tires: TireInput[];
  services: ServiceInput[];
  fitment: FitmentInput[];
  customers: UserInput[];
  privilegedPassword: string | null;
};

/** Everything the seed writes, inside the one transaction. `tx` only, never the global db. */
async function fill(tx: Tx, input: FillInput): Promise<{ customers: SeededUser[]; staffUsers: SeededUser[] }> {
  const { intBetween, pick, chance, shuffled, rng } = randomTools(MAIN_SEED);
  const referenceRng = mulberry32(REFERENCE_SEED);
  const referencesIssued = new Set<string>();
  /** A fresh order reference from the reference stream, never a repeat. */
  const nextOrderReference = () => {
    for (;;) {
      const reference = orderReference((size) => Math.floor(referenceRng() * size));
      if (!referencesIssued.has(reference)) {
        referencesIssued.add(reference);
        return reference;
      }
    }
  };

  /* ── brands ──────────────────────────────────────────────────────────── */

  const brandIdBySlug = new Map<string, number>();
  for (const [index, brand] of input.brands.entries()) {
    const slug = brand.id ?? slugify(brand.name);
    const id = await insertedId(
      tx
        .insert(brands)
        .values({
          slug,
          name: brand.name,
          house: Boolean(brand.house),
          blurb: brand.blurb ?? null,
          // House brand first, then order of arrival.
          sortOrder: brand.house ? 0 : index + 1,
          createdAt: daysBefore(720),
          updatedAt: daysBefore(720),
        })
        .returning({ id: brands.id }),
    );
    brandIdBySlug.set(slug, id);
  }

  /* ── products: tires and services in one table ───────────────────────── */

  const slugsTaken = new Set<string>();
  const tireProducts: ProductRecord[] = [];

  for (const [index, tire] of input.tires.entries()) {
    const sizeCode = sizeCodeOf(tire.width, tire.aspect, tire.rim);
    const slug = uniqueSlug(slugify(`${tire.name} ${sizeCode}`), slugsTaken);
    const createdAt = daysBefore(400 - index);
    const id = await insertedId(
      tx
        .insert(products)
        .values({
          sku: tire.sku,
          slug,
          kind: "tire",
          name: tire.name,
          line: tire.line ?? null,
          brandId: brandIdBySlug.get(tire.brandId) ?? null,
          category: tire.category,
          blurb: tire.blurb ?? null,
          features: jsonOrNull(tire.features),
          priceCents: tire.priceCents,
          compareAtCents: tire.compareAtCents ?? null,
          costCents: tire.costCents ?? null,
          unit: "per tire",
          treadPattern: tire.treadPattern ?? null,
          width: tire.width,
          aspect: tire.aspect,
          rim: tire.rim,
          sizeCode,
          loadIndex: tire.loadIndex ?? null,
          speedRating: tire.speedRating ?? null,
          utqgTreadwear: tire.utqgTreadwear ?? null,
          utqgTraction: tire.utqgTraction ?? null,
          utqgTemperature: tire.utqgTemperature ?? null,
          severeSnow: Boolean(tire.severeSnow),
          mudSnow: Boolean(tire.mudSnow),
          runFlat: Boolean(tire.runFlat),
          warrantyKm: tire.warrantyKm ?? null,
          vehicleTypes: jsonOrNull(tire.vehicleTypes),
          // Rewritten from the inventory ledger once movements are built.
          stock: 0,
          active: true,
          // Rewritten below, once the whole catalogue is in and the best deal
          // in each category can be picked.
          featured: false,
          syncState: "local",
          createdAt,
          updatedAt: createdAt,
        })
        .returning({ id: products.id }),
    );
    tireProducts.push({
      id,
      sku: tire.sku,
      name: tire.name,
      kind: "tire",
      category: tire.category,
      priceCents: tire.priceCents,
      compareAtCents: tire.compareAtCents ?? null,
      costCents: tire.costCents ?? null,
      sizeCode,
      loadIndex: tire.loadIndex ?? null,
      speedRating: tire.speedRating ?? null,
      brandSlug: tire.brandId,
      targetStock: tire.stock ?? 20,
      featured: false,
    });
  }

  const serviceProducts: ProductRecord[] = [];
  for (const service of input.services) {
    const slug = uniqueSlug(slugify(service.name), slugsTaken);
    const createdAt = daysBefore(400);
    const id = await insertedId(
      tx
        .insert(products)
        .values({
          sku: service.sku,
          slug,
          kind: "service",
          name: service.name,
          category: service.kind,
          blurb: service.blurb ?? null,
          features: jsonOrNull(service.features),
          priceCents: service.priceCents,
          unit: service.unit ?? "per vehicle",
          stock: 0,
          active: true,
          featured: false, // set explicitly below
          syncState: "local",
          createdAt,
          updatedAt: createdAt,
        })
        .returning({ id: products.id }),
    );
    serviceProducts.push({
      id,
      sku: service.sku,
      name: service.name,
      kind: "service",
      category: service.kind,
      priceCents: service.priceCents,
      compareAtCents: null,
      costCents: null,
      sizeCode: null,
      loadIndex: null,
      speedRating: null,
      brandSlug: null,
      targetStock: 0,
      featured: false,
    });
  }

  // The rest of the seed needs three specific services. Look them up by
  // preferred SKU, then fall back to the first product of the right kind,
  // so the catalogue is free to rename or reorder them.
  const findService = (predicate: (s: ProductRecord) => boolean) => serviceProducts.find(predicate) ?? null;
  const preferSku = (sku: string, kind: string) =>
    findService((s) => s.sku === sku) ?? findService((s) => s.category === kind);

  const installService = preferSku("SVC-MOUNT-BALANCE", "install") ?? serviceProducts[0] ?? null;
  const storageService = preferSku("SVC-STORAGE-SEASON", "storage") ?? serviceProducts[0] ?? null;
  if (!installService || !storageService) {
    throw new Error("seed requires at least one install and one storage service product");
  }
  // The per-tire seasonal swap, not the storage bundle that shares the word.
  const changeoverService =
    findService((s) => s.category !== "storage" && /changeover/i.test(`${s.sku} ${s.name}`)) ??
    findService((s) => s.category === "labour") ??
    installService;

  // Feature the best genuine deal in each tire category, plus the storage
  // season: the homepage rail should show something that is actually marked
  // down, and storage is the brand's first revenue line.
  const feature = async (product: ProductRecord) => {
    await tx.update(products).set({ featured: true }).where(eq(products.id, product.id));
    product.featured = true;
  };
  await feature(storageService);
  const byCategory = new Map<string, ProductRecord[]>();
  for (const tire of tireProducts) {
    const list = byCategory.get(tire.category) ?? [];
    list.push(tire);
    byCategory.set(tire.category, list);
  }
  for (const list of byCategory.values()) {
    const best = list
      .slice()
      .sort(
        (a, b) =>
          (b.compareAtCents ?? b.priceCents) - b.priceCents -
            ((a.compareAtCents ?? a.priceCents) - a.priceCents) || b.priceCents - a.priceCents,
      )[0];
    if (best) await feature(best);
  }

  /* ── fitment ─────────────────────────────────────────────────────────── */

  for (const vehicle of input.fitment) {
    const trim = vehicle.trim ?? null;
    const createdAt = daysBefore(400);
    await tx
      .insert(fitmentVehicles)
      .values({ year: vehicle.year, make: vehicle.make, model: vehicle.model, trim, createdAt, updatedAt: createdAt })
      .onConflictDoNothing();
    const [found] = await tx
      .select({ id: fitmentVehicles.id })
      .from(fitmentVehicles)
      .where(
        and(
          eq(fitmentVehicles.year, vehicle.year),
          eq(fitmentVehicles.make, vehicle.make),
          eq(fitmentVehicles.model, vehicle.model),
          trim === null ? isNull(fitmentVehicles.trim) : eq(fitmentVehicles.trim, trim),
        ),
      )
      .orderBy(asc(fitmentVehicles.id))
      .limit(1);
    if (!found) continue;

    for (const size of vehicle.sizes ?? []) {
      await tx.insert(fitmentSizes).values({
        vehicleId: found.id,
        width: size.width,
        aspect: size.aspect,
        rim: size.rim,
        position: size.position ?? "all",
        sizeCode: sizeCodeOf(size.width, size.aspect, size.rim),
        oem: size.position !== "alternate",
        createdAt,
        updatedAt: createdAt,
      });
    }
  }

  /* ── users ───────────────────────────────────────────────────────────── */

  /*
   * Customer accounts take the password from customers.json (the published
   * demo password). Owner and staff NEVER do: they take `privilegedPassword`,
   * or an unusable random secret when that is null. The JSON's own
   * "password" field on a privileged row is ignored on purpose — it is the
   * published one.
   */
  const addUser = async (spec: UserInput & { role: UserRole }, index: number): Promise<SeededUser> => {
    const isPrivileged = spec.role !== "customer";
    const password = isPrivileged
      ? (input.privilegedPassword ?? randomBytes(32).toString("base64url"))
      : (spec.password ?? DEMO_PASSWORD);
    const { passwordHash, passwordSalt } = await hashPassword(password);
    const createdAt = daysBefore(spec.role === "customer" ? 540 - index * 24 : 700);
    const marketingOptIn = spec.role !== "customer" || index % 3 !== 0;
    const row = {
      email: String(spec.email).toLowerCase(),
      name: spec.name,
      passwordHash,
      passwordSalt,
      role: spec.role,
      accountType: spec.accountType ?? "retail",
      phone: spec.phone ?? null,
      city: spec.city ?? "Markham",
      notes: spec.notes ?? null,
      marketingOptIn,
      lastLoginAt: daysBefore(intBetween(0, 45)),
      // Seeded addresses are the demo's own; treat them as proven.
      emailVerifiedAt: createdAt + 15 * MINUTE,
      syncState: "local",
      createdAt,
      updatedAt: createdAt,
    };
    const id = await insertedId(tx.insert(users).values(row).returning({ id: users.id }));
    return {
      id,
      email: row.email,
      name: row.name,
      role: spec.role,
      accountType: row.accountType,
      phone: row.phone,
      city: row.city,
      createdAt,
      marketingOptIn,
      addressId: null,
      vehicles: [],
    };
  };

  // customers.json is authoritative and carries its own roles: it may
  // already contain the owner and the counter staff. Anything it does not
  // supply is filled from the inline lists, never duplicated.
  const userSpecs: (UserInput & { role: UserRole })[] = [];
  const emailsSeen = new Set<string>();
  const addSpec = (spec: UserInput) => {
    const email = String(spec.email).toLowerCase();
    if (emailsSeen.has(email)) return false;
    emailsSeen.add(email);
    userSpecs.push({ ...spec, email, role: spec.role ?? "customer" });
    return true;
  };
  const roleCount = (role: UserRole) => userSpecs.filter((spec) => spec.role === role).length;

  for (const spec of input.customers) addSpec(spec);
  for (const spec of STAFF) {
    const role = spec.role ?? "customer";
    if (roleCount(role) < ROLE_TARGETS[role]) addSpec(spec);
  }
  for (const spec of EXTRA_CUSTOMERS) {
    if (roleCount("customer") >= ROLE_TARGETS.customer) break;
    addSpec({ ...spec, role: "customer" });
  }

  const roleIndex: Record<UserRole, number> = { owner: 0, staff: 0, customer: 0 };
  const allUsers: SeededUser[] = [];
  for (const spec of userSpecs) {
    const index = roleIndex[spec.role] ?? 0;
    roleIndex[spec.role] = index + 1;
    allUsers.push(await addUser(spec, index));
  }

  const customers = allUsers.filter((u) => u.role === "customer");
  const staffUsers = allUsers.filter((u) => u.role !== "customer");
  const owner = staffUsers.find((u) => u.role === "owner") ?? staffUsers[0] ?? allUsers[0];
  if (!owner || customers.length === 0) throw new Error("seed requires at least one staff account and one customer");
  const techs = staffUsers.filter((u) => u.role === "staff");

  // Guarantee the trade audience has at least one member to demo against.
  if (!customers.some((c) => c.accountType === "trade")) {
    const target = customers[customers.length - 1]!;
    await tx
      .update(users)
      .set({ accountType: "trade", notes: "Trade account — net 30, 10% standing discount." })
      .where(eq(users.id, target.id));
    target.accountType = "trade";
  }

  /*
   * CASL evidence behind every marketingOptIn = true. The app's rule is that
   * the flag is the current state and consent_events is the proof, and the
   * two must agree — a seeded opt-in with no event is exactly the record a
   * regulator asks for and the shop cannot produce. `import` is the honest
   * source: these accounts arrived in bulk, not through the sign-up form.
   */
  for (const user of allUsers) {
    if (!user.marketingOptIn) continue;
    await tx.insert(consentEvents).values({
      userId: user.id,
      email: user.email,
      kind: "marketing_email",
      action: "granted",
      source: "import",
      wording: MARKETING_CONSENT_WORDING_V1,
      occurredAt: user.createdAt,
      createdAt: user.createdAt,
      updatedAt: user.createdAt,
    });
  }

  /* ── addresses and vehicles ──────────────────────────────────────────── */

  const PLATE_LETTERS = "BCDFGHJKLMNPRSTVWXYZ";
  const letter = (index: number) => PLATE_LETTERS[index % 20]!;
  const plateFor = (index: number) =>
    `${letter(index)}${letter(index * 7)}${letter(index * 3)}` + ` ${String(1000 + ((index * 431) % 8999)).slice(0, 4)}`;

  for (const [index, customer] of customers.entries()) {
    // Built in the SQLite seed's property order: each draw lands where it did.
    const address = {
      userId: customer.id,
      label: "Home",
      line1: `${intBetween(2, 289)} ${STREETS[index % STREETS.length]}`,
      line2: chance(0.2) ? `Unit ${intBetween(2, 40)}` : null,
      city: customer.city,
      province: "ON",
      postalCode: `L${intBetween(3, 6)}${letter(index)} ${intBetween(1, 9)}${letter(index * 5)}${intBetween(1, 9)}`,
      country: "CA",
      phone: customer.phone,
      isDefault: true,
      createdAt: customer.createdAt,
      updatedAt: customer.createdAt,
    };
    customer.addressId = await insertedId(tx.insert(addresses).values(address).returning({ id: addresses.id }));

    const vehicleCount = index < 3 ? 2 : 1;
    for (let v = 0; v < vehicleCount; v += 1) {
      const spec = VEHICLE_POOL[(index * 2 + v) % VEHICLE_POOL.length]!;
      const id = await insertedId(
        tx
          .insert(vehicles)
          .values({
            userId: customer.id,
            year: spec.year,
            make: spec.make,
            model: spec.model,
            trim: spec.trim,
            plate: plateFor(index * 2 + v),
            nickname: NICKNAMES[(index + v) % NICKNAMES.length] ?? null,
            sizeCode: spec.sizeCode,
            isDefault: v === 0,
            createdAt: customer.createdAt,
            updatedAt: customer.createdAt,
          })
          .returning({ id: vehicles.id }),
      );
      customer.vehicles.push({ id, ...spec });
    }
  }

  /* ── promotions ──────────────────────────────────────────────────────── */

  type RuleSpec = {
    ruleType: "target" | "condition" | "benefit";
    tier?: number;
    sortOrder?: number;
    scope?: string;
    selectorKind?: string;
    selectorValue?: string | string[] | null;
    comparator?: string;
    minQty?: number;
    maxQty?: number;
    minSubtotalCents?: number;
    buyQty?: number;
    benefitKind?: string;
    percentBps?: number;
    amountCents?: number;
    fixedPriceCents?: number;
    getQty?: number;
    freeSku?: string;
    applyTo?: string;
    maxDiscountCents?: number;
    notes?: string;
  };
  type CouponSpec = {
    code: string;
    usageLimit?: number;
    perCustomerLimit?: number;
    active?: boolean;
    startsAt?: number;
    endsAt?: number;
    restrictedToUserId?: number | null;
    note?: string;
  };
  type PromotionSpec = {
    slug: string;
    name: string;
    description?: string;
    type: string;
    requiresCode?: boolean;
    stackable?: boolean;
    exclusive?: boolean;
    priority?: number;
    startsAt?: number;
    endsAt?: number;
    status?: string;
    audience?: string;
    usageLimit?: number;
    perCustomerLimit?: number;
    badgeLabel?: string;
    termsText?: string;
    rules?: RuleSpec[];
    coupons?: CouponSpec[];
  };

  const promoCreatedAt = daysBefore(220);
  const addPromotion = async (spec: PromotionSpec): Promise<number> => {
    const id = await insertedId(
      tx
        .insert(promotions)
        .values({
          slug: spec.slug,
          name: spec.name,
          description: spec.description ?? null,
          type: spec.type,
          requiresCode: Boolean(spec.requiresCode),
          stackable: spec.stackable ?? true,
          exclusive: Boolean(spec.exclusive),
          priority: spec.priority ?? 100,
          startsAt: spec.startsAt ?? null,
          endsAt: spec.endsAt ?? null,
          status: spec.status ?? "active",
          audience: spec.audience ?? "all",
          usageLimit: spec.usageLimit ?? null,
          perCustomerLimit: spec.perCustomerLimit ?? null,
          usageCount: 0,
          badgeLabel: spec.badgeLabel ?? null,
          termsText: spec.termsText ?? null,
          createdAt: promoCreatedAt,
          updatedAt: promoCreatedAt,
        })
        .returning({ id: promotions.id }),
    );

    // The rule's own sortOrder field is ignored, as it always was: position wins.
    for (const [index, rule] of (spec.rules ?? []).entries()) {
      await tx.insert(promotionRules).values({
        promotionId: id,
        ruleType: rule.ruleType,
        tier: rule.tier ?? 0,
        sortOrder: index,
        scope: rule.scope ?? null,
        selectorKind: rule.selectorKind ?? null,
        selectorValue: Array.isArray(rule.selectorValue) ? JSON.stringify(rule.selectorValue) : (rule.selectorValue ?? null),
        comparator: rule.comparator ?? (Array.isArray(rule.selectorValue) ? "in" : "eq"),
        minQty: rule.minQty ?? null,
        maxQty: rule.maxQty ?? null,
        minSubtotalCents: rule.minSubtotalCents ?? null,
        buyQty: rule.buyQty ?? null,
        benefitKind: rule.benefitKind ?? null,
        percentBps: rule.percentBps ?? null,
        amountCents: rule.amountCents ?? null,
        fixedPriceCents: rule.fixedPriceCents ?? null,
        getQty: rule.getQty ?? null,
        freeSku: rule.freeSku ?? null,
        applyTo: rule.applyTo ?? "each",
        maxDiscountCents: rule.maxDiscountCents ?? null,
        notes: rule.notes ?? null,
        createdAt: promoCreatedAt,
        updatedAt: promoCreatedAt,
      });
    }

    for (const coupon of spec.coupons ?? []) {
      await tx.insert(coupons).values({
        code: coupon.code.toUpperCase(),
        promotionId: id,
        usageLimit: coupon.usageLimit ?? null,
        perCustomerLimit: coupon.perCustomerLimit ?? null,
        usageCount: 0,
        active: coupon.active ?? true,
        startsAt: coupon.startsAt ?? null,
        endsAt: coupon.endsAt ?? null,
        restrictedToUserId: coupon.restrictedToUserId ?? null,
        note: coupon.note ?? null,
        createdAt: promoCreatedAt,
        updatedAt: promoCreatedAt,
      });
    }
    return id;
  };

  const houseBrand = input.brands.find((b) => b.house) ?? input.brands[0] ?? null;
  const houseBrandSlug = houseBrand?.id ?? "torch";
  const houseBrandName = houseBrand?.name ?? "house brand";

  // Ten promotions, one per popular retail mechanic, with live, scheduled
  // and expired windows so the admin list has something to sort.
  const promo = {
    tradeStanding: await addPromotion({
      slug: "trade-account-standing",
      name: "Trade account — 10% off everything",
      description: "Standing discount for registered trade accounts. Applies before any public offer.",
      type: "percent_off",
      audience: "trade",
      priority: 10,
      stackable: false, // combines with nothing that follows it
      badgeLabel: "TRADE 10%",
      termsText: "Registered trade accounts only. Net 30 terms.",
      rules: [
        { ruleType: "target", scope: "order", selectorKind: "any", selectorValue: null },
        { ruleType: "benefit", benefitKind: "percent", percentBps: 1000, applyTo: "order" },
      ],
    }),

    winterBundle: await addPromotion({
      slug: "winter-set-plus-install-899",
      name: "Winter set + install — $899",
      description: "Four winter tires mounted, balanced and torqued, at one set price.",
      type: "bundle",
      exclusive: true, // a set price cannot be stacked with anything
      priority: 20,
      startsAt: daysBefore(30),
      endsAt: daysAfter(120),
      badgeLabel: "SET PRICE",
      termsText: "225/65R17 and smaller. Eco fees and HST extra.",
      rules: [
        { ruleType: "target", scope: "category", selectorKind: "category", selectorValue: "winter", minQty: 4, sortOrder: 0 },
        { ruleType: "target", scope: "product", selectorKind: "sku", selectorValue: installService.sku, minQty: 4, sortOrder: 1 },
        { ruleType: "condition", minQty: 4, notes: "Four matching winter tires." },
        { ruleType: "benefit", benefitKind: "fixed_price", fixedPriceCents: 89900, applyTo: "order" },
      ],
    }),

    storageBundle: await addPromotion({
      slug: "tires-plus-storage-season",
      name: "Buy a set, first storage season free",
      description: "Four tires and a season of storage. We rack the set you are not running.",
      type: "bundle",
      priority: 30,
      startsAt: daysBefore(60),
      endsAt: daysAfter(90),
      badgeLabel: "FREE SEASON",
      termsText: "One season per vehicle. Storage runs to the seasonal changeover date.",
      rules: [
        { ruleType: "target", scope: "kind", selectorKind: "kind", selectorValue: "tire", minQty: 4, sortOrder: 0 },
        { ruleType: "target", scope: "product", selectorKind: "sku", selectorValue: storageService.sku, sortOrder: 1 },
        { ruleType: "condition", minQty: 4 },
        { ruleType: "benefit", benefitKind: "free_service", freeSku: storageService.sku, getQty: 1, applyTo: "each" },
      ],
    }),

    fourTireTier: await addPromotion({
      slug: "set-of-four-savings",
      name: "Buy 4 tires, save",
      description: "The set discount. $80 off a set of four, $150 off six or more.",
      type: "quantity_tier",
      priority: 40,
      badgeLabel: "SAVE $80 ON 4",
      termsText: "Applies to any four matching or mixed tires in one order.",
      rules: [
        { ruleType: "target", tier: 1, scope: "kind", selectorKind: "kind", selectorValue: "tire" },
        { ruleType: "condition", tier: 1, minQty: 4, maxQty: 5 },
        { ruleType: "benefit", tier: 1, benefitKind: "amount", amountCents: 8000, applyTo: "order" },
        { ruleType: "target", tier: 2, scope: "kind", selectorKind: "kind", selectorValue: "tire" },
        { ruleType: "condition", tier: 2, minQty: 6 },
        { ruleType: "benefit", tier: 2, benefitKind: "amount", amountCents: 15000, applyTo: "order" },
      ],
    }),

    secondTireHalf: await addPromotion({
      slug: "second-tire-half-price",
      name: "Second tire 50% off",
      description: "Buy one at full price, the second is half. Pairs only, cheapest tire discounted.",
      type: "bogo",
      requiresCode: true,
      priority: 50,
      startsAt: daysBefore(14),
      endsAt: daysAfter(21),
      badgeLabel: "2ND AT 50%",
      usageLimit: 500,
      perCustomerLimit: 2,
      termsText: "Discount applies to the lower-priced tire.",
      rules: [
        { ruleType: "target", scope: "kind", selectorKind: "kind", selectorValue: "tire" },
        { ruleType: "condition", buyQty: 1, minQty: 2 },
        { ruleType: "benefit", benefitKind: "percent", percentBps: 5000, getQty: 1, applyTo: "cheapest" },
      ],
      coupons: [{ code: "PAIRUP", usageLimit: 500, perCustomerLimit: 2, note: "Public pair offer." }],
    }),

    buyThreeGetFour: await addPromotion({
      slug: "winter-buy-3-get-4th-free",
      name: "Buy 3 winter tires, get the 4th free",
      description: "The pre-season winter push. Scheduled to open with the first frost warning.",
      type: "bogo",
      priority: 45,
      // Scheduled, not yet live.
      startsAt: daysAfter(28),
      endsAt: daysAfter(72),
      badgeLabel: "4TH FREE",
      termsText: "Winter tires only. Free tire is the lowest-priced of the four.",
      rules: [
        { ruleType: "target", scope: "category", selectorKind: "category", selectorValue: "winter" },
        { ruleType: "condition", buyQty: 3, minQty: 4 },
        { ruleType: "benefit", benefitKind: "free", getQty: 1, applyTo: "cheapest" },
      ],
    }),

    spendFreeInstall: await addPromotion({
      slug: "spend-600-free-install",
      name: "Spend $600, installation is on us",
      description: "Threshold reward. Mount and balance waived on orders over $600 before tax.",
      type: "threshold_reward",
      priority: 60,
      badgeLabel: "FREE INSTALL",
      termsText: "Pre-tax subtotal. Up to four tires.",
      rules: [
        { ruleType: "target", scope: "order", selectorKind: "any", selectorValue: null },
        { ruleType: "condition", minSubtotalCents: 60000 },
        {
          ruleType: "benefit",
          benefitKind: "free_service",
          freeSku: installService.sku,
          getQty: 4,
          applyTo: "each",
          maxDiscountCents: installService.priceCents * 4,
        },
      ],
    }),

    houseBrandPercent: await addPromotion({
      slug: "house-brand-15-off",
      name: `15% off ${houseBrandName} tires`,
      description: "Brand-scoped percentage off the house programme.",
      type: "percent_off",
      requiresCode: true,
      priority: 55,
      startsAt: daysBefore(45),
      endsAt: daysAfter(45),
      badgeLabel: "15% OFF",
      usageLimit: 200,
      perCustomerLimit: 1,
      termsText: "One use per customer. Cannot be combined with a set price.",
      rules: [
        { ruleType: "target", scope: "brand", selectorKind: "brand", selectorValue: houseBrandSlug },
        { ruleType: "benefit", benefitKind: "percent", percentBps: 1500, applyTo: "each", maxDiscountCents: 20000 },
      ],
      coupons: [{ code: "TORCH15", usageLimit: 200, perCustomerLimit: 1, note: "Email list offer." }],
    }),

    firstOrder: await addPromotion({
      slug: "first-order-25-off",
      name: "$25 off your first order",
      description: "New-customer offer. Applies once, to the order total.",
      type: "amount_off",
      requiresCode: true,
      audience: "first_order",
      priority: 70,
      badgeLabel: "NEW — $25 OFF",
      perCustomerLimit: 1,
      termsText: "First order only. Minimum $150 before tax.",
      rules: [
        { ruleType: "target", scope: "order", selectorKind: "any", selectorValue: null },
        { ruleType: "condition", minSubtotalCents: 15000 },
        { ruleType: "benefit", benefitKind: "amount", amountCents: 2500, applyTo: "order" },
      ],
      coupons: [
        { code: "WELCOME25", perCustomerLimit: 1, note: "Public new-customer code." },
        {
          code: "MAKEITRIGHT",
          perCustomerLimit: 1,
          restrictedToUserId: customers[1]?.id ?? null,
          note: "Service recovery — one customer only.",
        },
      ],
    }),

    springChangeover: await addPromotion({
      slug: "spring-changeover-20-off",
      name: "$20 off spring changeover",
      description: "Ran through the April swap season. Kept for reporting.",
      type: "amount_off",
      requiresCode: true,
      priority: 80,
      status: "archived",
      startsAt: daysBefore(160),
      endsAt: daysBefore(120), // expired
      badgeLabel: "SPRING",
      termsText: "Changeover appointments booked online.",
      rules: [
        { ruleType: "target", scope: "product", selectorKind: "sku", selectorValue: changeoverService.sku },
        { ruleType: "benefit", benefitKind: "amount", amountCents: 2000, applyTo: "each" },
      ],
      coupons: [{ code: "SPRING20", active: false, endsAt: daysBefore(120), note: "Expired with the promotion." }],
    }),
  };

  /* ── orders ──────────────────────────────────────────────────────────── */

  const ORDER_COUNT = 40;
  const SPAN_DAYS = 176;

  // Repeat-buyer shape: the owner dashboard needs "who ordered, how often" to
  // show something, so the distribution is deliberately uneven.
  const REPEAT_COUNTS = [6, 5, 5, 4, 4, 3, 3, 3, 2, 2];
  const ownerSlots: (SeededUser | null)[] = [];
  customers.forEach((customer, index) => {
    const times = REPEAT_COUNTS[index % REPEAT_COUNTS.length]!;
    for (let i = 0; i < times; i += 1) ownerSlots.push(customer);
  });
  while (ownerSlots.length > ORDER_COUNT - 3) ownerSlots.pop();
  for (let i = 0; i < 3; i += 1) ownerSlots.push(null); // guest checkouts
  const orderOwners = shuffled(ownerSlots);

  // A real shop sells the same dozen fitments over and over. Weighting the
  // basket toward a core set is what makes the owner dashboard's top-seller
  // ranking mean anything against a 150-SKU catalogue.
  const coreTires = shuffled(tireProducts).slice(0, 12);
  const pickTire = () => (chance(0.75) ? pick(coreTires) : pick(tireProducts));

  /**
   * Order status by position from the newest order (index 0 = newest), then
   * a handful of named exceptions among the older ones. Fixed rather than
   * random so every status the admin can filter on actually exists.
   */
  const RECENT_STATUSES: OrderStatus[] = [
    "pending",
    "paid",
    "in_service",
    "scheduled",
    "paid",
    "scheduled",
    "in_service",
    "fulfilled",
    "scheduled",
    "fulfilled",
  ];
  const OLDER_STATUS_EXCEPTIONS: Record<number, OrderStatus> = {
    3: "cancelled",
    9: "refunded",
    16: "cancelled",
    22: "refunded",
    27: "scheduled",
  };

  /**
   * Where the MONEY stands for each work status. Every one of these orders
   * that got past `pending` was paid by card at the time, so the ones in
   * flight are `paid`; a pending order has taken nothing; a cancelled one was
   * cancelled before payment (it has no paidAt); a refunded one gave the lot
   * back, and carries a refunds row for it below.
   */
  const PAYMENT_STATUS_FOR: Record<OrderStatus, PaymentStatus> = {
    pending: "unpaid",
    paid: "paid",
    scheduled: "paid",
    in_service: "paid",
    fulfilled: "paid",
    cancelled: "unpaid",
    refunded: "refunded",
  };

  const paymentMethods = ["visa", "mastercard", "amex", "interac"];
  const orderList: SeededOrder[] = [];
  /** Every tire sale, collected for the inventory ledger. */
  const tireSales: {
    product: ProductRecord;
    qty: number;
    orderId: number;
    reference: string;
    status: OrderStatus;
    occurredAt: number;
  }[] = [];
  const refundedOrders: { id: number; totalCents: number; at: number; restocked: boolean }[] = [];

  for (let index = 0; index < orderOwners.length; index += 1) {
    const customer = orderOwners[index] ?? null;
    const dayOffset = SPAN_DAYS - Math.round((index * (SPAN_DAYS - 2)) / (orderOwners.length - 1));
    const placedAt = daysBefore(dayOffset, intBetween(9, 17) * HOUR + intBetween(0, 59) * MINUTE);
    const reference = nextOrderReference();

    // Basket shape.
    const roll = rng();
    let tireQty = 4;
    let includeStorage = false;
    let includeInstall = true;
    let fulfilment: "install" | "pickup" | "storage" = "install";
    if (roll < 0.08) {
      // Storage / changeover only — no tires bought.
      tireQty = 0;
      includeInstall = false;
      includeStorage = true;
      fulfilment = "storage";
    } else if (roll < 0.16) {
      tireQty = 2;
    } else if (roll < 0.22) {
      tireQty = 6;
    } else if (roll < 0.42) {
      includeStorage = true;
    }
    if (tireQty > 0 && chance(0.07)) {
      includeInstall = false;
      fulfilment = "pickup";
    }

    const tire = tireQty > 0 ? pickTire() : null;
    const lines: Line[] = [];
    const addLine = (product: ProductRecord, qty: number, unitCostCents: number | null) =>
      lines.push({
        product,
        qty,
        unitPriceCents: product.priceCents,
        unitCostCents,
        lineSubtotalCents: qty * product.priceCents,
        lineDiscountCents: 0,
        lineTotalCents: 0,
      });

    if (tire) addLine(tire, tireQty, tire.costCents);
    if (includeInstall && tireQty > 0) addLine(installService, tireQty, null);
    if (includeStorage) addLine(storageService, 1, null);
    if (tireQty === 0 && !includeStorage) addLine(changeoverService, 4, null);

    const subtotalCents = lines.reduce((total, line) => total + line.lineSubtotalCents, 0);

    // Discounts, drawn from the same promotions the engine will evaluate.
    const discounts: Discount[] = [];
    const tireLine = lines.find((line) => line.product.kind === "tire");

    if (customer?.accountType === "trade") {
      discounts.push({
        promotionId: promo.tradeStanding,
        code: null,
        label: "Trade account — 10%",
        amountCents: percentOfBps(subtotalCents, 1000),
        scope: "order",
        sku: null,
      });
    } else {
      if (tireQty >= 6) {
        discounts.push({
          promotionId: promo.fourTireTier,
          code: null,
          label: "Set of six — save $150",
          amountCents: 15000,
          scope: "order",
          sku: null,
        });
      } else if (tireQty >= 4) {
        discounts.push({
          promotionId: promo.fourTireTier,
          code: null,
          label: "Set of four — save $80",
          amountCents: 8000,
          scope: "order",
          sku: null,
        });
      }

      // Roughly a quarter of orders also used a code.
      if (tireLine && tireLine.product.brandSlug === houseBrandSlug && chance(0.22)) {
        const amount = Math.min(percentOfBps(tireLine.lineSubtotalCents, 1500), 20000);
        tireLine.lineDiscountCents += amount;
        discounts.push({
          promotionId: promo.houseBrandPercent,
          code: "TORCH15",
          label: "TORCH15 — 15% off house brand",
          amountCents: amount,
          scope: "line",
          sku: tireLine.product.sku,
        });
      } else if (chance(0.12) && subtotalCents >= 15000) {
        discounts.push({
          promotionId: promo.firstOrder,
          code: "WELCOME25",
          label: "WELCOME25 — $25 off first order",
          amountCents: 2500,
          scope: "order",
          sku: null,
        });
      }
    }

    // Never let a demo order price out below zero.
    const discountTotalCents = Math.min(
      discounts.reduce((total, d) => total + d.amountCents, 0),
      subtotalCents,
    );

    for (const line of lines) line.lineTotalCents = line.lineSubtotalCents - line.lineDiscountCents;

    const ecoFeeCents = tireQty * ECO_FEE_CENTS_PER_TIRE;
    const installLine = lines.find((line) => line.product.category === "install");
    const installationCents = installLine ? installLine.lineTotalCents : 0;
    const taxableCents = subtotalCents - discountTotalCents + ecoFeeCents;
    const taxCents = taxOn(taxableCents);
    const totalCents = taxableCents + taxCents;

    // Status follows age: recent orders are still in flight, old ones are done.
    const fromNewest = orderOwners.length - 1 - index;
    const status: OrderStatus = RECENT_STATUSES[fromNewest] ?? OLDER_STATUS_EXCEPTIONS[index] ?? "fulfilled";

    const cancelled = status === "cancelled";
    const paidAt = cancelled || status === "pending" ? null : placedAt + intBetween(1, 20) * MINUTE;
    const fulfilledAt =
      status === "fulfilled" || status === "refunded"
        ? placedAt + intBetween(1, 6) * DAY + intBetween(1, 7) * HOUR
        : null;

    const vehicle = customer?.vehicles[0] ?? null;
    const paymentStatus = PAYMENT_STATUS_FOR[status];
    // Built in the SQLite seed's property order: each draw lands where it did.
    const order = {
      reference,
      userId: customer?.id ?? null,
      email: customer?.email ?? `guest${index}@example.com`,
      name: customer?.name ?? pick(["Chris Vandermeer", "Aisha Bello", "Grant Fyfe"]),
      phone: customer?.phone ?? "416-555-0" + String(600 + index).slice(0, 3),
      status,
      fulfilment,
      vehicleId: vehicle?.id ?? null,
      addressId: customer?.addressId ?? null,
      subtotalCents,
      discountTotalCents,
      ecoFeeCents,
      installationCents,
      taxCents,
      totalCents,
      currency: "CAD",
      paymentMethod: paidAt ? pick(paymentMethods) : null,
      paymentLast4: paidAt ? String(1000 + intBetween(0, 8999)).slice(0, 4) : null,
      paymentStatus,
      refundedCents: paymentStatus === "refunded" ? totalCents : 0,
      notes: chance(0.15)
        ? pick([
            "Customer will drop the vehicle the night before.",
            "TPMS sensors checked, all four reading.",
            "Asked for the old set back in the trunk.",
            "Wheel lock key is in the glovebox.",
          ])
        : null,
      placedAt,
      paidAt,
      fulfilledAt,
      cancelledAt: cancelled ? placedAt + intBetween(2, 48) * HOUR : null,
      syncState: "local",
      createdAt: placedAt,
      updatedAt: fulfilledAt ?? paidAt ?? placedAt,
    };
    const orderId = await insertedId(tx.insert(orders).values(order).returning({ id: orders.id }));

    for (const line of lines) {
      await tx.insert(orderLines).values({
        orderId,
        productId: line.product.id,
        sku: line.product.sku,
        name: line.product.name,
        kind: line.product.kind,
        category: line.product.category,
        brandSlug: line.product.brandSlug,
        sizeCode: line.product.sizeCode,
        loadIndex: line.product.loadIndex,
        speedRating: line.product.speedRating,
        qty: line.qty,
        unitPriceCents: line.unitPriceCents,
        lineSubtotalCents: line.lineSubtotalCents,
        lineDiscountCents: line.lineDiscountCents,
        lineTotalCents: line.lineTotalCents,
        unitCostCents: line.unitCostCents,
        createdAt: placedAt,
        updatedAt: placedAt,
      });

      if (line.product.kind === "tire" && !cancelled) {
        tireSales.push({
          product: line.product,
          qty: line.qty,
          orderId,
          reference,
          status,
          occurredAt: fulfilledAt ?? paidAt ?? placedAt,
        });
      }
    }

    for (const discount of discounts) {
      await tx.insert(orderDiscounts).values({ orderId, ...discount, createdAt: placedAt, updatedAt: placedAt });
    }

    /* A "paid" order needs the payment behind it, or the owner cannot refund it
       and the books do not reconcile: the money was taken at the counter. No
       random draw here, so every order after this one seeds exactly as before. */
    if (paidAt != null) {
      await tx.insert(payments).values({
        provider: "in_store",
        reference: `seed_${reference}`,
        orderId,
        amountCents: totalCents,
        currency: "CAD",
        state: paymentStatus === "refunded" ? "refunded" : "captured",
        authorisedAt: paidAt,
        capturedAt: paidAt,
        createdAt: paidAt,
        updatedAt: paidAt,
      });
    }

    if (status === "refunded") {
      // Same moment the inventory ledger below puts the set back on the rack.
      refundedOrders.push({ id: orderId, totalCents, at: (fulfilledAt ?? paidAt ?? placedAt) + 5 * DAY, restocked: tireQty > 0 });
    }

    orderList.push({ id: orderId, reference, customer, placedAt, status, totalCents, discounts, includeStorage });
  }

  /*
   * One refunds row per refunded order. orders.refundedCents is the running
   * total and must equal the sum of these; a "refunded" label with nothing
   * behind it is what the old seed shipped, and what the accountant cannot
   * reconcile. Refund authority is the owner's alone, so the owner records them.
   */
  for (const refund of refundedOrders) {
    await tx.insert(refunds).values({
      orderId: refund.id,
      amountCents: refund.totalCents,
      method: "card",
      reason: refund.restocked ? "Set returned unfitted. Refunded in full." : "Refunded in full.",
      recordedBy: owner.id,
      restocked: refund.restocked,
      createdAt: refund.at,
      updatedAt: refund.at,
    });
  }

  /* ── promotion redemptions and usage counters ────────────────────────── */

  const couponByCode = new Map(
    (await tx.select({ id: coupons.id, code: coupons.code }).from(coupons)).map((row) => [row.code, row.id]),
  );

  for (const order of orderList) {
    if (order.status === "cancelled") continue;
    for (const discount of order.discounts) {
      await tx.insert(promotionRedemptions).values({
        promotionId: discount.promotionId,
        couponId: discount.code ? (couponByCode.get(discount.code) ?? null) : null,
        orderId: order.id,
        userId: order.customer?.id ?? null,
        code: discount.code,
        amountCents: discount.amountCents,
        redeemedAt: order.placedAt,
        createdAt: order.placedAt,
        updatedAt: order.placedAt,
      });
    }
  }

  // Keep the denormalised counters honest with the ledger above.
  await tx.execute(sql`
    update promotions set usage_count = (
      select count(*) from promotion_redemptions r where r.promotion_id = promotions.id
    )
  `);
  await tx.execute(sql`
    update coupons set usage_count = (
      select count(*) from promotion_redemptions r where r.coupon_id = coupons.id
    )
  `);

  /* ── storage contracts ───────────────────────────────────────────────── */

  // Ontario seasons: winter rubber goes on in November and comes off in
  // April, so in September the racks hold winter sets waiting to go back on.
  const SPRING_INTAKE = daysBefore(147); // mid-April
  const AUTUMN_RELEASE = daysAfter(63); // mid-November
  const LAST_AUTUMN_INTAKE = daysBefore(302);
  const LAST_SPRING_RELEASE = daysBefore(150);

  const storageOrders = orderList.filter((o) => o.includeStorage && o.status !== "cancelled");
  const storageList: { id: number; status: StorageStatus }[] = [];
  const baysUsed = new Set<string>();
  const nextBay = (index: number) => {
    let bay: string;
    let attempt = 0;
    do {
      const block = "ABC"[(index + attempt) % 3];
      const rack = String(1 + ((index * 3 + attempt) % 20)).padStart(2, "0");
      const shelf = String(1 + ((index + attempt * 2) % 4)).padStart(2, "0");
      bay = `${block}-${rack}-${shelf}`;
      attempt += 1;
    } while (baysUsed.has(bay) && attempt < 300);
    baysUsed.add(bay);
    return bay;
  };

  const STORAGE_PLAN: StorageStatus[] = [
    ...Array.from({ length: 8 }, () => "active" as const),
    "ready_for_swap",
    "ready_for_swap",
    "completed",
    "awaiting_dropoff",
  ];

  let highestStorageNumber = 0;
  for (const [index, status] of STORAGE_PLAN.entries()) {
    const customer = customers[index % customers.length]!;
    const vehicle = customer.vehicles[index % customer.vehicles.length] ?? null;
    const linkedOrder = storageOrders[index % Math.max(storageOrders.length, 1)] ?? null;

    let startsAt = SPRING_INTAKE + index * DAY;
    let endsAt = AUTUMN_RELEASE;
    let season = "winter";
    let reminderSentAt: number | null = null;

    if (status === "completed") {
      startsAt = LAST_AUTUMN_INTAKE;
      endsAt = LAST_SPRING_RELEASE;
      season = "summer";
    } else if (status === "ready_for_swap") {
      endsAt = daysAfter(12 + index);
      reminderSentAt = daysBefore(3);
    } else if (status === "awaiting_dropoff") {
      startsAt = daysAfter(52);
      endsAt = daysAfter(52 + 182);
      season = "summer";
    }

    // The numbering the SQLite seed used; storage_reference_seq is moved past it below.
    const referenceNumber = 20 + index * 3;
    highestStorageNumber = Math.max(highestStorageNumber, referenceNumber);
    const tireCount = 4;
    // Built in the SQLite seed's property order: each draw lands where it did.
    const contract = {
      reference: storageReference(referenceNumber, new Date(startsAt).getUTCFullYear()),
      userId: customer.id,
      vehicleId: vehicle?.id ?? null,
      orderId: linkedOrder?.id ?? null,
      bay: nextBay(index),
      season,
      tireCount,
      tireDescription: `${vehicle?.sizeCode ?? "225/65R17"} ${season} set on ${chance(0.5) ? "steel" : "alloy"} wheels`,
      sizeCode: vehicle?.sizeCode ?? "225/65R17",
      treadDepths: JSON.stringify(Array.from({ length: tireCount }, () => intBetween(6, 11))),
      startsAt,
      endsAt,
      status,
      priceCents: storageService.priceCents,
      autoRenew: index % 3 === 0,
      reminderSentAt,
      notes: index === 0 ? "Customer prefers a Saturday swap." : null,
      createdAt: startsAt,
      updatedAt: reminderSentAt ?? startsAt,
    };
    const id = await insertedId(tx.insert(storageContracts).values(contract).returning({ id: storageContracts.id }));
    storageList.push({ id, status });
  }

  /* ── appointments ────────────────────────────────────────────────────── */

  // Bay + start time is unique, so slots come off a fixed grid: four bays,
  // hourly from 08:00 to 16:00 local.
  const slotTaken = new Set<string>();
  const takeSlot = (dayOffsetFromBase: number, preferredHour: number) => {
    for (let hourStep = 0; hourStep < 9; hourStep += 1) {
      const hour = 8 + ((preferredHour - 8 + hourStep + 9) % 9);
      for (let bay = 1; bay <= 4; bay += 1) {
        // BASE_TS is 09:00 local, so a local hour H is (H - 9) hours from it.
        const startsAt = daysAfter(dayOffsetFromBase, (hour - 9) * HOUR);
        const key = `${bay}:${startsAt}`;
        if (!slotTaken.has(key)) {
          slotTaken.add(key);
          return { bay, startsAt };
        }
      }
    }
    return null;
  };

  const APPOINTMENT_PLAN: { dayOffset: number; type: AppointmentType; status: AppointmentStatus }[] = [
    { dayOffset: -142, type: "changeover", status: "completed" },
    { dayOffset: -141, type: "changeover", status: "completed" },
    { dayOffset: -140, type: "storage_dropoff", status: "completed" },
    { dayOffset: -96, type: "install", status: "completed" },
    { dayOffset: -63, type: "install", status: "completed" },
    { dayOffset: -40, type: "repair", status: "completed" },
    { dayOffset: -21, type: "install", status: "completed" },
    { dayOffset: -9, type: "inspection", status: "no_show" },
    { dayOffset: -2, type: "install", status: "completed" },
    { dayOffset: 0, type: "install", status: "in_service" },
    { dayOffset: 1, type: "changeover", status: "confirmed" },
    { dayOffset: 3, type: "install", status: "confirmed" },
    { dayOffset: 6, type: "storage_pickup", status: "booked" },
    { dayOffset: 11, type: "changeover", status: "booked" },
    { dayOffset: 18, type: "install", status: "booked" },
  ];

  const DURATIONS: Record<AppointmentType, number> = {
    install: 60,
    changeover: 45,
    storage_dropoff: 30,
    storage_pickup: 30,
    repair: 45,
    inspection: 30,
  };

  let highestAppointmentNumber = 0;
  for (const [index, plan] of APPOINTMENT_PLAN.entries()) {
    const customer = customers[index % customers.length]!;
    const vehicle = customer.vehicles[index % customer.vehicles.length] ?? null;
    const slot = takeSlot(plan.dayOffset, 8 + (index % 8));
    if (!slot) continue;

    const durationMinutes = DURATIONS[plan.type];
    const linkedStorage =
      plan.type.startsWith("storage") || plan.type === "changeover"
        ? (storageList[index % storageList.length] ?? null)
        : null;
    const linkedOrder = plan.type === "install" ? (orderList[(index * 5) % orderList.length] ?? null) : null;
    const serviceProduct =
      plan.type === "install" ? installService : plan.type.startsWith("storage") ? storageService : changeoverService;

    const startsAt = slot.startsAt;
    const referenceNumber = 400 + index * 11;
    highestAppointmentNumber = Math.max(highestAppointmentNumber, referenceNumber);

    // Built in the SQLite seed's property order: each draw lands where it did.
    const appointment = {
      reference: appointmentReference(referenceNumber, new Date(startsAt).getUTCFullYear()),
      userId: customer.id,
      vehicleId: vehicle?.id ?? null,
      orderId: linkedOrder?.id ?? null,
      storageContractId: linkedStorage?.id ?? null,
      serviceProductId: serviceProduct.id,
      type: plan.type,
      bay: slot.bay,
      startsAt,
      endsAt: startsAt + durationMinutes * MINUTE,
      durationMinutes,
      status: plan.status,
      customerNote: chance(0.3)
        ? pick(["Running about ten minutes late.", "Please check the spare while it is up.", "Slow leak in the right rear."])
        : null,
      techNote:
        plan.status === "completed"
          ? pick([
              "Balanced, all four under 8 g. Torqued to 108 Nm.",
              "Front pair at 5/32 — flagged for next season.",
              "TPMS relearn done, all four reporting.",
            ])
          : plan.status === "no_show"
            ? "Called twice, no answer. Slot released."
            : null,
      assignedTo: techs[index % Math.max(techs.length, 1)]?.id ?? null,
      createdAt: startsAt - intBetween(2, 20) * DAY,
      updatedAt: startsAt,
    };
    await tx.insert(appointments).values(appointment);
  }

  /*
   * Checkout numbers new appointments and storage contracts from these
   * sequences. Left at 1, the first real booking would be APT-2026-0001 —
   * harmless — but a later one would collide with a seeded reference and fail
   * on the unique index at the last step of checkout. Move both past the
   * highest seeded number.
   */
  if (highestAppointmentNumber > 0) {
    await tx.execute(sql`select setval('appointment_reference_seq', ${highestAppointmentNumber}::bigint, true)`);
  }
  if (highestStorageNumber > 0) {
    await tx.execute(sql`select setval('storage_reference_seq', ${highestStorageNumber}::bigint, true)`);
  }

  /* ── inventory ledger ────────────────────────────────────────────────── */

  type Movement = {
    product: ProductRecord;
    delta: number;
    reason: "receive" | "sale" | "return" | "adjustment" | "damage";
    occurredAt: number;
    orderId: number | null;
    reference: string | null;
    userId: number | null;
    unitCostCents: number | null;
    note: string | null;
  };
  const movements: Movement[] = [];

  for (const sale of tireSales) {
    movements.push({
      product: sale.product,
      delta: -sale.qty,
      reason: "sale",
      occurredAt: sale.occurredAt,
      orderId: sale.orderId,
      reference: sale.reference,
      userId: null,
      unitCostCents: sale.product.costCents,
      note: null,
    });

    // A refund puts the set back on the rack, so the ledger has to say so.
    if (sale.status === "refunded") {
      movements.push({
        product: sale.product,
        delta: sale.qty,
        reason: "return",
        occurredAt: sale.occurredAt + 5 * DAY,
        orderId: sale.orderId,
        reference: sale.reference,
        userId: owner.id,
        unitCostCents: sale.product.costCents,
        note: "Order refunded, set returned to stock.",
      });
    }
  }

  // Mid-season restocks on the first three tires, and a few corrections.
  tireProducts.slice(0, 3).forEach((product, index) => {
    for (const dayOffset of [130, 62]) {
      movements.push({
        product,
        delta: 8 + index * 2,
        reason: "receive",
        occurredAt: daysBefore(dayOffset, 10 * HOUR),
        orderId: null,
        reference: `PO-2026-${String(120 + index * 4 + dayOffset).slice(0, 4)}`,
        userId: techs[0]?.id ?? owner.id,
        unitCostCents: product.costCents,
        note: "Restock",
      });
    }
  });

  tireProducts.slice(0, 4).forEach((product, index) => {
    movements.push({
      product,
      delta: index % 2 === 0 ? -1 : -2,
      reason: index % 2 === 0 ? "damage" : "adjustment",
      occurredAt: daysBefore(88 - index * 9, 15 * HOUR),
      orderId: null,
      reference: null,
      userId: owner.id,
      unitCostCents: null,
      note: index % 2 === 0 ? "Sidewall scuffed in the rack." : "Cycle count correction.",
    });
  });

  // Opening receipt per tire, sized so the closing balance lands on the
  // catalogue's stated stock and never dips below zero along the way.
  const OPENING_AT = daysBefore(200, 8 * HOUR);
  for (const product of tireProducts) {
    const later = movements.filter((m) => m.product.id === product.id);
    const netLater = later.reduce((total, m) => total + m.delta, 0);
    const worstDip = later
      .slice()
      .sort((a, b) => a.occurredAt - b.occurredAt)
      .reduce(
        (state, m) => {
          const running = state.running + m.delta;
          return { running, min: Math.min(state.min, running) };
        },
        { running: 0, min: 0 },
      ).min;

    const opening = Math.max(product.targetStock - netLater, -worstDip, 4);
    movements.push({
      product,
      delta: opening,
      reason: "receive",
      occurredAt: OPENING_AT,
      orderId: null,
      reference: `PO-2026-${String(product.id).padStart(4, "0")}`,
      userId: owner.id,
      unitCostCents: product.costCents,
      note: "Opening stock",
    });
  }

  movements.sort((a, b) => a.occurredAt - b.occurredAt || a.product.id - b.product.id);

  const balances = new Map<number, number>();
  for (const movement of movements) {
    const balanceAfter = (balances.get(movement.product.id) ?? 0) + movement.delta;
    balances.set(movement.product.id, balanceAfter);
    await tx.insert(inventoryMovements).values({
      productId: movement.product.id,
      sku: movement.product.sku,
      delta: movement.delta,
      reason: movement.reason,
      balanceAfter,
      orderId: movement.orderId,
      reference: movement.reference,
      userId: movement.userId,
      unitCostCents: movement.unitCostCents,
      note: movement.note,
      occurredAt: movement.occurredAt,
      syncState: "local",
      createdAt: movement.occurredAt,
      updatedAt: movement.occurredAt,
    });
  }

  // products.stock is a cache of the ledger, so it is written from it.
  for (const product of tireProducts) {
    await tx
      .update(products)
      .set({ stock: balances.get(product.id) ?? 0 })
      .where(eq(products.id, product.id));
  }

  /* ── live carts ──────────────────────────────────────────────────────── */

  const cartPlan: { token: string; customer: SeededUser | null; status: "active" | "abandoned"; ageDays: number; codes: string[] }[] = [
    { token: "demo-cart-signed-in", customer: customers[0] ?? null, status: "active", ageDays: 0, codes: ["TORCH15"] },
    { token: "demo-cart-anonymous", customer: null, status: "active", ageDays: 1, codes: [] },
    { token: "demo-cart-abandoned", customer: customers[4] ?? null, status: "abandoned", ageDays: 12, codes: [] },
  ];

  for (const [index, plan] of cartPlan.entries()) {
    const createdAt = daysBefore(plan.ageDays, 11 * HOUR);
    const cartId = await insertedId(
      tx
        .insert(carts)
        .values({
          token: plan.token,
          userId: plan.customer?.id ?? null,
          status: plan.status,
          couponCodes: jsonOrNull(plan.codes),
          vehicleId: plan.customer?.vehicles[0]?.id ?? null,
          fulfilment: "install",
          convertedOrderId: null,
          createdAt,
          updatedAt: createdAt,
        })
        .returning({ id: carts.id }),
    );

    const tire = tireProducts[index % tireProducts.length]!;
    const cartItems = [
      { product: tire, qty: 4 },
      { product: installService, qty: 4 },
    ];
    if (index === 0) cartItems.push({ product: storageService, qty: 1 });

    for (const item of cartItems) {
      await tx.insert(cartLines).values({
        cartId,
        productId: item.product.id,
        sku: item.product.sku,
        kind: item.product.kind,
        category: item.product.category,
        brandSlug: item.product.brandSlug,
        qty: item.qty,
        unitPriceCents: item.product.priceCents,
        addedByPromotionId: null,
        createdAt,
        updatedAt: createdAt,
      });
    }
  }

  /* ── audit log ───────────────────────────────────────────────────────── */

  const audit = async (
    actor: SeededUser,
    action: string,
    entity: string,
    entityId: number,
    summary: string,
    before: Record<string, unknown> | null,
    after: Record<string, unknown> | null,
    occurredAt: number,
  ) => {
    await tx.insert(auditLog).values({
      userId: actor.id,
      actorEmail: actor.email,
      actorRole: actor.role,
      action,
      entity,
      entityId,
      summary,
      before: before ? JSON.stringify(before) : null,
      after: after ? JSON.stringify(after) : null,
      ip: "192.168.1.24",
      occurredAt,
      createdAt: occurredAt,
      updatedAt: occurredAt,
    });
  };

  const fulfilled = orderList.filter((order) => order.status === "fulfilled").slice(-10);
  for (const [index, order] of fulfilled.entries()) {
    const actor = techs[index % Math.max(techs.length, 1)] ?? owner;
    await audit(
      actor,
      "update",
      "order",
      order.id,
      `Marked ${order.reference} fulfilled`,
      { status: "in_service" },
      { status: "fulfilled" },
      order.placedAt + 2 * DAY,
    );
  }

  for (const [index, product] of tireProducts.slice(0, 3).entries()) {
    await audit(
      owner,
      "update",
      "product",
      product.id,
      `Repriced ${product.sku}`,
      { priceCents: product.priceCents + 1000 },
      { priceCents: product.priceCents },
      daysBefore(70 - index * 9, 16 * HOUR),
    );
  }

  await audit(owner, "create", "promotion", promo.winterBundle, "Created winter set price promotion", null, { slug: "winter-set-plus-install-899" }, daysBefore(30, 9 * HOUR));
  await audit(owner, "update", "promotion", promo.springChangeover, "Archived spring changeover promotion", { status: "active" }, { status: "archived" }, daysBefore(119, 9 * HOUR));
  await audit(owner, "login", "user", owner.id, "Owner signed in", null, null, daysBefore(1, 8 * HOUR));

  const readyForSwap = storageList.filter((contract) => contract.status === "ready_for_swap");
  for (const [index, contract] of readyForSwap.entries()) {
    await audit(
      techs[index % Math.max(techs.length, 1)] ?? owner,
      "update",
      "storage_contract",
      contract.id,
      "Swap reminder sent",
      { status: "active" },
      { status: "ready_for_swap" },
      daysBefore(3, 10 * HOUR),
    );
  }

  return { customers, staffUsers };
}
