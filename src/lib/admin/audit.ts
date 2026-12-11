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

import { auditLog, type Db, type Tx } from "@/db";
import type { AdminActor } from "./access";

/* Re-exported for the modules that took the transaction type from here when
   it was derived from the old synchronous driver. New code imports it from
   "@/db". */
export type { Tx };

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
 * Append one line.
 *
 * Pass the caller's transaction whenever there is one, so the audit row
 * commits or rolls back with the change it describes: a log that records
 * edits which never landed is worse than no log. The global `db` is accepted
 * for a privileged READ that changes nothing (an export, say), where there is
 * no transaction to join.
 *
 * The IP is the one `adminActor()` / `ownerActor()` read from the request's
 * trusted headers when it resolved the actor, so every privileged action
 * records where it came from without each caller remembering to pass it.
 */
export async function recordAudit(
  executor: Tx | Db,
  actor: AdminActor,
  entry: AuditEntry,
  occurredAt: number,
): Promise<void> {
  await executor.insert(auditLog).values({
    userId: actor.user.id,
    actorEmail: actor.user.email,
    actorRole: actor.user.role,
    action: entry.action,
    entity: entry.entity,
    entityId: entry.entityId,
    summary: entry.summary,
    before: entry.before ? JSON.stringify(entry.before) : null,
    after: entry.after ? JSON.stringify(entry.after) : null,
    ip: actor.ip ?? null,
    occurredAt,
    createdAt: occurredAt,
    updatedAt: occurredAt,
  });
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
