/**
 * Fahrenheit Tire — the POS outbox.
 *
 * Every local change worth telling a point-of-sale system about is written to
 * `pos_outbox` in the same breath as the change itself, and delivered later.
 * That is the whole point: a customer's checkout must not fail, or wait, or
 * half-succeed because a till in the back is rebooting.
 *
 * Lifecycle:
 *
 *     pending ──claim──▶ claimed ──ok/skipped──▶ sent
 *        ▲                  │
 *        │                  ├──retryable error──▶ failed ──(available_at)──┐
 *        └──────────────────┘                                              │
 *                           └──out of attempts / fatal / conflict──▶ dead  │
 *        ◀──────────────────────────── retry ─────────────────────────────┘
 *
 * Nothing here runs on a timer. There is no scheduler in this project and
 * inventing one for a demo would be a lie about the deployment. `drain()` is
 * called from the button on /admin/integrations and from
 * `POST /api/pos/v1/health?drain=1`; in production it would be a cron hitting
 * that same endpoint, which is one line of infrastructure rather than a
 * process to supervise.
 */

import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";

import {
  db,
  inventoryMovements,
  orders,
  posOutbox,
  posSyncLog,
  products,
  sqlite,
  users,
  type PosOutboxRow,
  type PosSyncLogRow,
} from "@/db";

import { adapterSupportsPush, resolvePosAdapter } from "./adapter";
import {
  getPosCustomer,
  getPosInventoryMovement,
  getPosOrder,
  getPosProduct,
} from "./repository";
import type {
  PosAdapterContext,
  PosEntityName,
  PosOperation,
  PosOutboundEvent,
  PosPushResult,
  PosSyncLogInput,
} from "./types";

/* ────────────────────────────────────────────────────────────────────────────
   Policy
   ──────────────────────────────────────────────────────────────────────────*/

/** Deliveries before a row is dead-lettered. 5 attempts spans about an hour. */
export const MAX_DELIVERY_ATTEMPTS = 5;

/** First retry waits 30s; then 1m, 2m, 4m, capped at an hour. */
const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;

/** A claim older than this is assumed to belong to a worker that died. */
const CLAIM_TTL_MS = 5 * 60 * 1000;

export const DEFAULT_DRAIN_LIMIT = 25;
export const MAX_DRAIN_LIMIT = 200;

/** Deterministic, so an operator can predict when a row comes back. */
export function backoffFor(attempts: number): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(BASE_BACKOFF_MS * 2 ** exponent, MAX_BACKOFF_MS);
}

/**
 * Outbound events carry cost, because the POS is the authoritative owner of
 * cost and margin. The `catalog:cost` scope guards what we *serve*, not what
 * we hand the adapter the shop itself configured.
 */
const OUTBOUND_PROJECTION = { includeCost: true } as const;

/* ────────────────────────────────────────────────────────────────────────────
   Sync log
   ──────────────────────────────────────────────────────────────────────────*/

/** Append one row to `pos_sync_log`. The record of every attempt, both ways. */
export function recordSyncLog(entry: PosSyncLogInput): void {
  db.insert(posSyncLog)
    .values({
      direction: entry.direction,
      entity: entry.entity,
      entityId: entry.entityId ?? null,
      externalRef: entry.externalRef ?? null,
      operation: entry.operation,
      status: entry.status,
      message: entry.message ?? null,
      payload: entry.payload === undefined ? null : JSON.stringify(entry.payload),
      durationMs: entry.durationMs ?? null,
      outboxId: entry.outboxId ?? null,
      occurredAt: (entry.occurredAt ?? new Date()).getTime(),
    })
    .run();
}

/* ────────────────────────────────────────────────────────────────────────────
   Building events
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Build the canonical event for an entity as it stands right now.
 *
 * The DTO — not the database row — is what gets stored in the outbox, so a
 * later edit cannot rewrite a payload that is still in flight, and a drain
 * does not have to re-read a row that may since have been deleted.
 */
export function buildEvent(
  entity: PosEntityName,
  entityId: number,
  operation: PosOperation,
  now = new Date(),
): PosOutboundEvent | null {
  const occurredAt = now.toISOString();

  switch (entity) {
    case "product": {
      const data = getPosProduct(entityId, OUTBOUND_PROJECTION);
      return data ? { entity, operation, entityId, occurredAt, data } : null;
    }
    case "customer": {
      const data = getPosCustomer(entityId);
      return data ? { entity, operation, entityId, occurredAt, data } : null;
    }
    case "order": {
      const data = getPosOrder(entityId, OUTBOUND_PROJECTION);
      return data ? { entity, operation, entityId, occurredAt, data } : null;
    }
    case "inventory_movement": {
      const data = getPosInventoryMovement(entityId, OUTBOUND_PROJECTION);
      return data ? { entity, operation, entityId, occurredAt, data } : null;
    }
    default:
      return null;
  }
}

/* ────────────────────────────────────────────────────────────────────────────
   Enqueue
   ──────────────────────────────────────────────────────────────────────────*/

export interface EnqueueOptions {
  /** Hold the row back until this instant. Defaults to immediately. */
  availableAt?: number;
  /** Overrides the default `entity:id:operation`. Null disables collapsing. */
  dedupeKey?: string | null;
  now?: Date;
}

/** Rows in these states have not been delivered and can still be collapsed. */
const OPEN_STATES = ["pending", "failed"] as const;

/**
 * Queue one canonical event.
 *
 * If an undelivered row already carries the same `dedupe_key`, its payload is
 * replaced with this newer snapshot rather than a second row being added —
 * three price edits before a drain are one push, not three. A row that has
 * already been claimed is left alone and a new row is written, because the
 * adapter may be mid-flight with the old payload.
 */
export function enqueueEvent(event: PosOutboundEvent, options: EnqueueOptions = {}): number {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const availableAt = options.availableAt ?? nowMs;
  const dedupeKey =
    options.dedupeKey === null
      ? null
      : (options.dedupeKey ?? `${event.entity}:${event.entityId}:${event.operation}`);
  const payload = JSON.stringify(event);

  if (dedupeKey !== null) {
    const open = db
      .select({ id: posOutbox.id, availableAt: posOutbox.availableAt })
      .from(posOutbox)
      .where(and(eq(posOutbox.dedupeKey, dedupeKey), inArray(posOutbox.status, [...OPEN_STATES])))
      .orderBy(asc(posOutbox.id))
      .get();

    if (open) {
      db.update(posOutbox)
        .set({
          payload,
          status: "pending",
          availableAt: Math.min(open.availableAt, availableAt),
          updatedAt: nowMs,
        })
        .where(eq(posOutbox.id, open.id))
        .run();
      return open.id;
    }
  }

  const inserted = db
    .insert(posOutbox)
    .values({
      entity: event.entity,
      entityId: event.entityId,
      operation: event.operation,
      payload,
      status: "pending",
      attempts: 0,
      availableAt,
      dedupeKey,
      createdAt: nowMs,
      updatedAt: nowMs,
    })
    .returning({ id: posOutbox.id })
    .get();

  return inserted.id;
}

/**
 * Queue an entity by id, building its DTO from the database.
 *
 * **Never throws.** A failure to queue a POS notification must not fail the
 * checkout, the price edit or the stock count that triggered it. The failure
 * is written to `pos_sync_log` and to the server console instead, where the
 * admin page will show it.
 */
export function enqueueEntity(
  entity: PosEntityName,
  entityId: number,
  operation: PosOperation = "update",
  options: EnqueueOptions = {},
): number | null {
  try {
    const event = buildEvent(entity, entityId, operation, options.now);
    if (!event) {
      recordSyncLog({
        direction: "push",
        entity,
        entityId,
        operation,
        status: "error",
        message: `Nothing to queue: ${entity} ${entityId} was not found.`,
      });
      return null;
    }
    return enqueueEvent(event, options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[pos] failed to enqueue ${entity} ${entityId}: ${message}`);
    try {
      recordSyncLog({
        direction: "push",
        entity,
        entityId,
        operation,
        status: "error",
        message: `Enqueue failed: ${message}`,
      });
    } catch {
      // The database itself is unhappy. The console line above is the record.
    }
    return null;
  }
}

/** Convenience wrappers, so call sites read as the thing that happened. */
export const enqueueProductSync = (id: number, operation: PosOperation = "update") =>
  enqueueEntity("product", id, operation);
export const enqueueCustomerSync = (id: number, operation: PosOperation = "update") =>
  enqueueEntity("customer", id, operation);
export const enqueueOrderSync = (id: number, operation: PosOperation = "create") =>
  enqueueEntity("order", id, operation);
export const enqueueInventoryMovementSync = (id: number, operation: PosOperation = "create") =>
  enqueueEntity("inventory_movement", id, operation);

export interface BackfillReport {
  products: number;
  customers: number;
  orders: number;
  skipped: number;
}

/** Per-entity ceiling on one backfill pass, so the button cannot queue forever. */
const BACKFILL_LIMIT = 500;

/**
 * Queue everything the POS has never acknowledged.
 *
 * This is what you run the morning a real POS is connected: the null adapter
 * has been draining rows without delivering them, so every entity is still
 * `sync_state = 'local'` and needs sending once. Dedupe keys mean running it
 * twice queues nothing twice.
 */
export function enqueueFullBackfill(options: { includeSynced?: boolean } = {}): BackfillReport {
  const report: BackfillReport = { products: 0, customers: 0, orders: 0, skipped: 0 };
  const onlyLocal = options.includeSynced !== true;

  const productRows = db
    .select({ id: products.id })
    .from(products)
    .where(
      onlyLocal
        ? and(eq(products.active, true), sql`${products.externalRef} is null`)
        : eq(products.active, true),
    )
    .orderBy(asc(products.id))
    .limit(BACKFILL_LIMIT)
    .all();

  const customerRows = db
    .select({ id: users.id })
    .from(users)
    .where(
      onlyLocal
        ? and(eq(users.role, "customer"), sql`${users.externalRef} is null`)
        : eq(users.role, "customer"),
    )
    .orderBy(asc(users.id))
    .limit(BACKFILL_LIMIT)
    .all();

  const orderRows = db
    .select({ id: orders.id })
    .from(orders)
    .where(onlyLocal ? sql`${orders.externalRef} is null` : undefined)
    .orderBy(desc(orders.placedAt))
    .limit(BACKFILL_LIMIT)
    .all();

  for (const row of productRows) {
    if (enqueueEntity("product", row.id, "update") != null) report.products += 1;
    else report.skipped += 1;
  }
  for (const row of customerRows) {
    if (enqueueEntity("customer", row.id, "update") != null) report.customers += 1;
    else report.skipped += 1;
  }
  for (const row of orderRows) {
    if (enqueueEntity("order", row.id, "create") != null) report.orders += 1;
    else report.skipped += 1;
  }

  return report;
}

/* ────────────────────────────────────────────────────────────────────────────
   Drain
   ──────────────────────────────────────────────────────────────────────────*/

export interface DrainOptions {
  limit?: number;
  /** Identifies the claimer in `claimed_by`. Shows up on the admin page. */
  workerId?: string;
  now?: Date;
}

export interface DrainRowOutcome {
  outboxId: number;
  entity: string;
  entityId: number;
  operation: string;
  outcome: "sent" | "skipped" | "failed" | "dead" | "conflict";
  message: string | null;
  attempts: number;
  nextAttemptAt: number | null;
}

export interface DrainReport {
  adapterId: string;
  adapterLabel: string;
  claimed: number;
  sent: number;
  skipped: number;
  failed: number;
  dead: number;
  conflicts: number;
  durationMs: number;
  /** Configuration problems worth showing an operator, e.g. an unknown adapter. */
  problems: string[];
  rows: DrainRowOutcome[];
}

function parseEvent(row: PosOutboxRow): PosOutboundEvent | null {
  try {
    const parsed: unknown = JSON.parse(row.payload);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "entity" in parsed &&
      "data" in parsed &&
      "operation" in parsed
    ) {
      return parsed as PosOutboundEvent;
    }
  } catch {
    // Falls through to the rebuild below.
  }
  // A payload written before this module existed (the seed writes short
  // summaries) is not a canonical event. Rebuild it from the live row rather
  // than dead-lettering a legitimate change.
  return buildEvent(row.entity as PosEntityName, row.entityId, row.operation as PosOperation);
}

/** Write the POS's id back onto the entity and mark it synced. */
function markEntitySynced(
  entity: PosEntityName,
  entityId: number,
  externalRef: string | null | undefined,
  nowMs: number,
): void {
  const patch: { syncState: string; syncedAt: number; externalRef?: string } = {
    syncState: "synced",
    syncedAt: nowMs,
  };
  if (externalRef) patch.externalRef = externalRef;

  switch (entity) {
    case "product":
      db.update(products).set(patch).where(eq(products.id, entityId)).run();
      return;
    case "customer":
      db.update(users).set(patch).where(eq(users.id, entityId)).run();
      return;
    case "order":
      db.update(orders).set(patch).where(eq(orders.id, entityId)).run();
      return;
    case "inventory_movement":
      db.update(inventoryMovements).set(patch).where(eq(inventoryMovements.id, entityId)).run();
      return;
  }
}

function markEntitySyncState(entity: PosEntityName, entityId: number, state: string): void {
  switch (entity) {
    case "product":
      db.update(products).set({ syncState: state }).where(eq(products.id, entityId)).run();
      return;
    case "customer":
      db.update(users).set({ syncState: state }).where(eq(users.id, entityId)).run();
      return;
    case "order":
      db.update(orders).set({ syncState: state }).where(eq(orders.id, entityId)).run();
      return;
    case "inventory_movement":
      db.update(inventoryMovements)
        .set({ syncState: state })
        .where(eq(inventoryMovements.id, entityId))
        .run();
      return;
  }
}

/**
 * Claim a batch atomically.
 *
 * `UPDATE ... WHERE id IN (SELECT ... LIMIT n)` in one statement is what makes
 * two simultaneous drains safe: SQLite serialises the write, so the second
 * one sees the rows already claimed and takes the next batch instead of
 * double-pushing the same order.
 */
function claimBatch(limit: number, workerId: string, nowMs: number): PosOutboxRow[] {
  const claimedCutoff = nowMs - CLAIM_TTL_MS;

  sqlite
    .prepare(
      `UPDATE pos_outbox
          SET status = 'claimed', claimed_at = ?, claimed_by = ?, updated_at = ?
        WHERE id IN (
          SELECT id FROM pos_outbox
           WHERE (status IN ('pending', 'failed') AND available_at <= ?)
              OR (status = 'claimed' AND claimed_at IS NOT NULL AND claimed_at <= ?)
           ORDER BY available_at ASC, id ASC
           LIMIT ?
        )`,
    )
    .run(nowMs, workerId, nowMs, nowMs, claimedCutoff, limit);

  return db
    .select()
    .from(posOutbox)
    .where(
      and(
        eq(posOutbox.status, "claimed"),
        eq(posOutbox.claimedBy, workerId),
        eq(posOutbox.claimedAt, nowMs),
      ),
    )
    .orderBy(asc(posOutbox.id))
    .all();
}

/**
 * Walk pending rows through the configured adapter.
 *
 * One `pos_sync_log` row is written per delivery attempt — by the adapter if
 * it set `logged`, otherwise here — so the log and the attempt counter never
 * disagree.
 */
export async function drain(options: DrainOptions = {}): Promise<DrainReport> {
  const started = Date.now();
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const limit = Math.min(Math.max(options.limit ?? DEFAULT_DRAIN_LIMIT, 1), MAX_DRAIN_LIMIT);
  const workerId = options.workerId ?? `drain@${process.pid}`;

  const resolution = resolvePosAdapter();
  const adapter = resolution.adapter;

  const report: DrainReport = {
    adapterId: adapter.id,
    adapterLabel: adapter.label,
    claimed: 0,
    sent: 0,
    skipped: 0,
    failed: 0,
    dead: 0,
    conflicts: 0,
    durationMs: 0,
    problems: resolution.problem ? [resolution.problem] : [],
    rows: [],
  };

  const batch = claimBatch(limit, workerId, nowMs);
  report.claimed = batch.length;

  for (const row of batch) {
    const attempt = row.attempts + 1;
    const entity = row.entity as PosEntityName;
    const rowStarted = Date.now();

    let result: PosPushResult;
    const event = parseEvent(row);

    if (!event) {
      result = {
        outcome: "error",
        retryable: false,
        message: `Could not rebuild a payload for ${row.entity} ${row.entityId}; the record no longer exists.`,
      };
    } else if (!adapterSupportsPush(adapter, entity)) {
      result = {
        outcome: "error",
        retryable: false,
        message: `Adapter "${adapter.id}" does not push ${entity} records.`,
      };
    } else {
      const context: PosAdapterContext = {
        outboxId: row.id,
        attempt,
        now,
        recordSyncLog,
      };
      try {
        result = await adapter.push(event, context);
      } catch (error) {
        // An adapter that throws is an adapter with a bug or a socket that
        // died. Either way it is retryable until the attempt budget runs out.
        result = {
          outcome: "error",
          retryable: true,
          message: error instanceof Error ? error.message : String(error),
        };
      }
    }

    const durationMs = Date.now() - rowStarted;
    const completedAt = Date.now();
    let outcome: DrainRowOutcome["outcome"];
    let nextAttemptAt: number | null = null;
    let logStatus: PosSyncLogInput["status"];

    if (result.outcome === "ok") {
      db.update(posOutbox)
        .set({
          status: "sent",
          attempts: attempt,
          sentAt: completedAt,
          lastError: null,
          updatedAt: completedAt,
        })
        .where(eq(posOutbox.id, row.id))
        .run();
      markEntitySynced(entity, row.entityId, result.externalRef, completedAt);
      report.sent += 1;
      outcome = "sent";
      logStatus = "ok";
    } else if (result.outcome === "skipped") {
      // Delivered nowhere on purpose (the null adapter). The row leaves the
      // queue; the entity stays `local`, so a later backfill still sends it.
      db.update(posOutbox)
        .set({
          status: "sent",
          attempts: attempt,
          sentAt: completedAt,
          lastError: null,
          updatedAt: completedAt,
        })
        .where(eq(posOutbox.id, row.id))
        .run();
      report.skipped += 1;
      outcome = "skipped";
      logStatus = "skipped";
    } else if (result.outcome === "conflict") {
      // Both sides changed. No amount of retrying resolves that; a human has
      // to choose, so the row is parked and the entity is flagged.
      db.update(posOutbox)
        .set({
          status: "dead",
          attempts: attempt,
          lastError: result.message ?? "Conflict reported by the POS.",
          updatedAt: completedAt,
        })
        .where(eq(posOutbox.id, row.id))
        .run();
      markEntitySyncState(entity, row.entityId, "conflict");
      report.conflicts += 1;
      outcome = "conflict";
      logStatus = "conflict";
    } else {
      const retryable = result.retryable !== false;
      const exhausted = attempt >= MAX_DELIVERY_ATTEMPTS;
      const message = result.message ?? "Push failed.";

      if (retryable && !exhausted) {
        nextAttemptAt = completedAt + backoffFor(attempt);
        db.update(posOutbox)
          .set({
            status: "failed",
            attempts: attempt,
            lastError: message,
            availableAt: nextAttemptAt,
            claimedAt: null,
            claimedBy: null,
            updatedAt: completedAt,
          })
          .where(eq(posOutbox.id, row.id))
          .run();
        report.failed += 1;
        outcome = "failed";
      } else {
        db.update(posOutbox)
          .set({
            status: "dead",
            attempts: attempt,
            lastError: exhausted ? `${message} (gave up after ${attempt} attempts)` : message,
            claimedAt: null,
            claimedBy: null,
            updatedAt: completedAt,
          })
          .where(eq(posOutbox.id, row.id))
          .run();
        report.dead += 1;
        outcome = "dead";
      }

      markEntitySyncState(entity, row.entityId, "error");
      logStatus = "error";
    }

    if (!result.logged) {
      recordSyncLog({
        direction: "push",
        entity,
        entityId: row.entityId,
        externalRef: result.externalRef ?? null,
        operation: row.operation,
        status: logStatus,
        message: result.message ?? null,
        payload: result.detail ?? event?.data,
        durationMs,
        outboxId: row.id,
        occurredAt: new Date(completedAt),
      });
    }

    report.rows.push({
      outboxId: row.id,
      entity: row.entity,
      entityId: row.entityId,
      operation: row.operation,
      outcome,
      message: result.message ?? null,
      attempts: attempt,
      nextAttemptAt,
    });
  }

  report.durationMs = Date.now() - started;
  return report;
}

/* ────────────────────────────────────────────────────────────────────────────
   Operator actions
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Put failed and dead rows back at the front of the queue.
 *
 * Attempts reset to zero: an operator pressing retry has usually just fixed
 * whatever was wrong, and making them press it five more times to work
 * through a stale backoff ladder helps nobody.
 */
export function retryOutboxRows(
  statuses: readonly string[] = ["failed", "dead"],
  now = Date.now(),
): number {
  const rows = db
    .select({ id: posOutbox.id })
    .from(posOutbox)
    .where(inArray(posOutbox.status, [...statuses]))
    .all();

  if (rows.length === 0) return 0;

  db.update(posOutbox)
    .set({
      status: "pending",
      attempts: 0,
      availableAt: now,
      claimedAt: null,
      claimedBy: null,
      updatedAt: now,
    })
    .where(
      inArray(
        posOutbox.id,
        rows.map((row) => row.id),
      ),
    )
    .run();

  return rows.length;
}

/* ────────────────────────────────────────────────────────────────────────────
   Reporting
   ──────────────────────────────────────────────────────────────────────────*/

export interface OutboxDepth {
  pending: number;
  claimed: number;
  sent: number;
  failed: number;
  dead: number;
  total: number;
}

export function outboxDepth(): OutboxDepth {
  const rows = db
    .select({ status: posOutbox.status, count: sql<number>`count(*)` })
    .from(posOutbox)
    .groupBy(posOutbox.status)
    .all();

  const depth: OutboxDepth = {
    pending: 0,
    claimed: 0,
    sent: 0,
    failed: 0,
    dead: 0,
    total: 0,
  };

  for (const row of rows) {
    if (row.status in depth) {
      depth[row.status as keyof Omit<OutboxDepth, "total">] = row.count;
    }
    depth.total += row.count;
  }
  return depth;
}

export interface OutboxSummary {
  depth: OutboxDepth;
  /** Oldest row still waiting. The number an operator actually cares about. */
  oldestPendingAt: number | null;
  /** When something was last handed to an adapter successfully. */
  lastSentAt: number | null;
  lastError: { at: number; message: string } | null;
  /** How many rows are ready to go right now, backoff respected. */
  readyNow: number;
}

export function outboxSummary(now = Date.now()): OutboxSummary {
  const depth = outboxDepth();

  const oldest = db
    .select({ availableAt: posOutbox.availableAt })
    .from(posOutbox)
    .where(inArray(posOutbox.status, ["pending", "failed"]))
    .orderBy(asc(posOutbox.availableAt))
    .get();

  const lastSent = db
    .select({ sentAt: posOutbox.sentAt })
    .from(posOutbox)
    .where(eq(posOutbox.status, "sent"))
    .orderBy(desc(posOutbox.sentAt))
    .get();

  const lastError = db
    .select({ updatedAt: posOutbox.updatedAt, lastError: posOutbox.lastError })
    .from(posOutbox)
    .where(inArray(posOutbox.status, ["failed", "dead"]))
    .orderBy(desc(posOutbox.updatedAt))
    .get();

  const ready = db
    .select({ count: sql<number>`count(*)` })
    .from(posOutbox)
    .where(
      and(
        inArray(posOutbox.status, ["pending", "failed"]),
        sql`${posOutbox.availableAt} <= ${now}`,
      ),
    )
    .get();

  return {
    depth,
    oldestPendingAt: oldest?.availableAt ?? null,
    lastSentAt: lastSent?.sentAt ?? null,
    lastError:
      lastError?.lastError != null
        ? { at: lastError.updatedAt, message: lastError.lastError }
        : null,
    readyNow: ready?.count ?? 0,
  };
}

export function recentOutboxRows(limit = 25): PosOutboxRow[] {
  return db.select().from(posOutbox).orderBy(desc(posOutbox.id)).limit(limit).all();
}

export function recentSyncLog(limit = 25): PosSyncLogRow[] {
  return db.select().from(posSyncLog).orderBy(desc(posSyncLog.occurredAt), desc(posSyncLog.id)).limit(limit).all();
}

/** The last time anything at all crossed the boundary, either direction. */
export function lastSyncAt(): number | null {
  const row = db
    .select({ occurredAt: posSyncLog.occurredAt })
    .from(posSyncLog)
    .orderBy(desc(posSyncLog.occurredAt))
    .get();
  return row?.occurredAt ?? null;
}
