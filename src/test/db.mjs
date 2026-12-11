/**
 * A real Postgres for every test file: PGlite in memory, built from the same
 * drizzle/ migrations production runs, installed as the app's `db`.
 *
 *   import "<relative>/src/test/setup.mjs";
 *   import { setupTestDatabase } from "<relative>/src/test/db.mjs";
 *
 *   setupTestDatabase();   // before: migrate · beforeEach: truncate · after: close
 *
 * ── WHY THIS SHAPE ──────────────────────────────────────────────────────────
 * One schema source. The SQLite suite built its scratch databases from a
 * hand-written copy of the DDL (and one test from a third, smaller copy), so a
 * test could pass against a table production did not have. Here the only DDL
 * is drizzle/*.sql, applied by drizzle's own migrator, exactly as
 * `npm run db:migrate` applies it to Supabase.
 *
 * Migrate once per FILE, truncate between tests. Booting PGlite and migrating
 * costs a few seconds; TRUNCATE ... RESTART IDENTITY CASCADE costs well under
 * a tenth of one, and leaves ids starting at 1 again so a test never depends
 * on what ran before it. `node --test` runs each file in its own process, so
 * files never share a database.
 *
 * ── THE TRANSACTION GUARD ───────────────────────────────────────────────────
 * Production runs one connection per instance (postgres-js, max 1). A query on
 * the global `db` made INSIDE `db.transaction(async (tx) => ...)` waits for a
 * connection the transaction is holding, forever. PGlite behaves the same —
 * one connection, so the test hangs rather than fails. The harness wraps the
 * database so that call throws at once instead, naming the rule it broke
 * (porting rule 10: inside a transaction, use `tx` for everything). Every
 * violation is also recorded, so a caller that catches errors broadly cannot
 * hide one: setupTestDatabase() fails the test in afterEach.
 * ────────────────────────────────────────────────────────────────────────────
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { after, afterEach, before, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";

import { sql } from "drizzle-orm";

import { resetRequestState } from "./next-stubs.mjs";

/* Nothing under "@/" is imported statically: a static import is resolved
   before setup.mjs has registered the hooks that make "@/" resolvable, so
   every project module below is loaded with `await import()`. */

const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle/", import.meta.url));

/** The two counters behind APT-/STG- references. Truncation does not touch sequences. */
const REFERENCE_SEQUENCES = ["appointment_reference_seq", "storage_reference_seq"];

let current = null;

/* ────────────────────────────────────────────────────────────────────────────
   The transaction guard
   ──────────────────────────────────────────────────────────────────────────*/

const transactionScope = new AsyncLocalStorage();

/** Everything on a drizzle database that starts a query or a transaction. */
const QUERY_ENTRY_POINTS = new Set([
  "select",
  "selectDistinct",
  "selectDistinctOn",
  "insert",
  "update",
  "delete",
  "execute",
  "transaction",
  "query",
  "with",
  "$with",
  "$count",
  "refreshMaterializedView",
]);

/** Recorded misuses since the last reset. */
const violations = [];

export class TransactionMisuseError extends Error {
  constructor(entryPoint) {
    super(
      `db.${entryPoint}() was called on the global database inside db.transaction(). ` +
        "In production (one pooled connection) this waits forever for the connection the " +
        "transaction holds. Use the transaction's `tx` for every query inside it (porting rule 10).",
    );
    this.name = "TransactionMisuseError";
  }
}

function guarded(real) {
  return new Proxy(real, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);

      if (property === "transaction") {
        return (callback, config) => {
          if (transactionScope.getStore()?.open) return misuse("transaction");
          return target.transaction(async (tx) => {
            const state = { open: true };
            try {
              return await transactionScope.run(state, () => callback(tx));
            } finally {
              // Work started inside and still running after the commit is
              // allowed to use `db` again: the connection is free by then.
              state.open = false;
            }
          }, config);
        };
      }

      if (typeof property === "string" && QUERY_ENTRY_POINTS.has(property) && transactionScope.getStore()?.open) {
        return misuse(property);
      }

      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function misuse(entryPoint) {
  const error = new TransactionMisuseError(entryPoint);
  violations.push(error);
  throw error;
}

/** Throws if any code used the global `db` inside a transaction since the last check. */
export function assertNoTransactionMisuse() {
  const found = violations.splice(0);
  if (found.length > 0) throw found[0];
}

/* ────────────────────────────────────────────────────────────────────────────
   Lifecycle
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * A fresh in-memory Postgres with every migration applied, installed as the
 * app's database. Returns `{ db }`, the same object `import { db } from "@/db"`
 * now reaches.
 */
export async function createTestDatabase() {
  if (current) throw new Error("createTestDatabase() was called twice without closeTestDatabase()");

  // Renamed on the way in: a call to anything named use* reads as a React hook to the linter.
  const { createPgliteDb, useDatabase: installDatabase } = await import("@/db/client");
  const { migrate } = await import("drizzle-orm/pglite/migrator");

  const handle = createPgliteDb();
  await migrate(handle.db, { migrationsFolder: MIGRATIONS_FOLDER });

  const db = guarded(handle.db);
  installDatabase({ ...handle, db });
  current = { db, handle, tables: await publicTables(handle.db) };
  violations.length = 0;
  return { db };
}

/**
 * Empty every table, restart every identity, and restart the reference
 * sequences, so each test starts from the database a fresh migration leaves.
 */
export async function resetTestDatabase() {
  const { db, tables } = requireCurrent();
  // One statement per execute: the extended query protocol refuses several.
  await db.execute(sql.raw(`truncate table ${tables.map(quoteIdent).join(", ")} restart identity cascade`));
  for (const name of REFERENCE_SEQUENCES) {
    await db.execute(sql.raw(`alter sequence ${quoteIdent(name)} restart with 1`));
  }
}

/** Close the database and detach it from the app. Safe to call twice. */
export async function closeTestDatabase() {
  if (!current) return;
  current = null;
  const { closeDatabase } = await import("@/db/client");
  // Closes the handle createTestDatabase() installed, which is ours.
  await closeDatabase();
}

/** The database installed by createTestDatabase(). */
export function testDb() {
  return requireCurrent().db;
}

/**
 * Registers the whole lifecycle on node:test's hooks for this file:
 *   before       createTestDatabase()
 *   beforeEach   resetTestDatabase(), and forget the default request's cookies
 *   afterEach    assertNoTransactionMisuse()
 *   after        closeTestDatabase()
 * Without the close, PGlite keeps the process alive and the file never ends.
 */
export function setupTestDatabase({ resetRequests = true } = {}) {
  before(async () => {
    await createTestDatabase();
  });
  beforeEach(async () => {
    await resetTestDatabase();
    if (resetRequests) resetRequestState();
  });
  afterEach(() => {
    assertNoTransactionMisuse();
  });
  after(async () => {
    await closeTestDatabase();
  });
}

/**
 * The first name this had, kept because tests were written against it. Prefer
 * setupTestDatabase(): eslint's react-hooks rule reads any top-level `use*()`
 * call as a React hook and fails the file.
 */
export const useTestDatabase = setupTestDatabase;

/* ────────────────────────────────────────────────────────────────────────────
   Reading the database back
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Every row of every table (or of the named ones), for "nothing changed"
 * assertions:
 *
 *   const before = await snapshotTables();
 *   await refusedAction();
 *   assert.deepEqual(await snapshotTables(), before);
 *
 * Rows are keyed by column name as Postgres spells them and sorted by their
 * first column, which is the primary key on every table here.
 */
export async function snapshotTables(names) {
  const { db, tables } = requireCurrent();
  const wanted = names ?? tables;
  const snapshot = {};
  for (const name of wanted) {
    if (!tables.includes(name)) throw new Error(`snapshotTables: there is no table named "${name}"`);
    const result = await db.execute(sql.raw(`select * from ${quoteIdent(name)} order by 1`));
    snapshot[name] = resultRows(result);
  }
  return snapshot;
}

/** Row counts per table, for a cheaper "what did that write" check. */
export async function tableCounts(names) {
  const { db, tables } = requireCurrent();
  const counts = {};
  for (const name of names ?? tables) {
    const [row] = resultRows(await db.execute(sql.raw(`select count(*)::int as n from ${quoteIdent(name)}`)));
    counts[name] = Number(row?.n ?? 0);
  }
  return counts;
}

/* ────────────────────────────────────────────────────────────────────────────
   Internals
   ──────────────────────────────────────────────────────────────────────────*/

function requireCurrent() {
  if (!current) throw new Error("No test database. Call createTestDatabase() (or setupTestDatabase()) first.");
  return current;
}

async function publicTables(db) {
  const result = await db.execute(
    sql`select tablename from pg_catalog.pg_tables where schemaname = 'public' order by tablename`,
  );
  return resultRows(result).map((row) => row.tablename);
}

/** src/db/rows.ts `rows()`: PGlite answers `{ rows }`, postgres-js an array. */
function resultRows(result) {
  if (Array.isArray(result)) return result;
  return Array.isArray(result?.rows) ? result.rows : [];
}

/** Table and sequence names come from pg_catalog or this file, never input; quoted anyway. */
function quoteIdent(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}
