/**
 * Fahrenheit Tire — idempotency for the POS write endpoints.
 *
 * A till on a shop floor loses its network mid-request more often than any
 * other client we will ever have. When it retries, `POST /orders` must return
 * the original answer rather than ringing the sale in twice, and
 * `POST /inventory` must not take four more tires off the shelf.
 *
 * The contract:
 *   - The caller sends `Idempotency-Key: <opaque string>`.
 *   - The first request with a key runs, and its response is stored.
 *   - A later request with the same key and the same body replays the stored
 *     response byte for byte, with `Idempotency-Replayed: true`.
 *   - The same key with a *different* body is a client bug and gets 409
 *     `idempotency_key_reuse`, because silently returning the first answer
 *     for a second, different sale is the worst possible outcome.
 *   - A key whose first request is still running gets 409
 *     `request_in_progress`. Retry it.
 *
 * ── Why the table is created here ──────────────────────────────────────────
 * `src/db/schema.ts` and `scripts/db-reset.mjs` are owned by the schema
 * stream and are a hand-mirrored pair. Rather than edit two files that belong
 * to someone else mid-flight, this module owns its own storage and creates it
 * with `CREATE TABLE IF NOT EXISTS` on first use. It survives `db-reset`
 * (which drops named tables rather than the file), costs one statement at
 * boot, and the DDL is listed in docs/POS-INTEGRATION.md so it can be folded
 * into the mirrored schema whenever that stream next moves.
 */

import { sqlite } from "@/db";

import { hashBody, posError, posJson } from "./http";

/** Replay window. A till that has been offline for a day is placing a new sale. */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * An `in_flight` record older than this is treated as abandoned — the process
 * that claimed it died before it could finish. Without this, one crash locks
 * a key out for the whole TTL.
 */
const IN_FLIGHT_STALE_MS = 60_000;

/** How long a webhook delivery id is remembered, to reject a replay. */
export const WEBHOOK_MEMORY_MS = 60 * 60 * 1000;

const DDL = `
CREATE TABLE IF NOT EXISTS pos_idempotency (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  response_status INTEGER,
  response_body TEXT,
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  expires_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS pos_idempotency_scope_key_unique ON pos_idempotency (scope, key);
CREATE INDEX IF NOT EXISTS pos_idempotency_expires_idx ON pos_idempotency (expires_at);
`;

const globalForIdempotency = globalThis as unknown as { __fahrenheitPosIdempotency?: true };

function ensureTable(): void {
  if (globalForIdempotency.__fahrenheitPosIdempotency) return;
  sqlite.exec(DDL);
  globalForIdempotency.__fahrenheitPosIdempotency = true;
}

interface IdempotencyRow {
  id: number;
  scope: string;
  key: string;
  request_hash: string;
  status: string;
  response_status: number | null;
  response_body: string | null;
  created_at: number;
  completed_at: number | null;
  expires_at: number;
}

/** Printable ASCII, long enough to be a real key, short enough to index. */
export const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{8,255}$/;

export type IdempotencyScope =
  | "orders"
  | "inventory"
  | "products"
  | "customers"
  | "webhook";

export type IdempotencyBegin =
  | { state: "fresh" }
  | { state: "replay"; status: number; body: string }
  | { state: "in_progress" }
  | { state: "reuse" };

function prune(now: number): void {
  sqlite.prepare("DELETE FROM pos_idempotency WHERE expires_at <= ?").run(now);
}

/**
 * Claim a key, or discover that it has been used before.
 *
 * The insert is the lock: the unique index on `(scope, key)` means two
 * concurrent retries of the same request cannot both come back `fresh`, even
 * though better-sqlite3 gives us no other coordination primitive.
 */
export function beginIdempotentRequest(input: {
  scope: IdempotencyScope;
  key: string;
  raw: string;
  now: number;
}): IdempotencyBegin {
  ensureTable();
  prune(input.now);

  const requestHash = hashBody(input.raw);

  try {
    sqlite
      .prepare(
        `INSERT INTO pos_idempotency
           (scope, key, request_hash, status, created_at, expires_at)
         VALUES (?, ?, ?, 'in_flight', ?, ?)`,
      )
      .run(input.scope, input.key, requestHash, input.now, input.now + IDEMPOTENCY_TTL_MS);
    return { state: "fresh" };
  } catch {
    // Unique-constraint violation: somebody already owns this key.
  }

  const existing = sqlite
    .prepare("SELECT * FROM pos_idempotency WHERE scope = ? AND key = ?")
    .get(input.scope, input.key) as IdempotencyRow | undefined;

  if (!existing) {
    // The row was pruned between the failed insert and this read. Treat the
    // request as new rather than failing on a race the caller cannot fix.
    return { state: "fresh" };
  }

  if (existing.request_hash !== requestHash) return { state: "reuse" };

  if (existing.status === "completed" && existing.response_body !== null) {
    return {
      state: "replay",
      status: existing.response_status ?? 200,
      body: existing.response_body,
    };
  }

  if (input.now - existing.created_at > IN_FLIGHT_STALE_MS) {
    // The previous attempt died. Take the key over and re-run.
    sqlite
      .prepare(
        `UPDATE pos_idempotency
            SET status = 'in_flight', created_at = ?, completed_at = NULL,
                response_status = NULL, response_body = NULL, expires_at = ?
          WHERE id = ?`,
      )
      .run(input.now, input.now + IDEMPOTENCY_TTL_MS, existing.id);
    return { state: "fresh" };
  }

  return { state: "in_progress" };
}

/** Store the response so the next retry with this key replays it. */
export function completeIdempotentRequest(input: {
  scope: IdempotencyScope;
  key: string;
  status: number;
  body: string;
  now: number;
}): void {
  ensureTable();
  sqlite
    .prepare(
      `UPDATE pos_idempotency
          SET status = 'completed', response_status = ?, response_body = ?, completed_at = ?
        WHERE scope = ? AND key = ?`,
    )
    .run(input.status, input.body, input.now, input.scope, input.key);
}

/**
 * Release a key whose request failed unexpectedly.
 *
 * Only for 5xx and thrown errors: a 4xx is a decision, and replaying it is
 * correct. An unexpected failure is not a decision, and the caller must be
 * able to retry the same key.
 */
export function abandonIdempotentRequest(scope: IdempotencyScope, key: string): void {
  ensureTable();
  sqlite.prepare("DELETE FROM pos_idempotency WHERE scope = ? AND key = ?").run(scope, key);
}

/**
 * Remember a webhook delivery id. Returns false if it has been seen before,
 * which is the signal to acknowledge and do nothing.
 *
 * The signature's timestamp window already blocks a replay from outside five
 * minutes; this blocks one from inside it.
 */
export function rememberWebhookDelivery(deliveryId: string, now: number): boolean {
  ensureTable();
  prune(now);
  try {
    sqlite
      .prepare(
        `INSERT INTO pos_idempotency
           (scope, key, request_hash, status, created_at, completed_at, expires_at)
         VALUES ('webhook', ?, '', 'completed', ?, ?, ?)`,
      )
      .run(deliveryId, now, now, now + WEBHOOK_MEMORY_MS);
    return true;
  } catch {
    return false;
  }
}

/* ────────────────────────────────────────────────────────────────────────────
   The wrapper the route handlers actually use
   ──────────────────────────────────────────────────────────────────────────*/

export interface IdempotentHandlerResult {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

/**
 * Run a write handler under an idempotency key.
 *
 * Only a 2xx is stored for replay. A 4xx releases the key, because a 4xx
 * means the caller sent something wrong and their obvious next move is to fix
 * the body and send it again — locking them into `idempotency_key_reuse` for
 * twenty-four hours for that would be hostile. A thrown error also releases
 * the key: an unexpected failure is not a decision, and the caller must be
 * able to retry it.
 */
export async function runIdempotent(input: {
  scope: IdempotencyScope;
  keyHeader: string | null;
  required: boolean;
  raw: string;
  requestId: string;
  now: Date;
  handler: () => Promise<IdempotentHandlerResult> | IdempotentHandlerResult;
}): Promise<Response> {
  const { requestId } = input;
  const key = (input.keyHeader ?? "").trim();
  const nowMs = input.now.getTime();

  if (key === "") {
    if (input.required) {
      return posError(
        "idempotency_key_required",
        "Send an `Idempotency-Key` header. Reuse the same value when you retry so a dropped connection cannot ring the same transaction in twice.",
        { requestId },
      );
    }
    const result = await input.handler();
    return posJson(result.body, { requestId, status: result.status, headers: result.headers });
  }

  if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
    return posError(
      "invalid_request",
      "`Idempotency-Key` must be 8-255 printable ASCII characters. A UUID is ideal.",
      { requestId },
    );
  }

  const begun = beginIdempotentRequest({ scope: input.scope, key, raw: input.raw, now: nowMs });

  if (begun.state === "reuse") {
    return posError(
      "idempotency_key_reuse",
      "This Idempotency-Key has already been used with a different body. Generate a new key for a new request.",
      { requestId, headers: { "idempotency-key": key } },
    );
  }

  if (begun.state === "in_progress") {
    return posError(
      "request_in_progress",
      "The first request with this Idempotency-Key is still running. Retry in a moment.",
      { requestId, headers: { "idempotency-key": key, "retry-after": "2" } },
    );
  }

  if (begun.state === "replay") {
    return new Response(begun.body, {
      status: begun.status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-request-id": requestId,
        "cache-control": "no-store",
        "idempotency-key": key,
        "idempotency-replayed": "true",
      },
    });
  }

  let result: IdempotentHandlerResult;
  try {
    result = await input.handler();
  } catch (error) {
    abandonIdempotentRequest(input.scope, key);
    throw error;
  }

  const serialised = JSON.stringify(result.body);
  if (result.status >= 200 && result.status < 300) {
    completeIdempotentRequest({
      scope: input.scope,
      key,
      status: result.status,
      body: serialised,
      now: Date.now(),
    });
  } else {
    abandonIdempotentRequest(input.scope, key);
  }

  return new Response(serialised, {
    status: result.status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "x-request-id": requestId,
      "cache-control": "no-store",
      "idempotency-key": key,
      "idempotency-replayed": "false",
      ...result.headers,
    },
  });
}

/** Operational counts for /admin/integrations. */
export function idempotencyStats(now: number): { live: number; inFlight: number } {
  ensureTable();
  const row = sqlite
    .prepare(
      `SELECT
         count(*) AS live,
         sum(CASE WHEN status = 'in_flight' THEN 1 ELSE 0 END) AS inFlight
       FROM pos_idempotency WHERE expires_at > ?`,
    )
    .get(now) as { live: number; inFlight: number | null };
  return { live: row.live, inFlight: row.inFlight ?? 0 };
}
