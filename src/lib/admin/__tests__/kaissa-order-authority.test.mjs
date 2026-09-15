/**
 * Who owns an order's status.
 *
 * Kaissa spec section 1: staff accept, fulfil, cancel and return orders inside
 * Kaissa, and *the website cannot change an order's status*. `kaissaOrderFor`
 * is the single query that decides whether an order belongs to Kaissa. The
 * order detail page reads it to decide whether to render transition buttons,
 * and `advanceOrderStatus` reads the same function to decide whether to accept
 * a POST at all — so the answer here is the whole lock, and these tests are
 * about the answer being right, and never throwing.
 *
 * Runs against a scratch SQLite file in the OS temp directory. It never opens
 * the demo database.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { after, before, describe, test } from "node:test";

import "./setup.mjs";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const scratch = mkdtempSync(path.join(tmpdir(), "fh-admin-"));
const dbPath = path.join(scratch, "scratch.db");

/** Only the three tables the query touches, with the columns it names. */
const DDL = `
  create table orders (
    id integer primary key autoincrement,
    reference text not null,
    status text not null
  );
  create table payments (
    id integer primary key autoincrement,
    provider text not null,
    reference text not null,
    order_id integer not null references orders(id),
    amount_cents integer not null,
    currency text not null default 'CAD',
    state text not null,
    authorised_at integer,
    captured_at integer,
    voided_at integer,
    void_reason text,
    expires_at integer,
    last_error text,
    created_at integer not null,
    updated_at integer not null
  );
  create table kaissa_orders (
    id integer primary key autoincrement,
    order_id integer not null references orders(id),
    external_order_id text not null,
    request_body text not null,
    state text not null default 'pending',
    attempts integer not null default 0,
    next_attempt_at integer,
    first_attempt_at integer,
    last_error_code text,
    last_http_status integer,
    last_request_id text,
    last_user_message text,
    payment_id integer references payments(id),
    kaissa_order_id text,
    kaissa_order_number text,
    kaissa_status text,
    exceptions text,
    idempotent_replay integer not null default 0,
    status_checked_at integer,
    delay_notified_at integer,
    last_notified_status text,
    created_at integer not null,
    updated_at integer not null
  );
`;

let raw;
let kaissaOrderFor;

const NOW = 1_789_000_000_000;

before(async () => {
  raw = new Database(dbPath);
  raw.exec(DDL);

  raw.prepare("insert into orders (id, reference, status) values (1, 'FT-1', 'paid')").run();
  raw.prepare("insert into orders (id, reference, status) values (2, 'FT-2', 'paid')").run();
  raw.prepare("insert into orders (id, reference, status) values (3, 'FT-3', 'pending')").run();

  raw
    .prepare(
      `insert into payments (id, provider, reference, order_id, amount_cents, currency, state,
                             authorised_at, expires_at, created_at, updated_at)
       values (7, 'simulated', 'sim_abc', 1, 102360, 'CAD', 'captured', ?, ?, ?, ?)`,
    )
    .run(NOW - 1000, NOW + 600_000, NOW, NOW);

  const exceptions = JSON.stringify([
    { kind: "oversell", severity: "error", detail: "Stock went to -1.", context: {}, status: "open" },
    { kind: "price_mismatch", severity: "warning", detail: "x".repeat(400) },
    { kind: 12, severity: null, detail: "" },
    "not an object",
  ]);

  raw
    .prepare(
      `insert into kaissa_orders (order_id, external_order_id, request_body, state, attempts,
                                  next_attempt_at, last_error_code, last_http_status,
                                  last_request_id, last_user_message, payment_id,
                                  kaissa_order_id, kaissa_order_number, kaissa_status,
                                  exceptions, idempotent_replay, status_checked_at,
                                  created_at, updated_at)
       values (1, 'web-FT-1', '{}', 'sent', 2, ?, 'SRV_001', 500, 'req-9', 'Please try again.',
               7, 'kso_1', 'OC-WEB-FT-1', 'accepted', ?, 1, ?, ?, ?)`,
    )
    .run(NOW + 60_000, exceptions, NOW - 500, NOW - 9000, NOW);

  // An order sent to Kaissa before a payment row existed, with junk in the
  // exceptions column: the page must still render.
  raw
    .prepare(
      `insert into kaissa_orders (order_id, external_order_id, request_body, state, exceptions,
                                  created_at, updated_at)
       values (2, 'web-FT-2', '{}', 'pending', 'not json at all', ?, ?)`,
    )
    .run(NOW, NOW);

  raw.close();

  process.env.DATABASE_PATH = dbPath;
  ({ kaissaOrderFor } = await import("@/lib/admin/queries"));
});

after(async () => {
  // Windows will not unlink a file that still has an open handle, and the
  // module under test holds one for the life of the process.
  try {
    const { sqlite } = await import("@/db");
    sqlite.close();
  } catch {
    /* already closed */
  }
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch {
    /* the OS will sweep its own temp directory */
  }
});

describe("kaissaOrderFor", () => {
  test("an order Kaissa never saw is not locked", () => {
    assert.equal(kaissaOrderFor(3), null);
    assert.equal(kaissaOrderFor(999), null);
  });

  test("an order Kaissa holds comes back whole", () => {
    const view = kaissaOrderFor(1);
    assert.ok(view, "order 1 should be locked");
    assert.equal(view.externalOrderId, "web-FT-1");
    assert.equal(view.state, "sent");
    assert.equal(view.orderNumber, "OC-WEB-FT-1");
    assert.equal(view.kaissaStatus, "accepted");
    assert.equal(view.attempts, 2);
    assert.equal(view.nextAttemptAt, NOW + 60_000);
    assert.equal(view.statusCheckedAt, NOW - 500);
  });

  test("the three fields Kaissa's own admin asks for are carried through", () => {
    const view = kaissaOrderFor(1);
    assert.equal(view.lastErrorCode, "SRV_001");
    assert.equal(view.lastHttpStatus, 500);
    assert.equal(view.lastRequestId, "req-9");
    assert.equal(view.lastUserMessage, "Please try again.");
  });

  test("SQLite's integer boolean becomes a real boolean", () => {
    assert.equal(kaissaOrderFor(1).idempotentReplay, true);
    assert.equal(kaissaOrderFor(2).idempotentReplay, false);
  });

  test("the payment comes with it, so the page never queries twice", () => {
    const payment = kaissaOrderFor(1).payment;
    assert.deepEqual(payment, {
      reference: "sim_abc",
      state: "captured",
      amountCents: 102360,
      expiresAt: NOW + 600_000,
    });
  });

  test("an order with no payment row reports no payment", () => {
    assert.equal(kaissaOrderFor(2).payment, null);
  });

  test("exceptions are parsed, normalised and capped", () => {
    const list = kaissaOrderFor(1).exceptions;
    assert.equal(list.length, 4);
    assert.deepEqual(list[0], {
      kind: "oversell",
      severity: "error",
      detail: "Stock went to -1.",
    });
    // Staff-typed text is capped rather than trusted to be short.
    assert.equal(list[1].detail.length, 300);
    // A non-string kind, a null severity and an empty detail all fall back.
    assert.deepEqual(list[2], {
      kind: "unknown",
      severity: "warning",
      detail: "No detail given.",
    });
    assert.deepEqual(list[3], {
      kind: "unknown",
      severity: "warning",
      detail: "No detail given.",
    });
  });

  test("unparseable exceptions read as none, not as a crash", () => {
    assert.deepEqual(kaissaOrderFor(2).exceptions, []);
  });

  test("a database without the Kaissa tables reads as no Kaissa order", () => {
    const surgeon = new Database(dbPath);
    surgeon.exec("drop table kaissa_orders");
    surgeon.close();

    // An older demo database must render an order page, not a stack trace.
    assert.equal(kaissaOrderFor(1), null);
  });
});
