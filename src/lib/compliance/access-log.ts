import "server-only";

import { and, eq, gte, lt, sql } from "drizzle-orm";

import { affected, auditLog, db } from "@/db";
import { log } from "@/lib/platform/log";

/**
 * Who on staff looked at which customer's data, and when.
 *
 * ── WHY ─────────────────────────────────────────────────────────────────────
 * If a staff login is ever compromised, PIPEDA's breach rules ask the shop to
 * work out whose information was exposed and tell them. Write logs alone
 * cannot answer that — reading a customer's page leaves no trace — so the
 * pages that show personal data (customer detail, order detail, the email
 * outbox) call recordStaffAccess() as they render.
 *
 * ── WHERE ───────────────────────────────────────────────────────────────────
 * audit_log rows with action "view", so there is one trail to search. The
 * entity is NAMESPACED ("view:order", "view:customer"), never the bare name a
 * change record uses: the admin order page reads its change history as
 * `where entity = 'order'` (lib/admin/queries.ts), and a view row filed under
 * "order" would show there as "Viewed order #N" and, past its 200-row cap,
 * push real refunds and notes out of sight. A view row holds ids only
 * (entity + entityId, and who looked): the customer's
 * details stay on their own row, where erasure can reach them. Kept at least
 * 24 months — the period breach records must be kept for; audit_log is never
 * purged, and purgeStaffAccessLog() exists for when the owner sets a limit.
 *
 * ── FAIL OPEN ───────────────────────────────────────────────────────────────
 * A failed log write is reported (log.error) and swallowed: the counter must
 * still be able to open an order when the database hiccups. The page itself
 * is already behind adminActor(), which is the access control; this is the
 * record of it.
 * ────────────────────────────────────────────────────────────────────────────
 */

export const VIEW_ACTION = "view";

/** What a page can say it showed. */
export type AccessedEntity = "customer" | "order" | "email_outbox" | "storage_contract" | "appointment" | "consent";

export type StaffViewer = { id: number; email: string; role: string };

/** What audit_log.entity holds for a view row, e.g. "view:order". No change record uses this prefix. */
export const VIEW_ENTITY_PREFIX = "view:";

function viewEntity(entity: AccessedEntity): string {
  return `${VIEW_ENTITY_PREFIX}${entity}`;
}

/* One row per person, record and ten minutes: refreshing a page, or a server
   action re-rendering it, would otherwise write a row per request and bury
   the trail in noise without adding anything a breach review needs. */
const COALESCE_MS = 10 * 60 * 1000;

/**
 * Record that `viewer` saw `entity` `entityId` (null for a list page, e.g. the
 * outbox). Never throws.
 */
export async function recordStaffAccess(
  viewer: StaffViewer,
  entity: AccessedEntity,
  entityId: number | null,
  options: { ip?: string | null; now?: number } = {},
): Promise<void> {
  const now = options.now ?? Date.now();
  try {
    const [recent] = await db
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.action, VIEW_ACTION),
          eq(auditLog.userId, viewer.id),
          eq(auditLog.entity, viewEntity(entity)),
          entityId === null ? sql`${auditLog.entityId} is null` : eq(auditLog.entityId, entityId),
          gte(auditLog.occurredAt, now - COALESCE_MS),
        ),
      )
      .limit(1);
    if (recent) return;

    await db.insert(auditLog).values({
      userId: viewer.id,
      actorEmail: viewer.email,
      actorRole: viewer.role,
      action: VIEW_ACTION,
      entity: viewEntity(entity),
      entityId,
      summary: entityId === null ? `Viewed ${entity} list` : `Viewed ${entity} #${entityId}`,
      ip: options.ip ? options.ip.slice(0, 64) : null,
      occurredAt: now,
      createdAt: now,
      updatedAt: now,
    });
  } catch (error) {
    log.error("compliance.access_log_failed", error, { viewerId: viewer.id, entity, entityId });
  }
}

/**
 * Which records one staff account looked at in a window — the question a
 * breach review asks first. Oldest first; `entity` without the "view:" prefix.
 */
export async function staffAccessBetween(
  viewerId: number,
  from: number,
  to: number,
): Promise<{ entity: string; entityId: number | null; occurredAt: number }[]> {
  const rows = await db
    .select({ entity: auditLog.entity, entityId: auditLog.entityId, occurredAt: auditLog.occurredAt })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.action, VIEW_ACTION),
        eq(auditLog.userId, viewerId),
        gte(auditLog.occurredAt, from),
        lt(auditLog.occurredAt, to),
      ),
    )
    .orderBy(auditLog.occurredAt, auditLog.id);
  return rows.map((row) => ({
    ...row,
    entity: row.entity.startsWith(VIEW_ENTITY_PREFIX) ? row.entity.slice(VIEW_ENTITY_PREFIX.length) : row.entity,
  }));
}

/**
 * Delete view rows older than `olderThanDays`, which may not be under 731 (24
 * months and a day). Only view rows: the rest of audit_log is a record of
 * changes and is never deleted. Returns the number removed.
 */
export async function purgeStaffAccessLog(options: { olderThanDays: number; now?: number }): Promise<number> {
  const days = Math.max(731, Math.floor(options.olderThanDays));
  const cutoff = (options.now ?? Date.now()) - days * 24 * 60 * 60 * 1000;
  const removed = await db
    .delete(auditLog)
    .where(and(eq(auditLog.action, VIEW_ACTION), lt(auditLog.occurredAt, cutoff)))
    .returning({ id: auditLog.id });
  return affected(removed);
}
