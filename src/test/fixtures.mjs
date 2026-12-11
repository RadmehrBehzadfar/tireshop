/**
 * Minimal valid rows, inserted through drizzle into the test database.
 *
 * Every factory takes overrides for any column and returns what a test needs
 * to refer to the row again (ids, references, the plaintext of anything the
 * database only stores hashed). Defaults are the smallest row the schema's
 * NOT NULL and CHECK constraints accept, plus whatever the code reading it
 * cannot do without — nothing more, so a test states what it depends on.
 *
 * Nothing here decides behaviour: fixtures write rows, the code under test
 * does the rest. In particular, orders are written as they would sit in the
 * database, not by placing them — use the real checkout action when the
 * checkout is what is being tested.
 *
 * Like everything under src/test, this module loads project code with
 * `await import()`, so ./setup.mjs has registered the loader first.
 */

import { randomBytes } from "node:crypto";

import { eq, sql } from "drizzle-orm";

import { cookieJar } from "./next-stubs.mjs";

/** The password every fixture account has unless a test says otherwise. */
export const DEFAULT_PASSWORD = "Swap-every-season-2026";

/** Tire defaults: the one size the whole kit is modelled on. */
const TIRE = {
  width: 225,
  aspect: 65,
  rim: 17,
  sizeCode: "225/65R17",
  loadIndex: "102",
  speedRating: "H",
};

/** Monotonic within a file, so every default slug, SKU and email is unique. */
let sequence = 0;
const next = () => (sequence += 1);

let modules = null;

async function app() {
  if (!modules) {
    const [dbModule, password, tokens, references] = await Promise.all([
      import("@/db"),
      import("@/lib/auth/password"),
      import("@/lib/platform/tokens"),
      import("@/lib/platform/references"),
    ]);
    modules = { ...dbModule, ...password, ...tokens, ...references };
  }
  return modules;
}

/** `insert(...).returning()` gives an array; a fixture wants the one row. */
async function insertOne(table, values) {
  const { db } = await app();
  const [row] = await db.insert(table).values(values).returning();
  return row;
}

/* ────────────────────────────────────────────────────────────────────────────
   People
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * A user. `role` is "customer" (default), "staff" or "owner". The password is
 * hashed with the app's own hashPassword(), so a real sign-in works with it;
 * pass `password: null` to skip the ~60 ms hash when nobody will sign in.
 *
 * Returns the row plus `password` (the plaintext, or null).
 */
export async function createUser({ role = "customer", password = DEFAULT_PASSWORD, ...overrides } = {}) {
  const { users, hashPassword } = await app();
  const n = next();
  const credential = password === null
    ? { passwordHash: "00".repeat(64), passwordSalt: "00".repeat(16) }
    : await hashPassword(password);

  const row = await insertOne(users, {
    email: `${role}${n}@example.test`,
    name: `${role[0].toUpperCase()}${role.slice(1)} ${n}`,
    role,
    ...credential,
    ...overrides,
  });
  return { ...row, password };
}

/** A saved vehicle on a customer's account. */
export async function seedVehicle({ userId, ...overrides }) {
  const { vehicles } = await app();
  requireId(userId, "seedVehicle needs a userId");
  return insertOne(vehicles, {
    userId,
    year: 2021,
    make: "Toyota",
    model: "RAV4",
    sizeCode: TIRE.sizeCode,
    ...overrides,
  });
}

/** A saved address on a customer's account. */
export async function seedAddress({ userId, ...overrides }) {
  const { addresses } = await app();
  requireId(userId, "seedAddress needs a userId");
  return insertOne(addresses, {
    userId,
    line1: "100 Main Street",
    city: "Markham",
    postalCode: "L3R 0A1",
    ...overrides,
  });
}

/* ────────────────────────────────────────────────────────────────────────────
   Catalogue
   ──────────────────────────────────────────────────────────────────────────*/

/** A brand, found by slug or created. House brand "torch" by default. */
export async function seedBrand({ slug = "torch", name, ...overrides } = {}) {
  const { db, brands } = await app();
  const [existing] = await db.select().from(brands).where(eq(brands.slug, slug)).limit(1);
  if (existing) return existing;
  return insertOne(brands, { slug, name: name ?? titleCase(slug), ...overrides });
}

/**
 * A product. `kind: "tire"` (default) gets a full 225/65R17 spec and a brand;
 * `kind: "service"` gets neither, and no stock unless asked.
 */
export async function seedProduct({ kind = "tire", brand, ...overrides } = {}) {
  const { products } = await app();
  const n = next();

  if (kind === "service") {
    return insertOne(products, {
      kind,
      sku: `SVC-TEST-${n}`,
      slug: `service-${n}`,
      name: `Test service ${n}`,
      category: "install",
      unit: "per vehicle",
      priceCents: 2500,
      stock: 0,
      ...overrides,
    });
  }

  const brandRow = typeof brand === "number" ? { id: brand } : await seedBrand(brand ?? {});
  return insertOne(products, {
    kind,
    sku: `TRC-TEST-${n}`,
    slug: `torch-test-${n}`,
    name: `Torch Test ${n}`,
    line: "W-1 Winter",
    brandId: brandRow.id,
    category: "winter",
    treadPattern: "winter",
    unit: "per tire",
    priceCents: 19995,
    stock: 20,
    ...TIRE,
    ...overrides,
  });
}

/* ────────────────────────────────────────────────────────────────────────────
   Carts
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * A cart with lines. Each line is `{ product, qty?, unitPriceCents? }`, where
 * `product` is a row from seedProduct(); the line copies the denormalised
 * columns the pricing engine reads and defaults to the catalogue price.
 *
 * With `cookie` (default true) the cart's token is set as the fh_cart cookie
 * in the CURRENT request's browser — the default one, or the one runAs() is
 * using — so the cart actions find it.
 *
 * Returns `{ cartId, token, lineIds }`.
 */
export async function seedCart({ lines = [], cookie = true, ...overrides } = {}) {
  const { db, carts, cartLines } = await app();
  const token = overrides.token ?? randomBytes(24).toString("base64url");

  const cart = await insertOne(carts, { token, status: "active", fulfilment: "pickup", ...overrides });

  const lineIds = [];
  for (const line of lines) {
    const { product, qty = 4, unitPriceCents, ...rest } = line;
    if (!product) throw new Error("seedCart: each line needs a `product` row");
    const brandSlug = product.brandId ? await brandSlugOf(product.brandId) : null;
    const [row] = await db
      .insert(cartLines)
      .values({
        cartId: cart.id,
        productId: product.id,
        sku: product.sku,
        kind: product.kind,
        category: product.category,
        brandSlug,
        qty,
        unitPriceCents: unitPriceCents ?? product.priceCents,
        ...rest,
      })
      .returning({ id: cartLines.id });
    lineIds.push(row.id);
  }

  if (cookie) cookieJar.set(CART_COOKIE, token);
  return { cartId: cart.id, token, lineIds };
}

/* ────────────────────────────────────────────────────────────────────────────
   Orders
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * An order as it would sit in the database, with lines. Each line is
 * `{ product, qty?, unitPriceCents? }` or a plain object with sku/name/kind/
 * category. Money is worked out from the lines at 13% HST unless given.
 *
 * `guestAccess: true` also mints a guest confirmation token: the database gets
 * its hash, the test gets the plaintext as `accessToken`.
 *
 * Returns `{ id, reference, lineIds, accessToken, row }`.
 */
export async function seedOrder({ lines = [], guestAccess = false, taxRate = 0.13, ...overrides } = {}) {
  const { db, orders, orderLines, orderReference, hashToken, randomToken } = await app();
  const now = Date.now();

  const built = [];
  for (const line of lines) {
    const { product, qty = 4, unitPriceCents, ...rest } = line;
    const unit = unitPriceCents ?? product?.priceCents ?? 0;
    const subtotal = unit * qty;
    built.push({
      productId: product?.id ?? null,
      sku: product?.sku ?? rest.sku ?? `SKU-${next()}`,
      name: product?.name ?? rest.name ?? "Test line",
      kind: product?.kind ?? rest.kind ?? "tire",
      category: product?.category ?? rest.category ?? "winter",
      brandSlug: product?.brandId ? await brandSlugOf(product.brandId) : null,
      sizeCode: product?.sizeCode ?? null,
      loadIndex: product?.loadIndex ?? null,
      speedRating: product?.speedRating ?? null,
      qty,
      unitPriceCents: unit,
      lineSubtotalCents: subtotal,
      lineTotalCents: subtotal,
      unitCostCents: product?.costCents ?? null,
      ...rest,
    });
  }

  const subtotalCents = overrides.subtotalCents ?? built.reduce((sum, line) => sum + line.lineTotalCents, 0);
  const taxCents = overrides.taxCents ?? Math.round(subtotalCents * taxRate);
  const totalCents = overrides.totalCents ?? subtotalCents + taxCents;
  const accessToken = guestAccess ? randomToken() : null;

  const order = await insertOne(orders, {
    reference: orderReference(),
    email: "sarah@example.test",
    name: "Sarah Brown",
    phone: "416-555-0134",
    status: "pending",
    paymentStatus: "unpaid",
    fulfilment: "pickup",
    placedAt: now,
    accessTokenHash: accessToken ? hashToken(accessToken) : null,
    ...overrides,
    subtotalCents,
    taxCents,
    totalCents,
  });

  const lineIds = [];
  for (const line of built) {
    const [row] = await db
      .insert(orderLines)
      .values({ orderId: order.id, ...line })
      .returning({ id: orderLines.id });
    lineIds.push(row.id);
  }

  return { id: order.id, reference: order.reference, lineIds, accessToken, row: order };
}

/**
 * A payment row, for tests of code that reads one. Code that CREATES payments
 * must be tested through the payment provider instead.
 */
export async function seedPayment({ orderId, ...overrides }) {
  const { payments } = await app();
  requireId(orderId, "seedPayment needs an orderId");
  const now = Date.now();
  return insertOne(payments, {
    provider: "simulated",
    reference: `sim_test_${next()}`,
    orderId,
    amountCents: 0,
    state: "authorised",
    authorisedAt: now,
    expiresAt: now + 7 * 24 * 60 * 60 * 1000,
    ...overrides,
  });
}

/* ────────────────────────────────────────────────────────────────────────────
   Promotions
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * A promotion with its rules and, optionally, a coupon.
 *
 * Default: an automatic 10% off the whole order. `percentBps` changes the
 * percentage; `rules` replaces the rule rows entirely (promotionId is filled
 * in). `coupon` is a code string or a coupons row's overrides; giving one also
 * makes the promotion `requiresCode` unless the test says otherwise.
 *
 * Returns `{ promotionId, couponId, code, row }`.
 */
export async function seedPromotion({ rules, percentBps = 1000, coupon, ...overrides } = {}) {
  const { db, promotions, promotionRules } = await app();
  const n = next();

  const promotion = await insertOne(promotions, {
    slug: `promotion-${n}`,
    name: `Test promotion ${n}`,
    type: "percent_off",
    requiresCode: coupon !== undefined,
    ...overrides,
  });

  const ruleRows = rules ?? [
    { ruleType: "target", scope: "order", selectorKind: "any" },
    { ruleType: "benefit", benefitKind: "percent", percentBps, applyTo: "order" },
  ];
  if (ruleRows.length > 0) {
    await db.insert(promotionRules).values(ruleRows.map((rule) => ({ promotionId: promotion.id, ...rule })));
  }

  let couponRow = null;
  if (coupon !== undefined) {
    const fields = typeof coupon === "string" ? { code: coupon } : coupon;
    couponRow = await seedCoupon({ promotionId: promotion.id, ...fields });
  }

  return { promotionId: promotion.id, couponId: couponRow?.id ?? null, code: couponRow?.code ?? null, row: promotion };
}

/** A coupon code on an existing promotion. Codes are stored uppercase, as the app looks them up. */
export async function seedCoupon({ promotionId, code, ...overrides }) {
  const { coupons } = await app();
  requireId(promotionId, "seedCoupon needs a promotionId");
  return insertOne(coupons, { promotionId, code: (code ?? `TEST${next()}`).toUpperCase(), ...overrides });
}

/* ────────────────────────────────────────────────────────────────────────────
   Storage and appointments
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * A storage contract, "active" (tires on the rack) by default. The reference
 * is drawn from storage_reference_seq, as the app draws it.
 */
export async function seedStorageContract({ userId, ...overrides }) {
  const { storageContracts, storageReference } = await app();
  requireId(userId, "seedStorageContract needs a userId");
  const now = Date.now();
  const n = next();
  return insertOne(storageContracts, {
    reference: storageReference(await nextval("storage_reference_seq"), new Date(now).getFullYear()),
    userId,
    bay: `B-${String(n).padStart(2, "0")}-01`,
    season: "winter",
    tireCount: 4,
    sizeCode: TIRE.sizeCode,
    startsAt: now,
    endsAt: now + 180 * 24 * 60 * 60 * 1000,
    status: "active",
    priceCents: 12000,
    ...overrides,
  });
}

/**
 * An appointment, "booked" by default, an hour from tomorrow 09:00 local on
 * bay 1 unless given. The reference comes from appointment_reference_seq.
 */
export async function seedAppointment(overrides = {}) {
  const { appointments, appointmentReference } = await app();
  const tomorrowNine = new Date();
  tomorrowNine.setDate(tomorrowNine.getDate() + 1);
  tomorrowNine.setHours(9, 0, 0, 0);

  const startsAt = overrides.startsAt ?? tomorrowNine.getTime();
  const durationMinutes = overrides.durationMinutes ?? 60;
  return insertOne(appointments, {
    reference: appointmentReference(await nextval("appointment_reference_seq"), new Date(startsAt).getFullYear()),
    type: "install",
    bay: 1,
    startsAt,
    endsAt: startsAt + durationMinutes * 60_000,
    durationMinutes,
    status: "booked",
    ...overrides,
  });
}

/* ────────────────────────────────────────────────────────────────────────────
   Reading back
   ──────────────────────────────────────────────────────────────────────────*/

/** Every row of a drizzle table, in id order (or the first column's, for keyed tables). */
export async function rowsOf(table) {
  const { db } = await app();
  const idColumn = table.id ?? Object.values(table)[0];
  return db.select().from(table).orderBy(idColumn);
}

/** One row by id, or undefined. */
export async function rowOf(table, id) {
  const { db } = await app();
  const [row] = await db.select().from(table).where(eq(table.id, id)).limit(1);
  return row;
}

/* ────────────────────────────────────────────────────────────────────────────
   Internals
   ──────────────────────────────────────────────────────────────────────────*/

/** The cookie names the app uses. src/test/__tests__/harness.test.mjs checks they still match. */
export const SESSION_COOKIE = "fh_session";
export const CART_COOKIE = "fh_cart";

async function nextval(sequenceName) {
  const { db, firstRow } = await app();
  const row = firstRow(await db.execute(sql`select nextval(${sequenceName}::regclass)::int as value`));
  return Number(row.value);
}

async function brandSlugOf(brandId) {
  const { db, brands } = await app();
  const [row] = await db.select({ slug: brands.slug }).from(brands).where(eq(brands.id, brandId)).limit(1);
  return row?.slug ?? null;
}

function requireId(value, message) {
  if (!Number.isInteger(value)) throw new Error(message);
}

function titleCase(slug) {
  return slug.replace(/(^|-)(\w)/g, (_match, dash, letter) => `${dash ? " " : ""}${letter.toUpperCase()}`);
}
