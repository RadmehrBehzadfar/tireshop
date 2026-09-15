/**
 * Fahrenheit Tire — inbound writes from the POS.
 *
 * `POST /api/pos/v1/{products,inventory,orders,customers}` and
 * `POST /api/pos/v1/webhooks` are two doors into the same four operations, so
 * the operations live here and both doors stay thin. A webhook that changes a
 * price and a REST push that changes the same price must not be able to
 * behave differently.
 *
 * Rules this module enforces, every time:
 *   - **Only POS-authoritative fields are written.** The patches come from
 *     `mapping.ts`, which does not have our merchandising columns in its
 *     types at all — a POS cannot overwrite a blurb even by accident.
 *   - **Stock changes are ledger entries.** Every change appends to
 *     `inventory_movements` and carries the running balance; the `stock`
 *     column is only ever set to that balance, never to a number the POS sent.
 *   - **Money on an existing order is never recomputed from a pull.** If the
 *     POS sends totals that disagree with ours, that is a conflict for a
 *     human, not an update.
 *   - **Every write is auditable.** Changed fields go to `audit_log`, and the
 *     exchange goes to `pos_sync_log`.
 */

import { randomBytes, scryptSync } from "node:crypto";

import { eq } from "drizzle-orm";

import {
  auditLog,
  db,
  inventoryMovements,
  orderDiscounts,
  orderLines,
  orders,
  products,
  sqlite,
  users,
  type Order,
  type Product,
  type User,
} from "@/db";
import { ECO_FEE_CENTS_PER_TIRE } from "@/lib/money";

import {
  checkOrderTotals,
  customerPatchFromPos,
  inventoryReasonFromPos,
  orderStatusFromPos,
  productPatchFromPos,
  totalsDiffer,
  type TotalsProblem,
} from "./mapping";
import { recordSyncLog } from "./outbox";
import { findOrder, findProduct, findUser, nextPosOrderReference } from "./repository";
import {
  PosOrderCreateSchema,
  type PosCustomerUpsert,
  type PosEntityName,
  type PosInventoryAdjustment,
  type PosOrderTotals,
  type PosOrderUpsert,
  type PosProductUpsert,
} from "./types";

/* ────────────────────────────────────────────────────────────────────────────
   Remote version bookkeeping

   Out-of-order delivery is normal: a POS retries a webhook while a newer one
   is already in flight, and the older payload lands second. Without a record
   of the highest version we have accepted for a record, that stale payload
   silently reinstates yesterday's price.

   ── Why the table is created here ──────────────────────────────────────────
   Same reason as `pos_idempotency` in ./idempotency.ts: `src/db/schema.ts` and
   `scripts/db-reset.mjs` are a hand-mirrored pair owned by another stream.
   This module owns its own storage until that pair next moves, at which point
   both tables fold in unchanged. The DDL is in docs/POS-INTEGRATION.md.
   ──────────────────────────────────────────────────────────────────────────*/

const REMOTE_VERSION_DDL = `
CREATE TABLE IF NOT EXISTS pos_remote_version (
  entity TEXT NOT NULL,
  entity_id INTEGER NOT NULL,
  version INTEGER NOT NULL,
  external_ref TEXT,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (entity, entity_id)
);
`;

const globalForVersions = globalThis as unknown as { __fahrenheitPosVersions?: true };

function ensureVersionTable(): void {
  if (globalForVersions.__fahrenheitPosVersions) return;
  sqlite.exec(REMOTE_VERSION_DDL);
  globalForVersions.__fahrenheitPosVersions = true;
}

function lastSeenVersion(entity: PosEntityName, entityId: number): number | null {
  ensureVersionTable();
  const row = sqlite
    .prepare("SELECT version FROM pos_remote_version WHERE entity = ? AND entity_id = ?")
    .get(entity, entityId) as { version: number } | undefined;
  return row?.version ?? null;
}

function rememberVersion(
  entity: PosEntityName,
  entityId: number,
  version: number | null,
  externalRef: string | null,
  now: number,
): void {
  if (version == null) return;
  ensureVersionTable();
  sqlite
    .prepare(
      `INSERT INTO pos_remote_version (entity, entity_id, version, external_ref, seen_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (entity, entity_id) DO UPDATE
         SET version = excluded.version,
             external_ref = excluded.external_ref,
             seen_at = excluded.seen_at
       WHERE excluded.version > pos_remote_version.version`,
    )
    .run(entity, entityId, version, externalRef, now);
}

/**
 * The version an inbound payload claims. A POS with its own revision counter
 * sends `version`; one without sends `updatedAt` and we use the millisecond
 * timestamp, which is monotonic enough for the same purpose.
 */
function incomingVersion(payload: { version?: number; updatedAt?: number }): number | null {
  return payload.version ?? payload.updatedAt ?? null;
}

function isStale(
  entity: PosEntityName,
  entityId: number,
  payload: { version?: number; updatedAt?: number },
): boolean {
  const incoming = incomingVersion(payload);
  if (incoming == null) return false;
  const seen = lastSeenVersion(entity, entityId);
  return seen != null && incoming <= seen;
}

/* ────────────────────────────────────────────────────────────────────────────
   Context and audit
   ──────────────────────────────────────────────────────────────────────────*/

export interface IngestContext {
  now: Date;
  /** Which door this came through. Recorded on the audit row. */
  source: "api" | "webhook";
  /** Free-text actor for the audit trail: an API key label, a delivery id. */
  actor: string;
  ip?: string | null;
}

function audit(
  ctx: IngestContext,
  entry: {
    action: string;
    entity: string;
    entityId: number | null;
    summary: string;
    before?: unknown;
    after?: unknown;
  },
): void {
  db.insert(auditLog)
    .values({
      userId: null,
      actorEmail: `pos:${ctx.source}`,
      actorRole: "system",
      action: entry.action,
      entity: entry.entity,
      entityId: entry.entityId,
      summary: entry.summary,
      before: entry.before === undefined ? null : JSON.stringify(entry.before),
      after: entry.after === undefined ? null : JSON.stringify(entry.after),
      ip: ctx.ip ?? null,
      occurredAt: ctx.now.getTime(),
    })
    .run();
}

/* ────────────────────────────────────────────────────────────────────────────
   Products
   ──────────────────────────────────────────────────────────────────────────*/

export type ProductIngestStatus = "updated" | "unchanged" | "unmatched" | "stale";

export interface ProductIngestResult {
  externalRef: string | null;
  sku: string | null;
  productId: number | null;
  status: ProductIngestStatus;
  /** Names of the fields this push actually changed. */
  changed: string[];
  message?: string;
}

/**
 * Apply POS-authoritative product fields.
 *
 * A product the POS knows and we do not is reported `unmatched` rather than
 * created. Creating one here would mean inventing a slug, a category, a tread
 * programme and a blurb — all website-owned merchandising, none of which a
 * till has. The right move is for someone to add it in the admin catalogue
 * and let the next push link it by SKU.
 */
export function applyProductUpserts(
  items: PosProductUpsert[],
  ctx: IngestContext,
): ProductIngestResult[] {
  const nowMs = ctx.now.getTime();
  const results: ProductIngestResult[] = [];

  for (const item of items) {
    const existing: Product | null = findProduct({
      productId: item.id,
      externalRef: item.externalRef,
      sku: item.sku,
    });

    if (!existing) {
      results.push({
        externalRef: item.externalRef ?? null,
        sku: item.sku ?? null,
        productId: null,
        status: "unmatched",
        changed: [],
        message:
          "No product matches that id, externalRef or SKU. Add it to the catalogue here first; " +
          "the website owns which products exist.",
      });
      recordSyncLog({
        direction: "pull",
        entity: "product",
        entityId: null,
        externalRef: item.externalRef ?? null,
        operation: "update",
        status: "skipped",
        message: `Unmatched product ${item.sku ?? item.externalRef ?? "(unidentified)"}.`,
        payload: item,
      });
      continue;
    }

    if (isStale("product", existing.id, item)) {
      results.push({
        externalRef: item.externalRef ?? existing.externalRef,
        sku: existing.sku,
        productId: existing.id,
        status: "stale",
        changed: [],
        message: "A newer version of this product has already been accepted.",
      });
      continue;
    }

    const { patch, changes } = productPatchFromPos(existing, item, nowMs);

    db.update(products).set(patch).where(eq(products.id, existing.id)).run();
    rememberVersion(
      "product",
      existing.id,
      incomingVersion(item),
      item.externalRef ?? existing.externalRef,
      nowMs,
    );

    if (changes.length > 0) {
      audit(ctx, {
        action: "pos.product.updated",
        entity: "products",
        entityId: existing.id,
        summary: `POS updated ${existing.sku}: ${changes.map((c) => c.field).join(", ")}`,
        before: Object.fromEntries(changes.map((c) => [c.field, c.from])),
        after: Object.fromEntries(changes.map((c) => [c.field, c.to])),
      });
    }

    recordSyncLog({
      direction: "pull",
      entity: "product",
      entityId: existing.id,
      externalRef: item.externalRef ?? existing.externalRef,
      operation: "update",
      status: "ok",
      message:
        changes.length > 0
          ? `Applied ${changes.length} field${changes.length === 1 ? "" : "s"} to ${existing.sku}.`
          : `No change to ${existing.sku}.`,
      payload: item,
    });

    results.push({
      externalRef: item.externalRef ?? existing.externalRef,
      sku: existing.sku,
      productId: existing.id,
      status: changes.length > 0 ? "updated" : "unchanged",
      changed: changes.map((change) => change.field),
    });
  }

  return results;
}

/* ────────────────────────────────────────────────────────────────────────────
   Inventory
   ──────────────────────────────────────────────────────────────────────────*/

export type InventoryIngestStatus = "applied" | "unchanged" | "unmatched";

export interface InventoryIngestResult {
  sku: string | null;
  productId: number | null;
  status: InventoryIngestStatus;
  movementId?: number;
  delta?: number;
  balanceAfter?: number;
  message?: string;
  /** Set when the resulting balance is below zero. The count is wrong somewhere. */
  warning?: string;
}

/**
 * Apply stock changes as ledger entries.
 *
 * `delta` is a movement the POS already reasoned about. `onHand` is a
 * physical count, and becomes a `count` movement for the difference — which
 * is the only correct way to reconcile a count against a ledger, because it
 * records *that* the shelf disagreed and by how much.
 *
 * A resulting negative balance is written, not clamped. Negative stock means
 * the shop sold something it did not know it had; hiding that behind a zero
 * turns a signal into a silence.
 */
export function applyInventoryAdjustments(
  items: PosInventoryAdjustment[],
  ctx: IngestContext,
  options: { orderId?: number | null } = {},
): InventoryIngestResult[] {
  const nowMs = ctx.now.getTime();

  // Resolve first, outside the transaction, so an unknown SKU is reported
  // rather than rolling back a batch of perfectly good movements.
  const resolved: { item: PosInventoryAdjustment; product: Product }[] = [];
  const results: InventoryIngestResult[] = [];

  for (const item of items) {
    const product = findProduct({
      productId: item.productId,
      externalRef: item.externalRef,
      sku: item.sku,
    });
    if (!product) {
      results.push({
        sku: item.sku ?? null,
        productId: null,
        status: "unmatched",
        message: "No product matches that id, externalRef or SKU.",
      });
      recordSyncLog({
        direction: "pull",
        entity: "inventory_movement",
        entityId: null,
        externalRef: item.externalRef ?? null,
        operation: "create",
        status: "skipped",
        message: `Unmatched SKU ${item.sku ?? item.externalRef ?? "(unidentified)"}.`,
        payload: item,
      });
      continue;
    }
    resolved.push({ item, product });
  }

  if (resolved.length === 0) return results;

  // Running balances are tracked in memory so two adjustments to the same SKU
  // inside one batch stack correctly instead of both reading the old stock.
  const balances = new Map<number, number>();

  const applied = db.transaction((tx) => {
    const written: InventoryIngestResult[] = [];

    for (const { item, product } of resolved) {
      const current = balances.get(product.id) ?? product.stock;
      const delta = item.delta ?? (item.onHand ?? current) - current;

      if (delta === 0) {
        written.push({
          sku: product.sku,
          productId: product.id,
          status: "unchanged",
          delta: 0,
          balanceAfter: current,
          message: "The count already matches the ledger; no movement written.",
        });
        continue;
      }

      const balanceAfter = current + delta;
      const occurredAt = item.occurredAt ?? nowMs;

      const movement = tx
        .insert(inventoryMovements)
        .values({
          productId: product.id,
          sku: product.sku,
          delta,
          reason: inventoryReasonFromPos(item.reason),
          balanceAfter,
          orderId: options.orderId ?? null,
          reference: item.reference ?? null,
          userId: null,
          unitCostCents: item.unitCostCents ?? null,
          note: item.note ?? `POS ${ctx.source}: ${ctx.actor}`,
          occurredAt,
          externalRef: item.externalRef ?? null,
          // It came from the POS, so as far as this row is concerned the two
          // sides already agree. It must not be pushed back out.
          syncState: "synced",
          syncedAt: nowMs,
          createdAt: nowMs,
          updatedAt: nowMs,
        })
        .returning({ id: inventoryMovements.id })
        .get();

      // The ledger is the record; `stock` is its running balance and is only
      // ever written to that value.
      tx.update(products)
        .set({ stock: balanceAfter, updatedAt: nowMs })
        .where(eq(products.id, product.id))
        .run();

      balances.set(product.id, balanceAfter);

      written.push({
        sku: product.sku,
        productId: product.id,
        status: "applied",
        movementId: movement.id,
        delta,
        balanceAfter,
        ...(balanceAfter < 0
          ? { warning: `On-hand is now ${balanceAfter}. The shelf count and the ledger disagree.` }
          : {}),
      });
    }

    return written;
  });

  for (const entry of applied) {
    if (entry.status === "applied") {
      audit(ctx, {
        action: "pos.inventory.movement",
        entity: "inventory_movements",
        entityId: entry.movementId ?? null,
        summary: `POS moved ${entry.delta} of ${entry.sku} (balance ${entry.balanceAfter})`,
        after: { sku: entry.sku, delta: entry.delta, balanceAfter: entry.balanceAfter },
      });
      recordSyncLog({
        direction: "pull",
        entity: "inventory_movement",
        entityId: entry.movementId ?? null,
        operation: "create",
        status: "ok",
        message: `${entry.sku}: ${entry.delta! > 0 ? "+" : ""}${entry.delta} → ${entry.balanceAfter}`,
        payload: entry,
      });
    }
  }

  return [...results, ...applied];
}

/* ────────────────────────────────────────────────────────────────────────────
   Customers
   ──────────────────────────────────────────────────────────────────────────*/

export type CustomerIngestStatus = "created" | "updated" | "unchanged" | "stale" | "rejected";

export interface CustomerIngestResult {
  externalRef: string | null;
  email: string | null;
  customerId: number | null;
  status: CustomerIngestStatus;
  changed: string[];
  message?: string;
}

/**
 * A walk-in created at the counter gets an account here so their storage
 * contract and order history have somewhere to live, but no way to sign in:
 * the password is 32 random bytes nobody has ever seen, so the account is
 * usable only after the customer sets a password themselves. Credentials
 * never cross this boundary in either direction.
 */
function unusableCredentials(): { passwordHash: string; passwordSalt: string } {
  const salt = randomBytes(16);
  const hash = scryptSync(randomBytes(32).toString("hex"), salt, 64);
  return { passwordHash: hash.toString("hex"), passwordSalt: salt.toString("hex") };
}

export function applyCustomerUpserts(
  items: PosCustomerUpsert[],
  ctx: IngestContext,
): CustomerIngestResult[] {
  const nowMs = ctx.now.getTime();
  const results: CustomerIngestResult[] = [];

  for (const item of items) {
    const existing: User | null = findUser({
      id: item.id,
      externalRef: item.externalRef,
      email: item.email,
    });

    if (!existing) {
      if (!item.email || !item.name) {
        results.push({
          externalRef: item.externalRef ?? null,
          email: item.email ?? null,
          customerId: null,
          status: "rejected",
          changed: [],
          message: "A new customer needs both `email` and `name`.",
        });
        continue;
      }

      const credentials = unusableCredentials();
      const created = db
        .insert(users)
        .values({
          email: item.email.trim().toLowerCase(),
          name: item.name,
          passwordHash: credentials.passwordHash,
          passwordSalt: credentials.passwordSalt,
          role: "customer",
          accountType: item.customerType ?? "retail",
          phone: item.phone ?? null,
          city: item.city ?? null,
          notes: `Created at the counter via the POS (${ctx.actor}).`,
          // Consent is captured on this site, under this site's wording. A
          // POS cannot grant it on a customer's behalf.
          marketingOptIn: false,
          externalRef: item.externalRef ?? null,
          syncState: "synced",
          syncedAt: nowMs,
          createdAt: nowMs,
          updatedAt: nowMs,
        })
        .returning({ id: users.id })
        .get();

      rememberVersion("customer", created.id, incomingVersion(item), item.externalRef ?? null, nowMs);

      audit(ctx, {
        action: "pos.customer.created",
        entity: "users",
        entityId: created.id,
        summary: `POS created customer ${item.email}`,
        after: { email: item.email, name: item.name, externalRef: item.externalRef ?? null },
      });
      recordSyncLog({
        direction: "pull",
        entity: "customer",
        entityId: created.id,
        externalRef: item.externalRef ?? null,
        operation: "create",
        status: "ok",
        message: `Created ${item.email}.`,
        payload: item,
      });

      results.push({
        externalRef: item.externalRef ?? null,
        email: item.email,
        customerId: created.id,
        status: "created",
        changed: ["email", "name"],
      });
      continue;
    }

    if (isStale("customer", existing.id, item)) {
      results.push({
        externalRef: item.externalRef ?? existing.externalRef,
        email: existing.email,
        customerId: existing.id,
        status: "stale",
        changed: [],
        message: "A newer version of this customer has already been accepted.",
      });
      continue;
    }

    const { patch, changes } = customerPatchFromPos(existing, item, nowMs);
    db.update(users).set(patch).where(eq(users.id, existing.id)).run();
    rememberVersion(
      "customer",
      existing.id,
      incomingVersion(item),
      item.externalRef ?? existing.externalRef,
      nowMs,
    );

    if (changes.length > 0) {
      audit(ctx, {
        action: "pos.customer.updated",
        entity: "users",
        entityId: existing.id,
        summary: `POS updated ${existing.email}: ${changes.map((c) => c.field).join(", ")}`,
        before: Object.fromEntries(changes.map((c) => [c.field, c.from])),
        after: Object.fromEntries(changes.map((c) => [c.field, c.to])),
      });
    }

    recordSyncLog({
      direction: "pull",
      entity: "customer",
      entityId: existing.id,
      externalRef: item.externalRef ?? existing.externalRef,
      operation: "update",
      status: "ok",
      message:
        changes.length > 0
          ? `Applied ${changes.length} field${changes.length === 1 ? "" : "s"} to ${existing.email}.`
          : `No change to ${existing.email}.`,
      payload: item,
    });

    results.push({
      externalRef: item.externalRef ?? existing.externalRef,
      email: existing.email,
      customerId: existing.id,
      status: changes.length > 0 ? "updated" : "unchanged",
      changed: changes.map((change) => change.field),
    });
  }

  return results;
}

/* ────────────────────────────────────────────────────────────────────────────
   Orders
   ──────────────────────────────────────────────────────────────────────────*/

export type OrderIngestStatus =
  | "created"
  | "updated"
  | "unchanged"
  | "conflict"
  | "stale"
  | "rejected";

export interface OrderIngestResult {
  externalRef: string;
  orderId: number | null;
  reference: string | null;
  status: OrderIngestStatus;
  changed: string[];
  problems?: TotalsProblem[];
  message?: string;
}

function timestampsFor(
  status: PosOrderUpsert["status"],
  upsert: PosOrderUpsert,
  nowMs: number,
): { paidAt: number | null; fulfilledAt: number | null; cancelledAt: number | null } {
  const paidAt =
    upsert.paidAt ?? (status === "paid" || status === "completed" ? nowMs : null);
  const fulfilledAt = upsert.fulfilledAt ?? (status === "completed" ? nowMs : null);
  const cancelledAt =
    upsert.cancelledAt ?? (status === "cancelled" || status === "refunded" ? nowMs : null);
  return { paidAt, fulfilledAt, cancelledAt };
}

/**
 * Accept an order from the POS: a counter sale we have never seen, or a
 * status transition on one that started on the website.
 *
 * A counter sale does **not** move stock here. The till already decremented
 * its own inventory when it rang the sale; the POS is authoritative for
 * on-hand and will tell us separately through `POST /inventory` or an
 * `inventory.updated` webhook. Decrementing here as well would take eight
 * tires off the shelf for a sale of four.
 */
export function applyOrderUpserts(
  items: PosOrderUpsert[],
  ctx: IngestContext,
): OrderIngestResult[] {
  const nowMs = ctx.now.getTime();
  const results: OrderIngestResult[] = [];

  for (const item of items) {
    const existing: Order | null = findOrder({
      externalRef: item.externalRef,
      reference: item.reference,
    });

    if (existing) {
      results.push(updateExistingOrder(existing, item, ctx, nowMs));
      continue;
    }

    results.push(createOrderFromPos(item, ctx, nowMs));
  }

  return results;
}

function updateExistingOrder(
  existing: Order,
  item: PosOrderUpsert,
  ctx: IngestContext,
  nowMs: number,
): OrderIngestResult {
  if (isStale("order", existing.id, item)) {
    return {
      externalRef: item.externalRef,
      orderId: existing.id,
      reference: existing.reference,
      status: "stale",
      changed: [],
      message: "A newer version of this order has already been accepted.",
    };
  }

  // Money on an existing order is never recomputed from a pull. If the POS
  // disagrees with our arithmetic, a human decides which is right.
  if (item.totals) {
    const ours: PosOrderTotals = {
      subtotalCents: existing.subtotalCents,
      discountTotalCents: existing.discountTotalCents,
      ecoFeeCents: existing.ecoFeeCents,
      installationCents: existing.installationCents,
      taxCents: existing.taxCents,
      totalCents: existing.totalCents,
    };
    if (totalsDiffer(ours, item.totals)) {
      db.update(orders)
        .set({ syncState: "conflict", syncedAt: nowMs, updatedAt: nowMs })
        .where(eq(orders.id, existing.id))
        .run();
      recordSyncLog({
        direction: "pull",
        entity: "order",
        entityId: existing.id,
        externalRef: item.externalRef,
        operation: "update",
        status: "conflict",
        message: `Totals disagree on ${existing.reference}; no money was changed.`,
        payload: { ours, theirs: item.totals },
      });
      audit(ctx, {
        action: "pos.order.conflict",
        entity: "orders",
        entityId: existing.id,
        summary: `POS totals disagree with ${existing.reference}`,
        before: ours,
        after: item.totals,
      });
      return {
        externalRef: item.externalRef,
        orderId: existing.id,
        reference: existing.reference,
        status: "conflict",
        changed: [],
        message:
          "The POS totals differ from ours. Nothing was changed; resolve it on /admin/integrations.",
      };
    }
  }

  const nextStatus = orderStatusFromPos(item.status);
  const stamps = timestampsFor(item.status, item, nowMs);
  const changed: string[] = [];

  const patch: Record<string, unknown> = {
    externalRef: item.externalRef,
    syncState: "synced",
    syncedAt: nowMs,
  };

  if (existing.status !== nextStatus) {
    patch.status = nextStatus;
    changed.push("status");
  }
  if (stamps.paidAt != null && existing.paidAt == null) {
    patch.paidAt = stamps.paidAt;
    changed.push("paidAt");
  }
  if (stamps.fulfilledAt != null && existing.fulfilledAt == null) {
    patch.fulfilledAt = stamps.fulfilledAt;
    changed.push("fulfilledAt");
  }
  if (stamps.cancelledAt != null && existing.cancelledAt == null) {
    patch.cancelledAt = stamps.cancelledAt;
    changed.push("cancelledAt");
  }
  if (item.notes !== undefined && item.notes !== existing.notes) {
    patch.notes = item.notes;
    changed.push("notes");
  }
  if (changed.length > 0) patch.updatedAt = nowMs;

  db.update(orders).set(patch).where(eq(orders.id, existing.id)).run();
  rememberVersion("order", existing.id, incomingVersion(item), item.externalRef, nowMs);

  if (changed.length > 0) {
    audit(ctx, {
      action: "pos.order.updated",
      entity: "orders",
      entityId: existing.id,
      summary: `POS moved ${existing.reference} to ${nextStatus}`,
      before: { status: existing.status },
      after: { status: nextStatus },
    });
  }

  recordSyncLog({
    direction: "pull",
    entity: "order",
    entityId: existing.id,
    externalRef: item.externalRef,
    operation: "update",
    status: "ok",
    message:
      changed.length > 0
        ? `${existing.reference}: ${changed.join(", ")}.`
        : `No change to ${existing.reference}.`,
    payload: item,
  });

  return {
    externalRef: item.externalRef,
    orderId: existing.id,
    reference: existing.reference,
    status: changed.length > 0 ? "updated" : "unchanged",
    changed,
  };
}

function createOrderFromPos(
  item: PosOrderUpsert,
  ctx: IngestContext,
  nowMs: number,
): OrderIngestResult {
  const parsed = PosOrderCreateSchema.safeParse(item);
  if (!parsed.success) {
    return {
      externalRef: item.externalRef,
      orderId: null,
      reference: item.reference ?? null,
      status: "rejected",
      changed: [],
      message:
        "This order is not in our records, so it is being created — which needs `customer`, `totals`, `lines` and `placedAt`.",
      problems: parsed.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    };
  }

  const input = parsed.data;

  const problems = checkOrderTotals(input.totals, input.lines, input.discounts ?? []);
  if (problems.length > 0) {
    recordSyncLog({
      direction: "pull",
      entity: "order",
      entityId: null,
      externalRef: item.externalRef,
      operation: "create",
      status: "error",
      message: `Totals do not reconcile: ${problems.map((p) => p.path).join(", ")}.`,
      payload: { totals: input.totals, problems },
    });
    return {
      externalRef: item.externalRef,
      orderId: null,
      reference: item.reference ?? null,
      status: "rejected",
      changed: [],
      message: "The totals on this order do not reconcile. Nothing was stored.",
      problems,
    };
  }

  // Link to an existing account where we can, but never create one silently:
  // an order carries its own name and email, so it reads correctly either way.
  const customer = findUser({
    externalRef: input.customer.externalRef,
    email: input.customer.email,
  });

  const reference = input.reference ?? nextPosOrderReference(item.externalRef);
  const stamps = timestampsFor(input.status, item, nowMs);

  const created = db.transaction((tx) => {
    const order = tx
      .insert(orders)
      .values({
        reference,
        userId: customer?.id ?? null,
        email: input.customer.email.trim().toLowerCase(),
        name: input.customer.name,
        phone: input.customer.phone ?? null,
        status: orderStatusFromPos(input.status),
        fulfilment: input.fulfilment ?? "pickup",
        subtotalCents: input.totals.subtotalCents,
        discountTotalCents: input.totals.discountTotalCents,
        ecoFeeCents: input.totals.ecoFeeCents,
        installationCents: input.totals.installationCents,
        taxCents: input.totals.taxCents,
        totalCents: input.totals.totalCents,
        currency: "CAD",
        paymentMethod: input.payment?.method ?? null,
        paymentLast4: input.payment?.last4 ?? null,
        notes: input.notes ?? null,
        placedAt: input.placedAt,
        paidAt: stamps.paidAt,
        fulfilledAt: stamps.fulfilledAt,
        cancelledAt: stamps.cancelledAt,
        externalRef: item.externalRef,
        syncState: "synced",
        syncedAt: nowMs,
        createdAt: nowMs,
        updatedAt: nowMs,
      })
      .returning({ id: orders.id })
      .get();

    for (const line of input.lines) {
      // Match the SKU to the catalogue where we can, so the line links to a
      // product page; keep the snapshot regardless, so an unknown SKU still
      // prints on the invoice.
      const product = findProduct({ sku: line.sku });
      const lineSubtotal = line.lineSubtotalCents ?? line.qty * line.unitPriceCents;
      const lineDiscount = line.lineDiscountCents ?? 0;

      tx.insert(orderLines)
        .values({
          orderId: order.id,
          productId: product?.id ?? null,
          sku: line.sku,
          name: line.name ?? product?.name ?? line.sku,
          kind: product?.kind ?? "tire",
          category: product?.category ?? "unknown",
          brandSlug: null,
          sizeCode: product?.sizeCode ?? null,
          loadIndex: product?.loadIndex ?? null,
          speedRating: product?.speedRating ?? null,
          qty: line.qty,
          unitPriceCents: line.unitPriceCents,
          lineSubtotalCents: lineSubtotal,
          lineDiscountCents: lineDiscount,
          lineTotalCents: line.lineTotalCents ?? lineSubtotal - lineDiscount,
          unitCostCents: line.unitCostCents ?? product?.costCents ?? null,
          createdAt: nowMs,
          updatedAt: nowMs,
        })
        .run();
    }

    for (const discount of input.discounts ?? []) {
      tx.insert(orderDiscounts)
        .values({
          orderId: order.id,
          promotionId: null,
          code: discount.code ?? null,
          label: discount.label,
          amountCents: discount.amountCents,
          scope: discount.scope,
          sku: discount.sku ?? null,
          createdAt: nowMs,
          updatedAt: nowMs,
        })
        .run();
    }

    return order.id;
  });

  rememberVersion("order", created, incomingVersion(item), item.externalRef, nowMs);

  audit(ctx, {
    action: "pos.order.created",
    entity: "orders",
    entityId: created,
    summary: `POS counter sale ${reference} (${input.lines.length} lines, ${input.totals.totalCents} cents)`,
    after: { reference, externalRef: item.externalRef, totals: input.totals },
  });
  recordSyncLog({
    direction: "pull",
    entity: "order",
    entityId: created,
    externalRef: item.externalRef,
    operation: "create",
    status: "ok",
    message: `Created ${reference} from the POS.`,
    payload: { reference, totals: input.totals },
  });

  return {
    externalRef: item.externalRef,
    orderId: created,
    reference,
    status: "created",
    changed: ["reference", "status", "lines"],
  };
}

/* ────────────────────────────────────────────────────────────────────────────
   Sanity helper shared with the docs

   Not used by the routes — exported so the worked example in
   docs/POS-INTEGRATION.md can show a caller how to build totals that pass the
   reconciliation check without re-deriving the rules by hand.
   ──────────────────────────────────────────────────────────────────────────*/

export function ecoFeeForLines(
  lines: { sku: string; qty: number }[],
  isTire: (sku: string) => boolean,
): number {
  return lines
    .filter((line) => isTire(line.sku))
    .reduce((total, line) => total + line.qty * ECO_FEE_CENTS_PER_TIRE, 0);
}

/** Re-exported so route handlers do not each import from two modules. */
export { checkOrderTotals };
export type { TotalsProblem };
