/**
 * The audit trail.
 *
 * Nothing in the admin changes a row without leaving a line here. `before` and
 * `after` hold only the fields that actually moved, so the log stays readable
 * and a diff is obvious at a glance. Actor email and role are frozen copies:
 * the log has to still make sense after an employee's account is gone.
 *
 * Not exported from a "use server" module on purpose — every export of one of
 * those files becomes a callable endpoint, and writing audit rows is not
 * something a browser should be able to ask for directly.
 */

import { auditLog, type Db } from "@/db";
import type { AdminActor } from "./access";

/**
 * A drizzle transaction handle. better-sqlite3 transactions are synchronous, so
 * the callback — and everything it calls, this included — is sync too.
 */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

type Snapshot = Record<string, unknown>;

export type AuditEntry = {
  action: string;
  entity: string;
  entityId: number | null;
  summary: string;
  before?: Snapshot | null;
  after?: Snapshot | null;
};

/**
 * Append one line, inside the caller's transaction, so the audit row commits or
 * rolls back with the change it describes. A log that records edits which never
 * landed is worse than no log.
 */
export function recordAudit(
  tx: Tx,
  actor: AdminActor,
  entry: AuditEntry,
  occurredAt: number,
): void {
  tx.insert(auditLog)
    .values({
      userId: actor.user.id,
      actorEmail: actor.user.email,
      actorRole: actor.user.role,
      action: entry.action,
      entity: entry.entity,
      entityId: entry.entityId,
      summary: entry.summary,
      before: entry.before ? JSON.stringify(entry.before) : null,
      after: entry.after ? JSON.stringify(entry.after) : null,
      occurredAt,
      createdAt: occurredAt,
      updatedAt: occurredAt,
    })
    .run();
}

/**
 * The changed fields only. Keys whose value is identical on both sides are
 * dropped, so `before`/`after` describe the edit rather than the whole row.
 */
export function diffFields(
  before: Snapshot,
  after: Snapshot,
): { before: Snapshot; after: Snapshot; changed: string[] } {
  const beforeChanged: Snapshot = {};
  const afterChanged: Snapshot = {};
  const changed: string[] = [];

  for (const key of Object.keys(after)) {
    const previous = before[key] ?? null;
    const next = after[key] ?? null;
    if (Object.is(previous, next)) continue;
    beforeChanged[key] = previous;
    afterChanged[key] = next;
    changed.push(key);
  }

  return { before: beforeChanged, after: afterChanged, changed };
}
