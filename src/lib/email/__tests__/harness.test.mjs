/**
 * The outbox under the shared test harness (src/test), the environment every
 * other unit's tests run in: Next's after() queued per request, and the global
 * `db` guarded against use inside a transaction (porting rule 10).
 *
 * The point: a caller that queues its email inside its own transaction — an
 * order and its confirmation, a swap reminder and its reminder_sent_at stamp —
 * gets the email delivered after the response, never touches the global `db`
 * while its transaction is open, and gets nothing at all if it rolls back.
 */

import "../../../test/setup.mjs";

import assert from "node:assert/strict";
import { test } from "node:test";

// Renamed on import: the React hooks lint rule reads any top-level use*() call as a hook.
import { flushAfter, outsideRequest, useTestDatabase as installTestDatabase } from "../../../test/index.mjs";

installTestDatabase();

const { db, emailOutbox } = await import("@/db");
const { queueEmail, deliverDue, useEmailProvider } = await import("@/lib/email/outbox");

function recorder() {
  const calls = [];
  return {
    calls,
    provider: {
      name: "fake",
      async send(email) {
        calls.push(email.outboxId);
        return { ok: true, messageId: `m-${email.outboxId}` };
      },
    },
  };
}

const confirmation = {
  kind: "order_confirmation",
  to: "amara@example.test",
  subject: "Order FT-7K2M9Q confirmed",
  text: "Your copy.",
  dedupeKey: "order_confirmation:harness",
};

test("queued inside a transaction, delivered by after() once the request ends", async () => {
  const { calls, provider } = recorder();
  useEmailProvider(provider);
  try {
    let id = null;
    await db.transaction(async (tx) => {
      id = await queueEmail(confirmation, { tx });
    });
    assert.equal(calls.length, 0, "nothing is sent before the response");

    await flushAfter();
    assert.deepEqual(calls, [id]);
    const [row] = await db.select().from(emailOutbox);
    assert.equal(row.status, "sent");
  } finally {
    useEmailProvider(null);
  }
});

test("a rolled-back transaction leaves no email and the kick finds nothing", async () => {
  const { calls, provider } = recorder();
  useEmailProvider(provider);
  try {
    await assert.rejects(
      db.transaction(async (tx) => {
        await queueEmail(confirmation, { tx });
        throw new Error("rollback");
      }),
      /rollback/,
    );
    await flushAfter();
    assert.equal(calls.length, 0);
    assert.equal((await db.select().from(emailOutbox)).length, 0);
  } finally {
    useEmailProvider(null);
  }
});

test("from a scheduled job (no request) the row waits for the drain", async () => {
  const { calls, provider } = recorder();
  useEmailProvider(provider);
  try {
    await outsideRequest(async () => {
      await queueEmail(confirmation);
      assert.equal(calls.length, 0);
      assert.deepEqual(await deliverDue(), { claimed: 1, sent: 1, failed: 0, dead: 0 });
    });
    assert.equal(calls.length, 1);
  } finally {
    useEmailProvider(null);
  }
});
