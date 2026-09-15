#!/usr/bin/env node
/**
 * Fahrenheit Tire — demo seed.
 *
 *   node scripts/db-reset.mjs      drop, recreate and seed (the normal path)
 *   node scripts/seed.mjs          re-seed an existing, already-empty schema
 *
 * ┌──────────────────────────────────────────────────────────────────────────┐
 * │ PASSWORD HASHING — the auth stream must match these parameters exactly.  │
 * │   salt  = crypto.randomBytes(16)            stored hex in password_salt  │
 * │   hash  = crypto.scryptSync(password, salt, 64)   stored hex in          │
 * │           password_hash                                                  │
 * │   scrypt options are Node's defaults: N=16384, r=8, p=1                  │
 * │   Verify with a timing-safe comparison of the two 64-byte buffers.       │
 * │ Every demo account's password is "demo1234".                             │
 * └──────────────────────────────────────────────────────────────────────────┘
 *
 * DETERMINISM: every date is derived from BASE_TS below and every random
 * choice comes from a seeded PRNG, so two resets produce an identical demo.
 * Nothing here calls Date.now(). The one exception is the password salt,
 * which is genuinely random by design.
 *
 * The catalogue JSON in src/db/seed-data/ is written by another stream. Any
 * file that is missing falls back to a small inline dataset with a loud
 * warning, so this pipeline is provable before their data lands.
 */

import { existsSync, readFileSync } from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
// Overridable so the fallback path can be exercised without moving the
// catalogue stream's files out of the way.
const SEED_DATA_DIR = process.env.SEED_DATA_DIR ?? path.join(ROOT, "src", "db", "seed-data");

/* ────────────────────────────────────────────────────────────────────────────
   Fixed clock
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * 2026-09-09 09:00 America/Toronto (EDT, UTC-4). Every timestamp in the demo
 * is an offset from this. Change it and the whole dataset slides together.
 */
const BASE_TS = Date.UTC(2026, 8, 9, 13, 0, 0);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const daysBefore = (days, extraMs = 0) => BASE_TS - days * DAY + extraMs;
const daysAfter = (days, extraMs = 0) => BASE_TS + days * DAY + extraMs;

/* ────────────────────────────────────────────────────────────────────────────
   Money — mirrors src/lib/money.ts. Kept as plain JS because this script must
   run without a TypeScript build step.
   ──────────────────────────────────────────────────────────────────────────*/

const HST_BPS = 1300; // 13% Ontario HST
const ECO_FEE_CENTS_PER_TIRE = 585;

const roundHalfAwayFromZero = (value) => (value < 0 ? -Math.round(-value) : Math.round(value));
const percentOfBps = (cents, bps) => roundHalfAwayFromZero((cents * bps) / 10_000);
const taxOn = (cents) => percentOfBps(cents, HST_BPS);
const money = (cents) => `$${(cents / 100).toFixed(2)}`;

/* ────────────────────────────────────────────────────────────────────────────
   Deterministic PRNG
   ──────────────────────────────────────────────────────────────────────────*/

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rng = mulberry32(0xfa4e17); // "FAhrenheit tIRE"
const intBetween = (min, max) => min + Math.floor(rng() * (max - min + 1));
const pick = (items) => items[Math.floor(rng() * items.length)];
const chance = (probability) => rng() < probability;

function shuffled(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/* ────────────────────────────────────────────────────────────────────────────
   Small helpers
   ──────────────────────────────────────────────────────────────────────────*/

const sizeCodeOf = (width, aspect, rim) => `${width}/${aspect}R${rim}`;
const jsonOrNull = (value) => (value && value.length ? JSON.stringify(value) : null);
const bool = (value) => (value ? 1 : 0);

function slugify(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function uniqueSlug(base, taken) {
  let candidate = base;
  let n = 2;
  while (taken.has(candidate)) {
    candidate = `${base}-${n}`;
    n += 1;
  }
  taken.add(candidate);
  return candidate;
}

const warnings = [];
function loadJson(fileName, fallback, describe) {
  const filePath = path.join(SEED_DATA_DIR, fileName);
  if (!existsSync(filePath)) {
    warnings.push(`${fileName} is missing — used the inline fallback (${describe})`);
    return { data: fallback, fallback: true };
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    if (!Array.isArray(parsed) || parsed.length === 0) {
      warnings.push(`${fileName} is empty or not an array — used the inline fallback`);
      return { data: fallback, fallback: true };
    }
    return { data: parsed, fallback: false };
  } catch (error) {
    warnings.push(`${fileName} did not parse (${error.message}) — used the inline fallback`);
    return { data: fallback, fallback: true };
  }
}

/* ────────────────────────────────────────────────────────────────────────────
   Inline fallbacks. Only used when the catalogue stream's JSON is absent.
   ──────────────────────────────────────────────────────────────────────────*/

const FALLBACK_BRANDS = [
  { id: "torch", name: "Torch", house: true, blurb: "Our own programme. Built to a spec, not to a price." },
  { id: "meridian", name: "Meridian", house: false, blurb: "Quiet touring rubber for people who commute." },
  { id: "kodiak", name: "Kodiak", house: false, blurb: "Light-truck and all-terrain, built for load." },
];

const FALLBACK_TIRES = [
  {
    sku: "TRC-W1-2256517",
    brandId: "torch",
    line: "W-1 Winter",
    name: "Torch W-1 Winter",
    category: "winter",
    treadPattern: "winter",
    width: 225,
    aspect: 65,
    rim: 17,
    loadIndex: "102",
    speedRating: "H",
    utqgTreadwear: null,
    utqgTraction: null,
    utqgTemperature: null,
    severeSnow: true,
    mudSnow: true,
    runFlat: false,
    warrantyKm: 80000,
    priceCents: 24995,
    compareAtCents: 27995,
    costCents: 16200,
    stock: 24,
    vehicleTypes: ["passenger", "suv"],
    blurb: "Dense siping and a directional V. It bites on packed snow and stays quiet on bare pavement.",
    features: ["3PMSF severe snow rated", "Directional V tread", "80,000 km tread warranty"],
  },
  {
    sku: "TRC-A3-2256517",
    brandId: "torch",
    line: "A-3 Touring",
    name: "Torch A-3 Touring",
    category: "all-season",
    treadPattern: "touring",
    width: 225,
    aspect: 65,
    rim: 17,
    loadIndex: "102",
    speedRating: "H",
    utqgTreadwear: 620,
    utqgTraction: "A",
    utqgTemperature: "A",
    severeSnow: false,
    mudSnow: true,
    runFlat: false,
    warrantyKm: 100000,
    priceCents: 21495,
    compareAtCents: null,
    costCents: 13800,
    stock: 32,
    vehicleTypes: ["passenger", "suv"],
    blurb: "Five symmetric ribs, tight gaps. The one you fit and forget for four years.",
    features: ["100,000 km tread warranty", "620 A A UTQG", "Low rolling resistance"],
  },
  {
    sku: "KDK-X2-2657017",
    brandId: "kodiak",
    line: "X-2 All-Terrain",
    name: "Kodiak X-2 All-Terrain",
    category: "all-terrain",
    treadPattern: "allterrain",
    width: 265,
    aspect: 70,
    rim: 17,
    loadIndex: "115",
    speedRating: "S",
    utqgTreadwear: 500,
    utqgTraction: "A",
    utqgTemperature: "B",
    severeSnow: true,
    mudSnow: true,
    runFlat: false,
    warrantyKm: 90000,
    priceCents: 31995,
    compareAtCents: 34995,
    costCents: 21400,
    stock: 16,
    vehicleTypes: ["truck", "suv"],
    blurb: "Chunky staggered rows and reinforced shoulder lugs. Gravel, mud, and the 401 on Monday.",
    features: ["Reinforced shoulder lugs", "3PMSF severe snow rated", "Load range E"],
  },
];

const FALLBACK_SERVICES = [
  {
    sku: "SVC-STORAGE-SEASON",
    name: "Seasonal tire storage",
    kind: "storage",
    priceCents: 8995,
    unit: "per season",
    blurb: "We take the set you are not running, wash it, bag it and rack it. You never carry a tire again.",
    features: ["Washed and bagged on intake", "Tread depth recorded per tire", "Climate-stable racking"],
  },
  {
    sku: "SVC-INSTALL-TIRE",
    name: "Mount and balance",
    kind: "install",
    priceCents: 2500,
    unit: "per tire",
    blurb: "Mounted, road-force balanced, torqued to spec. Usually under an hour for a set.",
    features: ["Road-force balance", "New valve or TPMS service kit", "Torqued to manufacturer spec"],
  },
];

const FALLBACK_FITMENT = [
  {
    year: 2019,
    make: "Honda",
    model: "CR-V",
    trim: "EX",
    sizes: [{ width: 235, aspect: 65, rim: 17, position: "all" }],
  },
  {
    year: 2021,
    make: "Toyota",
    model: "RAV4",
    trim: "XLE",
    sizes: [{ width: 225, aspect: 65, rim: 17, position: "all" }],
  },
  {
    year: 2020,
    make: "Ford",
    model: "F-150",
    trim: "XLT",
    sizes: [{ width: 265, aspect: 70, rim: 17, position: "all" }],
  },
];

const FALLBACK_CUSTOMERS = [
  { email: "priya.raghunathan@example.com", name: "Priya Raghunathan", password: "demo1234", role: "customer", phone: "905-555-0142", city: "Markham" },
  { email: "daniel.okonkwo@example.com", name: "Daniel Okonkwo", password: "demo1234", role: "customer", phone: "416-555-0188", city: "Scarborough" },
  { email: "meiling.chow@example.com", name: "Mei-Ling Chow", password: "demo1234", role: "customer", phone: "905-555-0219", city: "Richmond Hill" },
];

/** Topped up on to whatever customers.json provides, until there are 10. */
const EXTRA_CUSTOMERS = [
  { email: "priya.raghunathan@example.com", name: "Priya Raghunathan", phone: "905-555-0142", city: "Markham" },
  { email: "daniel.okonkwo@example.com", name: "Daniel Okonkwo", phone: "416-555-0188", city: "Scarborough" },
  { email: "meiling.chow@example.com", name: "Mei-Ling Chow", phone: "905-555-0219", city: "Richmond Hill" },
  { email: "andrei.kovalenko@example.com", name: "Andrei Kovalenko", phone: "905-555-0267", city: "Vaughan" },
  { email: "sarah.whitfield@example.com", name: "Sarah Whitfield", phone: "905-555-0304", city: "Markham" },
  { email: "hassan.alrashid@example.com", name: "Hassan Al-Rashid", phone: "905-555-0351", city: "Pickering" },
  { email: "jocelyn.tremblay@example.com", name: "Jocelyn Tremblay", phone: "416-555-0398", city: "Toronto" },
  { email: "rajesh.menon@example.com", name: "Rajesh Menon", phone: "905-555-0427", city: "Ajax" },
  { email: "colleen.byrne@example.com", name: "Colleen Byrne", phone: "905-555-0463", city: "Whitby" },
  {
    email: "tomasz@nowickiauto.example.com",
    name: "Tomasz Nowicki",
    phone: "905-555-0510",
    city: "Stouffville",
    accountType: "trade",
    notes: "Nowicki Auto Repair — trade account, net 30, 10% standing discount.",
  },
];

/**
 * Only used to fill a role customers.json does not supply. The catalogue
 * stream's file already carries its own owner and staff accounts, and those
 * win.
 */
const STAFF = [
  {
    email: "owner@fahrenheittire.ca",
    name: "Dave Kertesz",
    role: "owner",
    phone: "905-555-0100",
    city: "Markham",
    notes: "Owner. Opened the shop in 2007.",
  },
  {
    email: "marco@fahrenheittire.ca",
    name: "Marco Silva",
    role: "staff",
    phone: "905-555-0101",
    city: "Markham",
    notes: "Lead technician. Bays 1 and 2.",
  },
  {
    email: "nadia@fahrenheittire.ca",
    name: "Nadia Farouk",
    role: "staff",
    phone: "905-555-0102",
    city: "Markham",
    notes: "Front counter, storage scheduling.",
  },
];

/** How many of each role the demo needs before it looks real. */
const ROLE_TARGETS = { owner: 1, staff: 2, customer: 10 };

const STREETS = [
  "Bur Oak Ave", "Castlemore Ave", "Highglen Ave", "Rodick Rd", "Denison St",
  "Kennedy Rd", "Woodbine Ave", "Bayview Ave", "Steeles Ave E", "Major Mackenzie Dr",
];

const VEHICLE_POOL = [
  { year: 2019, make: "Honda", model: "CR-V", trim: "EX", sizeCode: "235/65R17" },
  { year: 2021, make: "Toyota", model: "RAV4", trim: "XLE", sizeCode: "225/65R17" },
  { year: 2020, make: "Ford", model: "F-150", trim: "XLT", sizeCode: "265/70R17" },
  { year: 2018, make: "Subaru", model: "Outback", trim: "Touring", sizeCode: "225/65R17" },
  { year: 2022, make: "Mazda", model: "CX-5", trim: "GS", sizeCode: "225/65R17" },
  { year: 2017, make: "Volkswagen", model: "Golf", trim: "Comfortline", sizeCode: "205/55R16" },
  { year: 2023, make: "Hyundai", model: "Tucson", trim: "Preferred", sizeCode: "235/60R18" },
  { year: 2016, make: "Toyota", model: "Corolla", trim: "LE", sizeCode: "205/55R16" },
  { year: 2021, make: "Nissan", model: "Rogue", trim: "SV", sizeCode: "225/65R17" },
  { year: 2019, make: "Chevrolet", model: "Silverado 1500", trim: "LT", sizeCode: "265/70R17" },
  { year: 2020, make: "Kia", model: "Sorento", trim: "EX", sizeCode: "235/65R17" },
  { year: 2015, make: "Honda", model: "Civic", trim: "EX", sizeCode: "205/55R16" },
];

const NICKNAMES = [null, "The wagon", "Daily", "Work truck", "Mom's car", null, "Winter beater", null];

/* ────────────────────────────────────────────────────────────────────────────
   Password hashing — see the banner at the top of this file
   ──────────────────────────────────────────────────────────────────────────*/

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return { passwordHash: hash.toString("hex"), passwordSalt: salt.toString("hex") };
}

/* ────────────────────────────────────────────────────────────────────────────
   Seed
   ──────────────────────────────────────────────────────────────────────────*/

export async function seed(database) {
  database.pragma("foreign_keys = ON");

  const brandsFile = loadJson("brands.json", FALLBACK_BRANDS, "3 brands");
  const tiresFile = loadJson("tires.json", FALLBACK_TIRES, "3 tires");
  const servicesFile = loadJson("services.json", FALLBACK_SERVICES, "2 services");
  const fitmentFile = loadJson("fitment.json", FALLBACK_FITMENT, "3 vehicles");
  const customersFile = loadJson("customers.json", FALLBACK_CUSTOMERS, "3 customers");

  if (warnings.length > 0) {
    const width = 76;
    const rule = `  ${"#".repeat(width)}`;
    const row = (text) => `  #${` ${text}`.padEnd(width - 2).slice(0, width - 2)}#`;
    console.log("");
    console.log(rule);
    console.log(row(" CATALOGUE JSON NOT FOUND — SEEDING WITH INLINE FALLBACK DATA"));
    console.log(row(""));
    for (const warning of warnings) console.log(row(` - ${warning}`));
    console.log(row(""));
    console.log(row(" Re-run node scripts/db-reset.mjs once src/db/seed-data/ is filled."));
    console.log(rule);
    console.log("");
  }

  const counts = {};
  const bump = (table, n = 1) => {
    counts[table] = (counts[table] ?? 0) + n;
  };

  const run = database.transaction(() => {
    /* ── brands ────────────────────────────────────────────────────────── */

    const insertBrand = database.prepare(`
      INSERT INTO brands (slug, name, house, blurb, sort_order, created_at, updated_at)
      VALUES (@slug, @name, @house, @blurb, @sortOrder, @createdAt, @updatedAt)
    `);

    const brandIdBySlug = new Map();
    brandsFile.data.forEach((brand, index) => {
      const slug = brand.id ?? slugify(brand.name);
      const info = insertBrand.run({
        slug,
        name: brand.name,
        house: bool(brand.house),
        blurb: brand.blurb ?? null,
        // House brand first, then alphabetical order of arrival.
        sortOrder: brand.house ? 0 : index + 1,
        createdAt: daysBefore(720),
        updatedAt: daysBefore(720),
      });
      brandIdBySlug.set(slug, Number(info.lastInsertRowid));
      bump("brands");
    });

    /* ── products: tires and services in one table ─────────────────────── */

    const insertProduct = database.prepare(`
      INSERT INTO products (
        sku, slug, kind, name, line, brand_id, category, blurb, features,
        price_cents, compare_at_cents, cost_cents, unit,
        tread_pattern, width, aspect, rim, size_code, load_index, speed_rating,
        utqg_treadwear, utqg_traction, utqg_temperature,
        severe_snow, mud_snow, run_flat, warranty_km, vehicle_types,
        stock, active, featured,
        external_ref, synced_at, sync_state, created_at, updated_at
      ) VALUES (
        @sku, @slug, @kind, @name, @line, @brandId, @category, @blurb, @features,
        @priceCents, @compareAtCents, @costCents, @unit,
        @treadPattern, @width, @aspect, @rim, @sizeCode, @loadIndex, @speedRating,
        @utqgTreadwear, @utqgTraction, @utqgTemperature,
        @severeSnow, @mudSnow, @runFlat, @warrantyKm, @vehicleTypes,
        @stock, @active, @featured,
        @externalRef, @syncedAt, @syncState, @createdAt, @updatedAt
      )
    `);

    const slugsTaken = new Set();
    /** sku -> { id, ...product } for everything below. */
    const productBySku = new Map();
    const tireProducts = [];

    tiresFile.data.forEach((tire, index) => {
      const sizeCode = sizeCodeOf(tire.width, tire.aspect, tire.rim);
      const slug = uniqueSlug(slugify(`${tire.name} ${sizeCode}`), slugsTaken);
      const createdAt = daysBefore(400 - index);
      const row = {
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
        severeSnow: bool(tire.severeSnow),
        mudSnow: bool(tire.mudSnow),
        runFlat: bool(tire.runFlat),
        warrantyKm: tire.warrantyKm ?? null,
        vehicleTypes: jsonOrNull(tire.vehicleTypes),
        // Rewritten from the inventory ledger once movements are built.
        stock: 0,
        active: 1,
        // Rewritten below, once the whole catalogue is in and the best deal
        // in each category can be picked.
        featured: 0,
        externalRef: null,
        syncedAt: null,
        syncState: "local",
        createdAt,
        updatedAt: createdAt,
      };
      const id = Number(insertProduct.run(row).lastInsertRowid);
      const record = { ...row, id, targetStock: tire.stock ?? 20, brandSlug: tire.brandId };
      productBySku.set(tire.sku, record);
      tireProducts.push(record);
      bump("products");
    });

    const serviceProducts = [];
    servicesFile.data.forEach((service) => {
      const slug = uniqueSlug(slugify(service.name), slugsTaken);
      const createdAt = daysBefore(400);
      const row = {
        sku: service.sku,
        slug,
        kind: "service",
        name: service.name,
        line: null,
        brandId: null,
        category: service.kind,
        blurb: service.blurb ?? null,
        features: jsonOrNull(service.features),
        priceCents: service.priceCents,
        compareAtCents: null,
        costCents: null,
        unit: service.unit ?? "per vehicle",
        treadPattern: null,
        width: null,
        aspect: null,
        rim: null,
        sizeCode: null,
        loadIndex: null,
        speedRating: null,
        utqgTreadwear: null,
        utqgTraction: null,
        utqgTemperature: null,
        severeSnow: 0,
        mudSnow: 0,
        runFlat: 0,
        warrantyKm: null,
        vehicleTypes: null,
        stock: 0,
        active: 1,
        featured: 0, // set explicitly below
        externalRef: null,
        syncedAt: null,
        syncState: "local",
        createdAt,
        updatedAt: createdAt,
      };
      const id = Number(insertProduct.run(row).lastInsertRowid);
      const record = { ...row, id, brandSlug: null };
      productBySku.set(service.sku, record);
      serviceProducts.push(record);
      bump("products");
    });

    // The rest of the seed needs three specific services. Look them up by
    // preferred SKU, then fall back to the first product of the right kind,
    // so the catalogue stream is free to rename or reorder them.
    const findService = (predicate) => serviceProducts.find(predicate) ?? null;
    const preferSku = (sku, kind) =>
      findService((s) => s.sku === sku) ?? findService((s) => s.category === kind);

    const installService = preferSku("SVC-MOUNT-BALANCE", "install") ?? serviceProducts[0] ?? null;
    const storageService = preferSku("SVC-STORAGE-SEASON", "storage") ?? serviceProducts[0] ?? null;
    // The per-tire seasonal swap, not the storage bundle that shares the word.
    const changeoverService =
      findService((s) => s.category !== "storage" && /changeover/i.test(`${s.sku} ${s.name}`)) ??
      findService((s) => s.category === "labour") ??
      installService;

    if (!installService || !storageService) {
      throw new Error("seed requires at least one install and one storage service product");
    }

    // Feature the best genuine deal in each tire category, plus the storage
    // season: the homepage rail should show something that is actually marked
    // down, and storage is the brand's first revenue line.
    const featureFlag = database.prepare("UPDATE products SET featured = 1 WHERE id = ?");
    featureFlag.run(storageService.id);
    storageService.featured = 1;
    const byCategory = new Map();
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
      if (best) {
        featureFlag.run(best.id);
        best.featured = 1;
      }
    }

    /* ── fitment ───────────────────────────────────────────────────────── */

    const insertFitmentVehicle = database.prepare(`
      INSERT INTO fitment_vehicles (year, make, model, trim, created_at, updated_at)
      VALUES (@year, @make, @model, @trim, @createdAt, @updatedAt)
      ON CONFLICT DO NOTHING
    `);
    const selectFitmentVehicle = database.prepare(`
      SELECT id FROM fitment_vehicles
      WHERE year = ? AND make = ? AND model = ? AND trim IS ?
    `);
    const insertFitmentSize = database.prepare(`
      INSERT INTO fitment_sizes (vehicle_id, width, aspect, rim, position, size_code, oem, created_at, updated_at)
      VALUES (@vehicleId, @width, @aspect, @rim, @position, @sizeCode, @oem, @createdAt, @updatedAt)
    `);

    for (const vehicle of fitmentFile.data) {
      const trim = vehicle.trim ?? null;
      const createdAt = daysBefore(400);
      insertFitmentVehicle.run({
        year: vehicle.year,
        make: vehicle.make,
        model: vehicle.model,
        trim,
        createdAt,
        updatedAt: createdAt,
      });
      const found = selectFitmentVehicle.get(vehicle.year, vehicle.make, vehicle.model, trim);
      if (!found) continue;
      bump("fitment_vehicles");

      for (const size of vehicle.sizes ?? []) {
        insertFitmentSize.run({
          vehicleId: found.id,
          width: size.width,
          aspect: size.aspect,
          rim: size.rim,
          position: size.position ?? "all",
          sizeCode: sizeCodeOf(size.width, size.aspect, size.rim),
          oem: bool(size.position !== "alternate"),
          createdAt,
          updatedAt: createdAt,
        });
        bump("fitment_sizes");
      }
    }

    /* ── users ─────────────────────────────────────────────────────────── */

    const insertUser = database.prepare(`
      INSERT INTO users (
        email, name, password_hash, password_salt, role, account_type,
        phone, city, notes, marketing_opt_in, last_login_at,
        external_ref, synced_at, sync_state, created_at, updated_at
      ) VALUES (
        @email, @name, @passwordHash, @passwordSalt, @role, @accountType,
        @phone, @city, @notes, @marketingOptIn, @lastLoginAt,
        @externalRef, @syncedAt, @syncState, @createdAt, @updatedAt
      )
    `);

    /**
     * Every seeded account shares one published password, which is the point
     * of a demo — for the customer accounts. It is not the point for the ones
     * that can read the customer list and delete promotions.
     *
     * So the three non-customer accounts (owner@, staff@ and the marco@ the
     * STAFF top-up adds) take their password from DEMO_ADMIN_PASSWORD, set in
     * the deployment's build environment and never committed. Unset, which is
     * every local machine, they fall back to the same demo password as before
     * so `npm run db:reset` and scripts/shot.mjs keep working untouched.
     *
     * addSpec normalises `role` before this runs, so it is always populated.
     */
    const addUser = (spec, index) => {
      const isPrivileged = spec.role && spec.role !== "customer";
      const password =
        (isPrivileged && process.env.DEMO_ADMIN_PASSWORD) || spec.password || "demo1234";
      const { passwordHash, passwordSalt } = hashPassword(password);
      const createdAt = daysBefore(spec.role === "customer" ? 540 - index * 24 : 700);
      const row = {
        email: String(spec.email).toLowerCase(),
        name: spec.name,
        passwordHash,
        passwordSalt,
        role: spec.role ?? "customer",
        accountType: spec.accountType ?? "retail",
        phone: spec.phone ?? null,
        city: spec.city ?? "Markham",
        notes: spec.notes ?? null,
        marketingOptIn: bool(spec.role !== "customer" || index % 3 !== 0),
        lastLoginAt: daysBefore(intBetween(0, 45)),
        externalRef: null,
        syncedAt: null,
        syncState: "local",
        createdAt,
        updatedAt: createdAt,
      };
      const id = Number(insertUser.run(row).lastInsertRowid);
      bump("users");
      return { ...row, id };
    };

    // customers.json is authoritative and carries its own roles: it may
    // already contain the owner and the counter staff. Anything it does not
    // supply is filled from the inline lists, never duplicated.
    const userSpecs = [];
    const emailsSeen = new Set();
    const addSpec = (spec) => {
      const email = String(spec.email).toLowerCase();
      if (emailsSeen.has(email)) return false;
      emailsSeen.add(email);
      userSpecs.push({ ...spec, email, role: spec.role ?? "customer" });
      return true;
    };
    const roleCount = (role) => userSpecs.filter((spec) => spec.role === role).length;

    for (const spec of customersFile.data) addSpec(spec);
    for (const spec of STAFF) {
      if (roleCount(spec.role) < ROLE_TARGETS[spec.role]) addSpec(spec);
    }
    for (const spec of EXTRA_CUSTOMERS) {
      if (roleCount("customer") >= ROLE_TARGETS.customer) break;
      addSpec({ ...spec, role: "customer" });
    }

    const roleIndex = { owner: 0, staff: 0, customer: 0 };
    const allUsers = userSpecs.map((spec) => {
      const index = roleIndex[spec.role] ?? 0;
      roleIndex[spec.role] = index + 1;
      return addUser(spec, index);
    });

    const customers = allUsers.filter((u) => u.role === "customer");
    const staffUsers = allUsers.filter((u) => u.role !== "customer");
    const owner = staffUsers.find((u) => u.role === "owner") ?? staffUsers[0] ?? allUsers[0];
    const techs = staffUsers.filter((u) => u.role === "staff");

    // Guarantee the trade audience has at least one member to demo against.
    if (!customers.some((c) => c.accountType === "trade")) {
      const target = customers[customers.length - 1];
      database
        .prepare("UPDATE users SET account_type = 'trade', notes = ? WHERE id = ?")
        .run("Trade account — net 30, 10% standing discount.", target.id);
      target.accountType = "trade";
    }

    /* ── addresses and vehicles ────────────────────────────────────────── */

    const insertAddress = database.prepare(`
      INSERT INTO addresses (user_id, label, line1, line2, city, province, postal_code, country, phone, is_default, created_at, updated_at)
      VALUES (@userId, @label, @line1, @line2, @city, @province, @postalCode, @country, @phone, @isDefault, @createdAt, @updatedAt)
    `);
    const insertVehicle = database.prepare(`
      INSERT INTO vehicles (user_id, year, make, model, trim, plate, nickname, size_code, is_default, created_at, updated_at)
      VALUES (@userId, @year, @make, @model, @trim, @plate, @nickname, @sizeCode, @isDefault, @createdAt, @updatedAt)
    `);

    const PLATE_LETTERS = "BCDFGHJKLMNPRSTVWXYZ";
    const plateFor = (index) =>
      `${PLATE_LETTERS[index % 20]}${PLATE_LETTERS[(index * 7) % 20]}${PLATE_LETTERS[(index * 3) % 20]}` +
      ` ${String(1000 + ((index * 431) % 8999)).slice(0, 4)}`;

    for (const [index, customer] of customers.entries()) {
      const addressInfo = insertAddress.run({
        userId: customer.id,
        label: "Home",
        line1: `${intBetween(2, 289)} ${STREETS[index % STREETS.length]}`,
        line2: chance(0.2) ? `Unit ${intBetween(2, 40)}` : null,
        city: customer.city,
        province: "ON",
        postalCode: `L${intBetween(3, 6)}${PLATE_LETTERS[index % 20]} ${intBetween(1, 9)}${PLATE_LETTERS[(index * 5) % 20]}${intBetween(1, 9)}`,
        country: "CA",
        phone: customer.phone,
        isDefault: 1,
        createdAt: customer.createdAt,
        updatedAt: customer.createdAt,
      });
      bump("addresses");
      customer.addressId = Number(addressInfo.lastInsertRowid);

      const vehicleCount = index < 3 ? 2 : 1;
      customer.vehicles = [];
      for (let v = 0; v < vehicleCount; v += 1) {
        const spec = VEHICLE_POOL[(index * 2 + v) % VEHICLE_POOL.length];
        const info = insertVehicle.run({
          userId: customer.id,
          year: spec.year,
          make: spec.make,
          model: spec.model,
          trim: spec.trim,
          plate: plateFor(index * 2 + v),
          nickname: NICKNAMES[(index + v) % NICKNAMES.length],
          sizeCode: spec.sizeCode,
          isDefault: bool(v === 0),
          createdAt: customer.createdAt,
          updatedAt: customer.createdAt,
        });
        customer.vehicles.push({ id: Number(info.lastInsertRowid), ...spec });
        bump("vehicles");
      }
    }

    /* ── promotions ────────────────────────────────────────────────────── */

    const insertPromotion = database.prepare(`
      INSERT INTO promotions (
        slug, name, description, type, requires_code, stackable, "exclusive", priority,
        starts_at, ends_at, status, audience, usage_limit, per_customer_limit, usage_count,
        badge_label, terms_text, created_at, updated_at
      ) VALUES (
        @slug, @name, @description, @type, @requiresCode, @stackable, @exclusive, @priority,
        @startsAt, @endsAt, @status, @audience, @usageLimit, @perCustomerLimit, @usageCount,
        @badgeLabel, @termsText, @createdAt, @updatedAt
      )
    `);
    const insertRule = database.prepare(`
      INSERT INTO promotion_rules (
        promotion_id, rule_type, tier, sort_order,
        scope, selector_kind, selector_value, comparator,
        min_qty, max_qty, min_subtotal_cents, buy_qty,
        benefit_kind, percent_bps, amount_cents, fixed_price_cents, get_qty, free_sku,
        apply_to, max_discount_cents, notes, created_at, updated_at
      ) VALUES (
        @promotionId, @ruleType, @tier, @sortOrder,
        @scope, @selectorKind, @selectorValue, @comparator,
        @minQty, @maxQty, @minSubtotalCents, @buyQty,
        @benefitKind, @percentBps, @amountCents, @fixedPriceCents, @getQty, @freeSku,
        @applyTo, @maxDiscountCents, @notes, @createdAt, @updatedAt
      )
    `);
    const insertCoupon = database.prepare(`
      INSERT INTO coupons (code, promotion_id, usage_limit, per_customer_limit, usage_count, active, starts_at, ends_at, restricted_to_user_id, note, created_at, updated_at)
      VALUES (@code, @promotionId, @usageLimit, @perCustomerLimit, @usageCount, @active, @startsAt, @endsAt, @restrictedToUserId, @note, @createdAt, @updatedAt)
    `);

    const promoCreatedAt = daysBefore(220);
    const addPromotion = (spec) => {
      const id = Number(
        insertPromotion.run({
          slug: spec.slug,
          name: spec.name,
          description: spec.description ?? null,
          type: spec.type,
          requiresCode: bool(spec.requiresCode),
          stackable: bool(spec.stackable ?? true),
          exclusive: bool(spec.exclusive),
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
        }).lastInsertRowid,
      );
      bump("promotions");

      (spec.rules ?? []).forEach((rule, index) => {
        insertRule.run({
          promotionId: id,
          ruleType: rule.ruleType,
          tier: rule.tier ?? 0,
          sortOrder: index,
          scope: rule.scope ?? null,
          selectorKind: rule.selectorKind ?? null,
          selectorValue:
            Array.isArray(rule.selectorValue) ? JSON.stringify(rule.selectorValue) : rule.selectorValue ?? null,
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
        bump("promotion_rules");
      });

      for (const coupon of spec.coupons ?? []) {
        insertCoupon.run({
          code: coupon.code.toUpperCase(),
          promotionId: id,
          usageLimit: coupon.usageLimit ?? null,
          perCustomerLimit: coupon.perCustomerLimit ?? null,
          usageCount: 0,
          active: bool(coupon.active ?? true),
          startsAt: coupon.startsAt ?? null,
          endsAt: coupon.endsAt ?? null,
          restrictedToUserId: coupon.restrictedToUserId ?? null,
          note: coupon.note ?? null,
          createdAt: promoCreatedAt,
          updatedAt: promoCreatedAt,
        });
        bump("coupons");
      }
      return id;
    };

    const houseBrand = brandsFile.data.find((b) => b.house) ?? brandsFile.data[0] ?? null;
    const houseBrandSlug = houseBrand?.id ?? "torch";
    const houseBrandName = houseBrand?.name ?? "house brand";

    // Ten promotions, one per popular retail mechanic, with live, scheduled
    // and expired windows so the admin list has something to sort.
    const promo = {};

    promo.tradeStanding = addPromotion({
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
    });

    promo.winterBundle = addPromotion({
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
    });

    promo.storageBundle = addPromotion({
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
    });

    promo.fourTireTier = addPromotion({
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
    });

    promo.secondTireHalf = addPromotion({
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
    });

    promo.buyThreeGetFour = addPromotion({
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
    });

    promo.spendFreeInstall = addPromotion({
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
    });

    promo.houseBrandPercent = addPromotion({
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
    });

    promo.firstOrder = addPromotion({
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
    });

    promo.springChangeover = addPromotion({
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
      coupons: [
        { code: "SPRING20", active: false, endsAt: daysBefore(120), note: "Expired with the promotion." },
      ],
    });

    /* ── orders ────────────────────────────────────────────────────────── */

    const insertOrder = database.prepare(`
      INSERT INTO orders (
        reference, user_id, email, name, phone, status, fulfilment, vehicle_id, address_id,
        subtotal_cents, discount_total_cents, eco_fee_cents, installation_cents, tax_cents, total_cents,
        currency, payment_method, payment_last4, notes,
        placed_at, paid_at, fulfilled_at, cancelled_at,
        external_ref, synced_at, sync_state, created_at, updated_at
      ) VALUES (
        @reference, @userId, @email, @name, @phone, @status, @fulfilment, @vehicleId, @addressId,
        @subtotalCents, @discountTotalCents, @ecoFeeCents, @installationCents, @taxCents, @totalCents,
        @currency, @paymentMethod, @paymentLast4, @notes,
        @placedAt, @paidAt, @fulfilledAt, @cancelledAt,
        @externalRef, @syncedAt, @syncState, @createdAt, @updatedAt
      )
    `);
    const insertOrderLine = database.prepare(`
      INSERT INTO order_lines (
        order_id, product_id, sku, name, kind, category, brand_slug, size_code, load_index, speed_rating,
        qty, unit_price_cents, line_subtotal_cents, line_discount_cents, line_total_cents, unit_cost_cents,
        created_at, updated_at
      ) VALUES (
        @orderId, @productId, @sku, @name, @kind, @category, @brandSlug, @sizeCode, @loadIndex, @speedRating,
        @qty, @unitPriceCents, @lineSubtotalCents, @lineDiscountCents, @lineTotalCents, @unitCostCents,
        @createdAt, @updatedAt
      )
    `);
    const insertOrderDiscount = database.prepare(`
      INSERT INTO order_discounts (order_id, promotion_id, code, label, amount_cents, scope, sku, created_at, updated_at)
      VALUES (@orderId, @promotionId, @code, @label, @amountCents, @scope, @sku, @createdAt, @updatedAt)
    `);

    const ORDER_COUNT = 40;
    const SPAN_DAYS = 176;

    // Repeat-buyer shape: the owner dashboard needs "who ordered, how often" to
    // show something, so the distribution is deliberately uneven.
    const REPEAT_COUNTS = [6, 5, 5, 4, 4, 3, 3, 3, 2, 2];
    const ownerSlots = [];
    customers.forEach((customer, index) => {
      const times = REPEAT_COUNTS[index % REPEAT_COUNTS.length];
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
     * random so every status the admin can filter on actually exists, on
     * every reset.
     */
    const RECENT_STATUSES = [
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
    const OLDER_STATUS_EXCEPTIONS = {
      3: "cancelled",
      9: "refunded",
      16: "cancelled",
      22: "refunded",
      27: "scheduled",
    };

    const paymentMethods = ["visa", "mastercard", "amex", "interac"];
    const orders = [];
    /** Every tire sale, collected for the inventory ledger. */
    const tireSales = [];

    for (let index = 0; index < orderOwners.length; index += 1) {
      const customer = orderOwners[index];
      const dayOffset = SPAN_DAYS - Math.round((index * (SPAN_DAYS - 2)) / (orderOwners.length - 1));
      const placedAt = daysBefore(dayOffset, intBetween(9, 17) * HOUR + intBetween(0, 59) * MINUTE);
      const placedYear = new Date(placedAt).getUTCFullYear();
      const reference = `FT-${placedYear}-${String(1000 + index * 7).padStart(4, "0")}`;

      // Basket shape.
      const roll = rng();
      let tireQty = 4;
      let includeStorage = false;
      let includeInstall = true;
      let fulfilment = "install";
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
      const lines = [];

      if (tire) {
        lines.push({
          product: tire,
          qty: tireQty,
          unitPriceCents: tire.priceCents,
          unitCostCents: tire.costCents,
        });
      }
      if (includeInstall && tireQty > 0) {
        lines.push({
          product: installService,
          qty: tireQty,
          unitPriceCents: installService.priceCents,
          unitCostCents: null,
        });
      }
      if (includeStorage) {
        lines.push({
          product: storageService,
          qty: 1,
          unitPriceCents: storageService.priceCents,
          unitCostCents: null,
        });
      }
      if (tireQty === 0 && !includeStorage) {
        lines.push({
          product: changeoverService,
          qty: 4,
          unitPriceCents: changeoverService.priceCents,
          unitCostCents: null,
        });
      }

      for (const line of lines) {
        line.lineSubtotalCents = line.qty * line.unitPriceCents;
        line.lineDiscountCents = 0;
      }

      const subtotalCents = lines.reduce((total, line) => total + line.lineSubtotalCents, 0);

      // Discounts, drawn from the same promotions the engine will evaluate.
      const discounts = [];
      const tireLine = lines.find((line) => line.product.kind === "tire");

      if (customer?.accountType === "trade") {
        const amount = percentOfBps(subtotalCents, 1000);
        discounts.push({
          promotionId: promo.tradeStanding,
          code: null,
          label: "Trade account — 10%",
          amountCents: amount,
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

      let discountTotalCents = discounts.reduce((total, d) => total + d.amountCents, 0);
      if (discountTotalCents > subtotalCents) {
        // Never let a demo order price out below zero.
        discountTotalCents = subtotalCents;
      }

      for (const line of lines) {
        line.lineTotalCents = line.lineSubtotalCents - line.lineDiscountCents;
      }

      const ecoFeeCents = tireQty * ECO_FEE_CENTS_PER_TIRE;
      const installLine = lines.find((line) => line.product.category === "install");
      const installationCents = installLine ? installLine.lineTotalCents : 0;
      const taxableCents = subtotalCents - discountTotalCents + ecoFeeCents;
      const taxCents = taxOn(taxableCents);
      const totalCents = taxableCents + taxCents;

      // Status follows age: recent orders are still in flight, old ones are
      // done. Assigned from a fixed table rather than by chance so every
      // status the admin filters on is guaranteed to be represented.
      const fromNewest = orderOwners.length - 1 - index;
      const status =
        RECENT_STATUSES[fromNewest] ?? OLDER_STATUS_EXCEPTIONS[index] ?? "fulfilled";

      const cancelled = status === "cancelled";
      const paidAt = cancelled || status === "pending" ? null : placedAt + intBetween(1, 20) * MINUTE;
      const fulfilledAt =
        status === "fulfilled" || status === "refunded"
          ? placedAt + intBetween(1, 6) * DAY + intBetween(1, 7) * HOUR
          : null;

      const vehicle = customer?.vehicles?.[0] ?? null;
      const orderId = Number(
        insertOrder.run({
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
          notes: chance(0.15) ? pick([
            "Customer will drop the vehicle the night before.",
            "TPMS sensors checked, all four reading.",
            "Asked for the old set back in the trunk.",
            "Wheel lock key is in the glovebox.",
          ]) : null,
          placedAt,
          paidAt,
          fulfilledAt,
          cancelledAt: cancelled ? placedAt + intBetween(2, 48) * HOUR : null,
          externalRef: null,
          syncedAt: null,
          syncState: "local",
          createdAt: placedAt,
          updatedAt: fulfilledAt ?? paidAt ?? placedAt,
        }).lastInsertRowid,
      );
      bump("orders");

      for (const line of lines) {
        insertOrderLine.run({
          orderId,
          productId: line.product.id,
          sku: line.product.sku,
          name: line.product.name,
          kind: line.product.kind,
          category: line.product.category,
          brandSlug: line.product.brandSlug ?? null,
          sizeCode: line.product.sizeCode ?? null,
          loadIndex: line.product.loadIndex ?? null,
          speedRating: line.product.speedRating ?? null,
          qty: line.qty,
          unitPriceCents: line.unitPriceCents,
          lineSubtotalCents: line.lineSubtotalCents,
          lineDiscountCents: line.lineDiscountCents,
          lineTotalCents: line.lineTotalCents,
          unitCostCents: line.unitCostCents ?? null,
          createdAt: placedAt,
          updatedAt: placedAt,
        });
        bump("order_lines");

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
        insertOrderDiscount.run({
          orderId,
          promotionId: discount.promotionId,
          code: discount.code,
          label: discount.label,
          amountCents: discount.amountCents,
          scope: discount.scope,
          sku: discount.sku,
          createdAt: placedAt,
          updatedAt: placedAt,
        });
        bump("order_discounts");
      }

      orders.push({
        id: orderId,
        reference,
        customer,
        placedAt,
        status,
        totalCents,
        discounts,
        vehicle,
        fulfilment,
        includeStorage,
        tireQty,
        tire,
      });
    }

    /* ── promotion redemptions and usage counters ──────────────────────── */

    const insertRedemption = database.prepare(`
      INSERT INTO promotion_redemptions (promotion_id, coupon_id, order_id, user_id, code, amount_cents, redeemed_at, created_at, updated_at)
      VALUES (@promotionId, @couponId, @orderId, @userId, @code, @amountCents, @redeemedAt, @createdAt, @updatedAt)
    `);
    const couponByCode = new Map(
      database.prepare("SELECT id, code FROM coupons").all().map((row) => [row.code, row.id]),
    );

    for (const order of orders) {
      if (order.status === "cancelled") continue;
      for (const discount of order.discounts) {
        insertRedemption.run({
          promotionId: discount.promotionId,
          couponId: discount.code ? couponByCode.get(discount.code) ?? null : null,
          orderId: order.id,
          userId: order.customer?.id ?? null,
          code: discount.code,
          amountCents: discount.amountCents,
          redeemedAt: order.placedAt,
          createdAt: order.placedAt,
          updatedAt: order.placedAt,
        });
        bump("promotion_redemptions");
      }
    }

    // Keep the denormalised counters honest with the ledger above.
    database.exec(`
      UPDATE promotions SET usage_count = (
        SELECT count(*) FROM promotion_redemptions r WHERE r.promotion_id = promotions.id
      );
      UPDATE coupons SET usage_count = (
        SELECT count(*) FROM promotion_redemptions r WHERE r.coupon_id = coupons.id
      );
    `);

    /* ── storage contracts ─────────────────────────────────────────────── */

    const insertStorage = database.prepare(`
      INSERT INTO storage_contracts (
        reference, user_id, vehicle_id, order_id, bay, season, tire_count, tire_description,
        size_code, tread_depths, starts_at, ends_at, status, price_cents, auto_renew,
        reminder_sent_at, notes, created_at, updated_at
      ) VALUES (
        @reference, @userId, @vehicleId, @orderId, @bay, @season, @tireCount, @tireDescription,
        @sizeCode, @treadDepths, @startsAt, @endsAt, @status, @priceCents, @autoRenew,
        @reminderSentAt, @notes, @createdAt, @updatedAt
      )
    `);

    // Ontario seasons: winter rubber goes on in November and comes off in
    // April, so in September the racks hold winter sets waiting to go back on.
    const SPRING_INTAKE = daysBefore(147); // mid-April
    const AUTUMN_RELEASE = daysAfter(63); // mid-November
    const LAST_AUTUMN_INTAKE = daysBefore(302);
    const LAST_SPRING_RELEASE = daysBefore(150);

    const storageOrders = orders.filter((o) => o.includeStorage && o.status !== "cancelled");
    const storageContracts = [];
    const baysUsed = new Set();
    const nextBay = (index) => {
      let bay;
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

    const STORAGE_PLAN = [
      ...Array.from({ length: 8 }, () => "active"),
      "ready_for_swap",
      "ready_for_swap",
      "completed",
      "awaiting_dropoff",
    ];

    STORAGE_PLAN.forEach((status, index) => {
      const customer = customers[index % customers.length];
      const vehicle = customer.vehicles[index % customer.vehicles.length];
      const linkedOrder = storageOrders[index % Math.max(storageOrders.length, 1)] ?? null;

      let startsAt = SPRING_INTAKE + index * DAY;
      let endsAt = AUTUMN_RELEASE;
      let season = "winter";
      let reminderSentAt = null;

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

      const reference = `STG-${new Date(startsAt).getUTCFullYear()}-${String(20 + index * 3).padStart(4, "0")}`;
      const tireCount = 4;
      const contractId = Number(
        insertStorage.run({
          reference,
          userId: customer.id,
          vehicleId: vehicle?.id ?? null,
          orderId: linkedOrder?.id ?? null,
          bay: nextBay(index),
          season,
          tireCount,
          tireDescription: `${vehicle?.sizeCode ?? "225/65R17"} ${season} set on ${
            chance(0.5) ? "steel" : "alloy"
          } wheels`,
          sizeCode: vehicle?.sizeCode ?? "225/65R17",
          treadDepths: JSON.stringify(
            Array.from({ length: tireCount }, () => intBetween(6, 11)),
          ),
          startsAt,
          endsAt,
          status,
          priceCents: storageService.priceCents,
          autoRenew: bool(index % 3 === 0),
          reminderSentAt,
          notes: index === 0 ? "Customer prefers a Saturday swap." : null,
          createdAt: startsAt,
          updatedAt: reminderSentAt ?? startsAt,
        }).lastInsertRowid,
      );
      storageContracts.push({ id: contractId, customer, vehicle, status, startsAt, endsAt });
      bump("storage_contracts");
    });

    /* ── appointments ──────────────────────────────────────────────────── */

    const insertAppointment = database.prepare(`
      INSERT INTO appointments (
        reference, user_id, vehicle_id, order_id, storage_contract_id, service_product_id,
        type, bay, starts_at, ends_at, duration_minutes, status, customer_note, tech_note,
        assigned_to, created_at, updated_at
      ) VALUES (
        @reference, @userId, @vehicleId, @orderId, @storageContractId, @serviceProductId,
        @type, @bay, @startsAt, @endsAt, @durationMinutes, @status, @customerNote, @techNote,
        @assignedTo, @createdAt, @updatedAt
      )
    `);

    // Bay + start time is unique, so slots come off a fixed grid: four bays,
    // hourly from 08:00 to 16:00 local.
    const slotTaken = new Set();
    const takeSlot = (dayOffsetFromBase, preferredHour) => {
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

    const APPOINTMENT_PLAN = [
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

    const DURATIONS = {
      install: 60,
      changeover: 45,
      storage_dropoff: 30,
      storage_pickup: 30,
      repair: 45,
      inspection: 30,
    };

    APPOINTMENT_PLAN.forEach((plan, index) => {
      const customer = customers[index % customers.length];
      const vehicle = customer.vehicles[index % customer.vehicles.length];
      const slot = takeSlot(plan.dayOffset, 8 + (index % 8));
      if (!slot) return;

      const durationMinutes = DURATIONS[plan.type];
      const linkedStorage =
        plan.type.startsWith("storage") || plan.type === "changeover"
          ? storageContracts[index % storageContracts.length]
          : null;
      const linkedOrder =
        plan.type === "install" ? orders[(index * 5) % orders.length] : null;
      const serviceProduct =
        plan.type === "install"
          ? installService
          : plan.type.startsWith("storage")
            ? storageService
            : changeoverService;

      const startsAt = slot.startsAt;
      const reference = `APT-${new Date(startsAt).getUTCFullYear()}-${String(400 + index * 11).padStart(4, "0")}`;

      insertAppointment.run({
        reference,
        userId: customer.id,
        vehicleId: vehicle?.id ?? null,
        orderId: linkedOrder?.id ?? null,
        storageContractId: linkedStorage?.id ?? null,
        serviceProductId: serviceProduct?.id ?? null,
        type: plan.type,
        bay: slot.bay,
        startsAt,
        endsAt: startsAt + durationMinutes * MINUTE,
        durationMinutes,
        status: plan.status,
        customerNote: chance(0.3)
          ? pick([
              "Running about ten minutes late.",
              "Please check the spare while it is up.",
              "Slow leak in the right rear.",
            ])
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
      });
      bump("appointments");
    });

    /* ── inventory ledger ──────────────────────────────────────────────── */

    const insertMovement = database.prepare(`
      INSERT INTO inventory_movements (
        product_id, sku, delta, reason, balance_after, order_id, reference, user_id,
        unit_cost_cents, note, occurred_at, external_ref, synced_at, sync_state, created_at, updated_at
      ) VALUES (
        @productId, @sku, @delta, @reason, @balanceAfter, @orderId, @reference, @userId,
        @unitCostCents, @note, @occurredAt, @externalRef, @syncedAt, @syncState, @createdAt, @updatedAt
      )
    `);

    /** @type {Array<{product: object, delta: number, reason: string, occurredAt: number, orderId: number|null, reference: string|null, userId: number|null, unitCostCents: number|null, note: string|null}>} */
    const movements = [];

    for (const sale of tireSales) {
      movements.push({
        product: sale.product,
        delta: -sale.qty,
        reason: "sale",
        occurredAt: sale.occurredAt,
        orderId: sale.orderId,
        reference: sale.reference,
        userId: null,
        unitCostCents: sale.product.costCents ?? null,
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
          unitCostCents: sale.product.costCents ?? null,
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
          unitCostCents: product.costCents ?? null,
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
        unitCostCents: product.costCents ?? null,
        note: "Opening stock",
      });
    }

    movements.sort((a, b) => a.occurredAt - b.occurredAt || a.product.id - b.product.id);

    const balances = new Map();
    for (const movement of movements) {
      const balanceAfter = (balances.get(movement.product.id) ?? 0) + movement.delta;
      balances.set(movement.product.id, balanceAfter);
      insertMovement.run({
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
        externalRef: null,
        syncedAt: null,
        syncState: "local",
        createdAt: movement.occurredAt,
        updatedAt: movement.occurredAt,
      });
      bump("inventory_movements");
    }

    // products.stock is a cache of the ledger, so it is written from it.
    const updateStock = database.prepare("UPDATE products SET stock = ? WHERE id = ?");
    for (const product of tireProducts) {
      updateStock.run(balances.get(product.id) ?? 0, product.id);
    }

    /* ── live carts ────────────────────────────────────────────────────── */

    const insertCart = database.prepare(`
      INSERT INTO carts (token, user_id, status, coupon_codes, vehicle_id, fulfilment, converted_order_id, created_at, updated_at)
      VALUES (@token, @userId, @status, @couponCodes, @vehicleId, @fulfilment, @convertedOrderId, @createdAt, @updatedAt)
    `);
    const insertCartLine = database.prepare(`
      INSERT INTO cart_lines (cart_id, product_id, sku, kind, category, brand_slug, qty, unit_price_cents, added_by_promotion_id, created_at, updated_at)
      VALUES (@cartId, @productId, @sku, @kind, @category, @brandSlug, @qty, @unitPriceCents, @addedByPromotionId, @createdAt, @updatedAt)
    `);

    const cartPlan = [
      { token: "demo-cart-signed-in", customer: customers[0], status: "active", ageDays: 0, codes: ["TORCH15"] },
      { token: "demo-cart-anonymous", customer: null, status: "active", ageDays: 1, codes: [] },
      { token: "demo-cart-abandoned", customer: customers[4], status: "abandoned", ageDays: 12, codes: [] },
    ];

    for (const [index, plan] of cartPlan.entries()) {
      const createdAt = daysBefore(plan.ageDays, 11 * HOUR);
      const cartId = Number(
        insertCart.run({
          token: plan.token,
          userId: plan.customer?.id ?? null,
          status: plan.status,
          couponCodes: jsonOrNull(plan.codes),
          vehicleId: plan.customer?.vehicles?.[0]?.id ?? null,
          fulfilment: "install",
          convertedOrderId: null,
          createdAt,
          updatedAt: createdAt,
        }).lastInsertRowid,
      );
      bump("carts");

      const tire = tireProducts[index % tireProducts.length];
      const cartItems = [
        { product: tire, qty: 4 },
        { product: installService, qty: 4 },
      ];
      if (index === 0) cartItems.push({ product: storageService, qty: 1 });

      for (const item of cartItems) {
        insertCartLine.run({
          cartId,
          productId: item.product.id,
          sku: item.product.sku,
          kind: item.product.kind,
          category: item.product.category,
          brandSlug: item.product.brandSlug ?? null,
          qty: item.qty,
          unitPriceCents: item.product.priceCents,
          addedByPromotionId: null,
          createdAt,
          updatedAt: createdAt,
        });
        bump("cart_lines");
      }
    }

    /* ── POS outbox and sync log ───────────────────────────────────────── */

    const insertOutbox = database.prepare(`
      INSERT INTO pos_outbox (entity, entity_id, operation, payload, status, attempts, last_error, available_at, claimed_at, claimed_by, sent_at, dedupe_key, created_at, updated_at)
      VALUES (@entity, @entityId, @operation, @payload, @status, @attempts, @lastError, @availableAt, @claimedAt, @claimedBy, @sentAt, @dedupeKey, @createdAt, @updatedAt)
    `);
    const insertSyncLog = database.prepare(`
      INSERT INTO pos_sync_log (direction, entity, entity_id, external_ref, operation, status, message, payload, duration_ms, outbox_id, occurred_at, created_at, updated_at)
      VALUES (@direction, @entity, @entityId, @externalRef, @operation, @status, @message, @payload, @durationMs, @outboxId, @occurredAt, @createdAt, @updatedAt)
    `);

    const queue = (entity, entityId, operation, payload, status, occurredAt, extra = {}) => {
      const id = Number(
        insertOutbox.run({
          entity,
          entityId,
          operation,
          payload: JSON.stringify(payload),
          status,
          attempts: extra.attempts ?? (status === "failed" ? 3 : status === "sent" ? 1 : 0),
          lastError: extra.lastError ?? null,
          availableAt: occurredAt,
          claimedAt: status === "sent" || status === "failed" ? occurredAt + 2 * MINUTE : null,
          claimedBy: status === "sent" || status === "failed" ? "pos-adapter@dev" : null,
          sentAt: status === "sent" ? occurredAt + 3 * MINUTE : null,
          dedupeKey: `${entity}:${entityId}:${operation}`,
          createdAt: occurredAt,
          updatedAt: occurredAt,
        }).lastInsertRowid,
      );
      bump("pos_outbox");
      return id;
    };

    const recentOrders = orders.slice(-6);
    recentOrders.forEach((order, index) => {
      const status = index === 0 ? "sent" : index === 1 ? "failed" : "pending";
      const outboxId = queue(
        "order",
        order.id,
        "create",
        { reference: order.reference, totalCents: order.totalCents, status: order.status },
        status,
        order.placedAt,
        index === 1 ? { lastError: "POS adapter not configured (ECONNREFUSED 127.0.0.1:9455)" } : {},
      );

      insertSyncLog.run({
        direction: "push",
        entity: "order",
        entityId: order.id,
        externalRef: status === "sent" ? `POS-ORD-${10_000 + index}` : null,
        operation: "create",
        status: status === "sent" ? "ok" : status === "failed" ? "error" : "skipped",
        message:
          status === "sent"
            ? "Order accepted by POS."
            : status === "failed"
              ? "POS adapter not configured (ECONNREFUSED 127.0.0.1:9455)"
              : "Queued, awaiting adapter.",
        payload: JSON.stringify({ reference: order.reference }),
        durationMs: status === "pending" ? null : intBetween(40, 900),
        outboxId,
        occurredAt: order.placedAt + 3 * MINUTE,
        createdAt: order.placedAt + 3 * MINUTE,
        updatedAt: order.placedAt + 3 * MINUTE,
      });
      bump("pos_sync_log");

      if (status === "sent") {
        database
          .prepare("UPDATE orders SET external_ref = ?, synced_at = ?, sync_state = 'synced' WHERE id = ?")
          .run(`POS-ORD-${10_000 + index}`, order.placedAt + 3 * MINUTE, order.id);
      }
    });

    tireProducts.slice(0, 4).forEach((product, index) => {
      queue("product", product.id, "update", { sku: product.sku, priceCents: product.priceCents }, "pending", daysBefore(2, index * HOUR));
      insertSyncLog.run({
        direction: "pull",
        entity: "product",
        entityId: product.id,
        externalRef: null,
        operation: "reconcile",
        status: "skipped",
        message: "No POS credentials configured — reconciliation deferred.",
        payload: null,
        durationMs: 3,
        outboxId: null,
        occurredAt: daysBefore(2, index * HOUR + 5 * MINUTE),
        createdAt: daysBefore(2, index * HOUR + 5 * MINUTE),
        updatedAt: daysBefore(2, index * HOUR + 5 * MINUTE),
      });
      bump("pos_sync_log");
    });

    customers.slice(0, 3).forEach((customer, index) => {
      queue("customer", customer.id, "create", { email: customer.email, name: customer.name }, "pending", daysBefore(4, index * HOUR));
    });

    /* ── audit log ─────────────────────────────────────────────────────── */

    const insertAudit = database.prepare(`
      INSERT INTO audit_log (user_id, actor_email, actor_role, "action", entity, entity_id, summary, "before", "after", ip, occurred_at, created_at, updated_at)
      VALUES (@userId, @actorEmail, @actorRole, @action, @entity, @entityId, @summary, @before, @after, @ip, @occurredAt, @createdAt, @updatedAt)
    `);

    const audit = (actor, action, entity, entityId, summary, before, after, occurredAt) => {
      insertAudit.run({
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
      bump("audit_log");
    };

    orders
      .filter((order) => order.status === "fulfilled")
      .slice(-10)
      .forEach((order, index) => {
        const actor = techs[index % Math.max(techs.length, 1)] ?? owner;
        audit(
          actor,
          "update",
          "order",
          order.id,
          `Marked ${order.reference} fulfilled`,
          { status: "in_service" },
          { status: "fulfilled" },
          order.placedAt + 2 * DAY,
        );
      });

    tireProducts.slice(0, 3).forEach((product, index) => {
      audit(
        owner,
        "update",
        "product",
        product.id,
        `Repriced ${product.sku}`,
        { priceCents: product.priceCents + 1000 },
        { priceCents: product.priceCents },
        daysBefore(70 - index * 9, 16 * HOUR),
      );
    });

    audit(owner, "create", "promotion", promo.winterBundle, "Created winter set price promotion", null, { slug: "winter-set-plus-install-899" }, daysBefore(30, 9 * HOUR));
    audit(owner, "update", "promotion", promo.springChangeover, "Archived spring changeover promotion", { status: "active" }, { status: "archived" }, daysBefore(119, 9 * HOUR));
    audit(owner, "login", "user", owner.id, "Owner signed in", null, null, daysBefore(1, 8 * HOUR));

    storageContracts
      .filter((contract) => contract.status === "ready_for_swap")
      .forEach((contract, index) => {
        audit(
          techs[index % Math.max(techs.length, 1)] ?? owner,
          "update",
          "storage_contract",
          contract.id,
          "Swap reminder sent",
          { status: "active" },
          { status: "ready_for_swap" },
          daysBefore(3, 10 * HOUR),
        );
      });

    return { customers, staffUsers };
  });

  const { customers, staffUsers } = run();

  /* ── summary ───────────────────────────────────────────────────────────*/

  const tables = [
    "brands", "products", "fitment_vehicles", "fitment_sizes", "users", "sessions",
    "addresses", "vehicles", "carts", "cart_lines", "orders", "order_lines",
    "order_discounts", "storage_contracts", "appointments", "promotions",
    "promotion_rules", "coupons", "promotion_redemptions", "inventory_movements",
    "pos_outbox", "pos_sync_log", "audit_log",
  ];

  const rows = tables.map((table) => ({
    table,
    rows: database.prepare(`SELECT count(*) AS n FROM ${table}`).get().n,
  }));

  const nameWidth = Math.max(...rows.map((r) => r.table.length), 5);
  const line = `  +-${"-".repeat(nameWidth)}-+-------+`;

  console.log("");
  console.log(line);
  console.log(`  | ${"table".padEnd(nameWidth)} | rows  |`);
  console.log(line);
  for (const row of rows) {
    console.log(`  | ${row.table.padEnd(nameWidth)} | ${String(row.rows).padStart(5)} |`);
  }
  console.log(line);
  console.log(`  | ${"TOTAL".padEnd(nameWidth)} | ${String(rows.reduce((t, r) => t + r.rows, 0)).padStart(5)} |`);
  console.log(line);

  const revenue = database
    .prepare("SELECT coalesce(sum(total_cents), 0) AS n FROM orders WHERE status IN ('paid','scheduled','in_service','fulfilled')")
    .get().n;
  const repeat = database
    .prepare(`
      SELECT count(*) AS n FROM (
        SELECT user_id FROM orders WHERE user_id IS NOT NULL GROUP BY user_id HAVING count(*) >= 3
      )
    `)
    .get().n;

  console.log("");
  console.log(`  booked revenue      ${money(revenue)}`);
  console.log(`  repeat customers    ${repeat} with 3 or more orders`);
  console.log(`  demo logins         password "demo1234" for every account`);
  console.log(`                      ${staffUsers[0].email}  (owner)`);
  console.log(`                      ${staffUsers[1]?.email ?? "-"}  (staff)`);
  console.log(`                      ${customers[0].email}  (customer)`);

  if (warnings.length > 0) {
    console.log("");
    console.log("  NOTE: seeded with fallback catalogue data — see the warning above.");
  }

  return { counts: Object.fromEntries(rows.map((r) => [r.table, r.rows])) };
}

/* Standalone entry point. */
if (process.argv[1]?.endsWith("seed.mjs")) {
  const { openDatabase } = await import("./db-reset.mjs");
  const database = openDatabase();
  try {
    await seed(database);
  } finally {
    database.close();
  }
}
