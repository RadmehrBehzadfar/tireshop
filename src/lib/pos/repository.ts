/**
 * Fahrenheit Tire — reads that produce canonical POS DTOs.
 *
 * The route handlers and the outbox both need "give me this order as a
 * `PosOrder`", so the queries live here once rather than twice. Everything in
 * this file is read-only; writes stay in the route handlers, where they can be
 * wrapped in a transaction alongside the audit and outbox rows they belong
 * with.
 *
 * better-sqlite3 is synchronous, so these are plain functions. There is no
 * pretend `async` to make them look like network calls they are not.
 */

import { and, asc, desc, eq, gt, inArray, sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

import {
  brands,
  db,
  inventoryMovements,
  orderDiscounts,
  orderLines,
  orders,
  products,
  users,
  vehicles,
  type InventoryMovement,
  type Order,
  type Product,
  type User,
} from "@/db";

import {
  toPosCustomer,
  toPosInventoryLevel,
  toPosInventoryMovement,
  toPosOrder,
  toPosProduct,
  type BrandRef,
  type OrderBundle,
  type PosProjection,
} from "./mapping";
import { encodeCursor, type PosCursor } from "./http";
import type {
  PosCustomer,
  PosInventoryLevel,
  PosInventoryMovement,
  PosOrder,
  PosPage,
  PosProduct,
} from "./types";

/* ────────────────────────────────────────────────────────────────────────────
   Shared paging
   ──────────────────────────────────────────────────────────────────────────*/

export interface PageRequest {
  limit: number;
  cursor: PosCursor | null;
  updatedSince: number | null;
}

/**
 * `(updated_at, id) > (cursor.u, cursor.i)`, written out longhand because
 * row-value comparison is not available in every SQLite build we might land
 * on, and as raw SQL so one helper serves every table's column pair.
 */
function afterCursor(
  updatedAtColumn: SQLiteColumn,
  idColumn: SQLiteColumn,
  cursor: PosCursor,
): SQL {
  return sql`(${updatedAtColumn} > ${cursor.u} or (${updatedAtColumn} = ${cursor.u} and ${idColumn} > ${cursor.i}))`;
}

function toPage<T extends { id: number | null; updatedAt: string }>(
  rows: T[],
  sourceRows: { id: number; updatedAt: number }[],
  limit: number,
): PosPage<T> {
  const hasMore = sourceRows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  const lastSource = hasMore ? sourceRows[limit - 1] : sourceRows[sourceRows.length - 1];
  return {
    data,
    hasMore,
    nextCursor:
      hasMore && lastSource ? encodeCursor({ u: lastSource.updatedAt, i: lastSource.id }) : null,
  };
}

/* ────────────────────────────────────────────────────────────────────────────
   Brands
   ──────────────────────────────────────────────────────────────────────────*/

function brandMap(brandIds: (number | null)[]): Map<number, BrandRef> {
  const ids = [...new Set(brandIds.filter((id): id is number => id != null))];
  if (ids.length === 0) return new Map();
  const rows = db
    .select({ id: brands.id, slug: brands.slug, name: brands.name })
    .from(brands)
    .where(inArray(brands.id, ids))
    .all();
  return new Map(rows.map((row) => [row.id, { slug: row.slug, name: row.name }]));
}

/* ────────────────────────────────────────────────────────────────────────────
   Products
   ──────────────────────────────────────────────────────────────────────────*/

export interface ProductFilters extends PageRequest {
  kind?: "tire" | "service";
  sku?: string;
  /** Omit to return active and archived alike. */
  active?: boolean;
}

export function listPosProducts(
  filters: ProductFilters,
  projection: PosProjection,
): PosPage<PosProduct> {
  const conditions = [];
  if (filters.cursor) conditions.push(afterCursor(products.updatedAt, products.id, filters.cursor));
  if (filters.updatedSince != null) conditions.push(gt(products.updatedAt, filters.updatedSince));
  if (filters.kind) conditions.push(eq(products.kind, filters.kind));
  if (filters.sku) conditions.push(eq(products.sku, filters.sku));
  if (filters.active !== undefined) conditions.push(eq(products.active, filters.active));

  const rows = db
    .select()
    .from(products)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(asc(products.updatedAt), asc(products.id))
    .limit(filters.limit + 1)
    .all();

  const lookup = brandMap(rows.map((row) => row.brandId));
  const dtos = rows.map((row) =>
    toPosProduct(row, row.brandId != null ? (lookup.get(row.brandId) ?? null) : null, projection),
  );

  return toPage(dtos, rows, filters.limit);
}

export function getPosProduct(productId: number, projection: PosProjection): PosProduct | null {
  const row = db.select().from(products).where(eq(products.id, productId)).get();
  if (!row) return null;
  const lookup = brandMap([row.brandId]);
  return toPosProduct(
    row,
    row.brandId != null ? (lookup.get(row.brandId) ?? null) : null,
    projection,
  );
}

/** Resolve a product from whichever identifier the POS happened to send. */
export function findProduct(reference: {
  productId?: number;
  externalRef?: string;
  sku?: string;
}): Product | null {
  if (reference.productId != null) {
    const byId = db.select().from(products).where(eq(products.id, reference.productId)).get();
    if (byId) return byId;
  }
  if (reference.externalRef != null) {
    const byRef = db
      .select()
      .from(products)
      .where(eq(products.externalRef, reference.externalRef))
      .get();
    if (byRef) return byRef;
  }
  if (reference.sku != null) {
    const bySku = db.select().from(products).where(eq(products.sku, reference.sku)).get();
    if (bySku) return bySku;
  }
  return null;
}

/* ────────────────────────────────────────────────────────────────────────────
   Inventory
   ──────────────────────────────────────────────────────────────────────────*/

function lastMovementMap(productIds: number[]): Map<number, number> {
  if (productIds.length === 0) return new Map();
  const rows = db
    .select({
      productId: inventoryMovements.productId,
      lastAt: sql<number>`max(${inventoryMovements.occurredAt})`,
    })
    .from(inventoryMovements)
    .where(inArray(inventoryMovements.productId, productIds))
    .groupBy(inventoryMovements.productId)
    .all();
  return new Map(rows.map((row) => [row.productId, row.lastAt]));
}

export interface InventoryFilters extends PageRequest {
  sku?: string;
  /** Services carry no shelf stock; excluded by default. */
  includeServices?: boolean;
}

export function listPosInventoryLevels(
  filters: InventoryFilters,
  projection: PosProjection,
): PosPage<PosInventoryLevel> {
  const conditions = [];
  if (filters.cursor) conditions.push(afterCursor(products.updatedAt, products.id, filters.cursor));
  if (filters.updatedSince != null) conditions.push(gt(products.updatedAt, filters.updatedSince));
  if (filters.sku) conditions.push(eq(products.sku, filters.sku));
  if (!filters.includeServices) conditions.push(eq(products.kind, "tire"));

  const rows = db
    .select()
    .from(products)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(asc(products.updatedAt), asc(products.id))
    .limit(filters.limit + 1)
    .all();

  const movements = lastMovementMap(rows.map((row) => row.id));
  const dtos = rows.map((row) =>
    toPosInventoryLevel(row, movements.get(row.id) ?? null, projection),
  );

  return toPage(dtos, rows, filters.limit);
}

export function getPosInventoryLevel(
  productId: number,
  projection: PosProjection,
): PosInventoryLevel | null {
  const row = db.select().from(products).where(eq(products.id, productId)).get();
  if (!row) return null;
  const movements = lastMovementMap([row.id]);
  return toPosInventoryLevel(row, movements.get(row.id) ?? null, projection);
}

export function getPosInventoryMovement(
  movementId: number,
  projection: PosProjection,
): PosInventoryMovement | null {
  const row = db
    .select()
    .from(inventoryMovements)
    .where(eq(inventoryMovements.id, movementId))
    .get();
  if (!row) return null;
  return hydrateMovement(row, projection);
}

export function hydrateMovement(
  movement: InventoryMovement,
  projection: PosProjection,
): PosInventoryMovement {
  const product = db
    .select({ externalRef: products.externalRef })
    .from(products)
    .where(eq(products.id, movement.productId))
    .get();

  const order =
    movement.orderId != null
      ? db
          .select({ reference: orders.reference })
          .from(orders)
          .where(eq(orders.id, movement.orderId))
          .get()
      : undefined;

  return toPosInventoryMovement(
    movement,
    {
      productExternalRef: product?.externalRef ?? null,
      orderReference: order?.reference ?? null,
    },
    projection,
  );
}

/* ────────────────────────────────────────────────────────────────────────────
   Customers
   ──────────────────────────────────────────────────────────────────────────*/

export interface CustomerFilters extends PageRequest {
  /** Defaults to customers only — staff logins are not the POS's business. */
  role?: "customer" | "staff" | "owner" | "all";
  email?: string;
}

export function listPosCustomers(filters: CustomerFilters): PosPage<PosCustomer> {
  const conditions = [];
  if (filters.cursor) conditions.push(afterCursor(users.updatedAt, users.id, filters.cursor));
  if (filters.updatedSince != null) conditions.push(gt(users.updatedAt, filters.updatedSince));
  if (filters.email) conditions.push(eq(users.email, filters.email.trim().toLowerCase()));
  const role = filters.role ?? "customer";
  if (role !== "all") conditions.push(eq(users.role, role));

  const rows = db
    .select()
    .from(users)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(asc(users.updatedAt), asc(users.id))
    .limit(filters.limit + 1)
    .all();

  return toPage(rows.map(toPosCustomer), rows, filters.limit);
}

export function getPosCustomer(userId: number): PosCustomer | null {
  const row = db.select().from(users).where(eq(users.id, userId)).get();
  return row ? toPosCustomer(row) : null;
}

export function findUser(reference: {
  id?: number;
  externalRef?: string;
  email?: string;
}): User | null {
  if (reference.id != null) {
    const byId = db.select().from(users).where(eq(users.id, reference.id)).get();
    if (byId) return byId;
  }
  if (reference.externalRef != null) {
    const byRef = db.select().from(users).where(eq(users.externalRef, reference.externalRef)).get();
    if (byRef) return byRef;
  }
  if (reference.email != null) {
    const byEmail = db
      .select()
      .from(users)
      .where(eq(users.email, reference.email.trim().toLowerCase()))
      .get();
    if (byEmail) return byEmail;
  }
  return null;
}

/* ────────────────────────────────────────────────────────────────────────────
   Orders
   ──────────────────────────────────────────────────────────────────────────*/

/** Everything a `PosOrder` needs, gathered for one or many orders at a time. */
function hydrateOrders(orderRows: Order[]): OrderBundle[] {
  if (orderRows.length === 0) return [];
  const orderIds = orderRows.map((row) => row.id);

  const lineRows = db
    .select()
    .from(orderLines)
    .where(inArray(orderLines.orderId, orderIds))
    .orderBy(asc(orderLines.orderId), asc(orderLines.id))
    .all();

  const discountRows = db
    .select()
    .from(orderDiscounts)
    .where(inArray(orderDiscounts.orderId, orderIds))
    .orderBy(asc(orderDiscounts.orderId), asc(orderDiscounts.id))
    .all();

  const userIds = [...new Set(orderRows.map((row) => row.userId).filter((id): id is number => id != null))];
  const userRefs = new Map<number, string | null>(
    userIds.length > 0
      ? db
          .select({ id: users.id, externalRef: users.externalRef })
          .from(users)
          .where(inArray(users.id, userIds))
          .all()
          .map((row) => [row.id, row.externalRef])
      : [],
  );

  const vehicleIds = [
    ...new Set(orderRows.map((row) => row.vehicleId).filter((id): id is number => id != null)),
  ];
  const vehicleRows =
    vehicleIds.length > 0
      ? db.select().from(vehicles).where(inArray(vehicles.id, vehicleIds)).all()
      : [];
  const vehicleById = new Map(vehicleRows.map((row) => [row.id, row]));

  const productIds = [
    ...new Set(lineRows.map((row) => row.productId).filter((id): id is number => id != null)),
  ];
  const productRefs = new Map<number, string | null>(
    productIds.length > 0
      ? db
          .select({ id: products.id, externalRef: products.externalRef })
          .from(products)
          .where(inArray(products.id, productIds))
          .all()
          .map((row) => [row.id, row.externalRef])
      : [],
  );

  return orderRows.map((order) => ({
    order,
    lines: lineRows.filter((line) => line.orderId === order.id),
    discounts: discountRows.filter((discount) => discount.orderId === order.id),
    customerExternalRef: order.userId != null ? (userRefs.get(order.userId) ?? null) : null,
    vehicle: order.vehicleId != null ? (vehicleById.get(order.vehicleId) ?? null) : null,
    productExternalRefs: productRefs,
  }));
}

export interface OrderFilters extends PageRequest {
  status?: string;
  reference?: string;
  /** Only orders placed on or after this instant, unix ms. */
  placedSince?: number | null;
  channel?: "web" | "pos" | "all";
}

export function listPosOrders(filters: OrderFilters, projection: PosProjection): PosPage<PosOrder> {
  const conditions = [];
  if (filters.cursor) conditions.push(afterCursor(orders.updatedAt, orders.id, filters.cursor));
  if (filters.updatedSince != null) conditions.push(gt(orders.updatedAt, filters.updatedSince));
  if (filters.status) conditions.push(eq(orders.status, filters.status));
  if (filters.reference) conditions.push(eq(orders.reference, filters.reference));
  if (filters.placedSince != null) conditions.push(gt(orders.placedAt, filters.placedSince));
  if (filters.channel === "pos") conditions.push(sql`${orders.externalRef} is not null`);
  if (filters.channel === "web") conditions.push(sql`${orders.externalRef} is null`);

  const rows = db
    .select()
    .from(orders)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(asc(orders.updatedAt), asc(orders.id))
    .limit(filters.limit + 1)
    .all();

  const dtos = hydrateOrders(rows).map((bundle) => toPosOrder(bundle, projection));
  return toPage(dtos, rows, filters.limit);
}

export function getPosOrder(orderId: number, projection: PosProjection): PosOrder | null {
  const row = db.select().from(orders).where(eq(orders.id, orderId)).get();
  if (!row) return null;
  const [bundle] = hydrateOrders([row]);
  return bundle ? toPosOrder(bundle, projection) : null;
}

export function findOrder(reference: {
  id?: number;
  externalRef?: string;
  reference?: string;
}): Order | null {
  if (reference.id != null) {
    const byId = db.select().from(orders).where(eq(orders.id, reference.id)).get();
    if (byId) return byId;
  }
  if (reference.externalRef != null) {
    const byRef = db
      .select()
      .from(orders)
      .where(eq(orders.externalRef, reference.externalRef))
      .get();
    if (byRef) return byRef;
  }
  if (reference.reference != null) {
    const byReference = db
      .select()
      .from(orders)
      .where(eq(orders.reference, reference.reference))
      .get();
    if (byReference) return byReference;
  }
  return null;
}

/**
 * The next free `FT-POS-nnnn` reference for a counter sale.
 *
 * Web orders use `FT-<year>-nnnn`; a distinct prefix means an order's origin
 * is legible on a printed invoice without a lookup.
 */
export function nextPosOrderReference(externalRef: string): string {
  const digits = externalRef.replace(/\D+/g, "").slice(-6);
  const seed = digits !== "" ? digits.padStart(4, "0") : "0001";
  let candidate = `FT-POS-${seed}`;
  let suffix = 1;
  while (db.select({ id: orders.id }).from(orders).where(eq(orders.reference, candidate)).get()) {
    candidate = `FT-POS-${seed}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

/** Most recently touched orders, for the admin page's context strip. */
export function recentOrderReferences(limit: number): { reference: string; updatedAt: number }[] {
  return db
    .select({ reference: orders.reference, updatedAt: orders.updatedAt })
    .from(orders)
    .orderBy(desc(orders.updatedAt))
    .limit(limit)
    .all();
}
