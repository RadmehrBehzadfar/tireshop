#!/usr/bin/env node
/**
 * Fahrenheit Tire — additive database migration.
 *
 *   node scripts/db-migrate.mjs            add what the schema has and the file lacks
 *   node scripts/db-migrate.mjs --dry-run  report it, write nothing
 *
 * Brings an existing database up to the schema in scripts/db-reset.mjs without
 * a reset, so demo orders, accounts and bookings survive. Additive only:
 * CREATE TABLE IF NOT EXISTS and CREATE INDEX IF NOT EXISTS. It never drops,
 * deletes, alters or rewrites anything, and it checks that promise: every
 * table's row count is read before and after inside the same write
 * transaction, and any difference rolls the whole run back.
 *
 * The DDL is not copied here. db-reset.mjs's DDL is applied to an in-memory
 * database and that database's sqlite_master is the reference, so this script
 * cannot drift from the reset. A second run changes nothing.
 *
 * A column the reference has but an existing table lacks is reported and fails
 * the run without altering anything: reshaping a live table is a decision for
 * a person, not a side effect of a script.
 */

import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";

import { DB_PATH, DDL, SCHEMA_VERSION } from "./db-reset.mjs";

/** Without these the file is not this app's database, and a reset is the right tool. */
const CORE_TABLES = ["products", "orders", "users"];

/** sqlite_master's "CREATE [UNIQUE] TABLE|INDEX name ..." with IF NOT EXISTS added. */
export function withIfNotExists(createSql) {
  return createSql.replace(
    /^\s*CREATE\s+(UNIQUE\s+)?(TABLE|INDEX)\s+(?!IF\s+NOT\s+EXISTS\b)/i,
    (_match, unique, kind) => `CREATE ${unique ? "UNIQUE " : ""}${kind.toUpperCase()} IF NOT EXISTS `,
  );
}

function quoteIdentifier(name) {
  return `"${name.replaceAll('"', '""')}"`;
}

function userTables(database) {
  return database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .pluck()
    .all();
}

function rowCounts(database, tables) {
  return new Map(
    tables.map((table) => [table, database.prepare(`SELECT count(*) FROM ${quoteIdentifier(table)}`).pluck().get()]),
  );
}

/** Every table and index db-reset.mjs creates, in creation order, each table with its columns. */
export function referenceSchema() {
  const reference = new Database(":memory:");
  try {
    reference.exec(DDL);
    const objects = reference
      .prepare(
        `SELECT type, name, tbl_name AS tableName, sql FROM sqlite_master
          WHERE type IN ('table', 'index') AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
          ORDER BY rowid`,
      )
      .all();
    const columnsOf = reference.prepare("SELECT name FROM pragma_table_info(?)").pluck();
    return {
      tables: objects.filter((o) => o.type === "table").map((o) => ({ ...o, columns: columnsOf.all(o.name) })),
      indexes: objects.filter((o) => o.type === "index"),
    };
  } finally {
    reference.close();
  }
}

function planFor(database, reference) {
  const present = new Set(
    database.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").pluck().all(),
  );
  const columnsOf = database.prepare("SELECT name FROM pragma_table_info(?)").pluck();

  const drift = [];
  for (const table of reference.tables) {
    if (!present.has(table.name)) continue;
    const have = new Set(columnsOf.all(table.name));
    const missing = table.columns.filter((column) => !have.has(column));
    if (missing.length > 0) drift.push({ table: table.name, missing });
  }
  const drifted = new Set(drift.map((entry) => entry.table));

  return {
    tables: reference.tables.filter((table) => !present.has(table.name)),
    // An index over a column its table lacks would fail; the drift report covers that table instead.
    indexes: reference.indexes.filter((index) => !present.has(index.name) && !drifted.has(index.tableName)),
    drift,
  };
}

/**
 * Creates whatever is missing. Returns what was created (or, on a dry run,
 * would be), the row counts it checked, any column drift, and user_version
 * before and after. Throws, having rolled back, if a statement fails or a
 * row count moves.
 */
export function migrate(database, { dryRun = false } = {}) {
  const reference = referenceSchema();
  const versionBefore = database.pragma("user_version", { simple: true });

  const targetVersion = (plan) =>
    plan.drift.length === 0 && versionBefore < SCHEMA_VERSION ? SCHEMA_VERSION : versionBefore;
  const summarise = (plan, counts, versionAfter) => ({
    dryRun,
    tables: plan.tables.map((table) => table.name),
    indexes: plan.indexes.map((index) => index.name),
    drift: plan.drift,
    counts,
    userVersion: { before: versionBefore, after: versionAfter },
  });

  if (dryRun) {
    const plan = planFor(database, reference);
    return summarise(plan, rowCounts(database, userTables(database)), targetVersion(plan));
  }

  // IMMEDIATE takes the write lock before looking, so nothing can create or
  // fill a table between the plan and the change.
  return database
    .transaction(() => {
      const plan = planFor(database, reference);
      const existing = userTables(database);
      const before = rowCounts(database, existing);

      for (const table of plan.tables) database.exec(withIfNotExists(table.sql));
      for (const index of plan.indexes) database.exec(withIfNotExists(index.sql));

      const after = rowCounts(database, existing);
      for (const [table, count] of before) {
        if (after.get(table) !== count) {
          throw new Error(`Row count of ${table} moved from ${count} to ${after.get(table)}. Rolled back.`);
        }
      }

      const versionAfter = targetVersion(plan);
      if (versionAfter !== versionBefore) database.pragma(`user_version = ${versionAfter}`);
      return summarise(plan, before, versionAfter);
    })
    .immediate();
}

function main() {
  const dryRun = process.argv.includes("--dry-run");

  console.log("");
  console.log(`  FAHRENHEIT TIRE — database migrate${dryRun ? " (dry run)" : ""}`);
  console.log(`  ${DB_PATH}`);
  console.log("");

  if (!existsSync(DB_PATH)) {
    console.error("  No database file here. Build one with: npm run db:reset\n");
    process.exitCode = 1;
    return;
  }

  const database = new Database(DB_PATH, { fileMustExist: true });
  try {
    // The dev server may be writing; wait for it rather than failing with SQLITE_BUSY.
    database.pragma("busy_timeout = 5000");

    const present = new Set(userTables(database));
    const absent = CORE_TABLES.filter((table) => !present.has(table));
    if (absent.length > 0) {
      console.error(`  This is not a Fahrenheit Tire database (no ${absent.join(", ")}).`);
      console.error("  Build one with: npm run db:reset\n");
      process.exitCode = 1;
      return;
    }

    const result = migrate(database, { dryRun });
    const verb = dryRun ? "would create" : "created";

    if (result.tables.length === 0 && result.indexes.length === 0) {
      console.log("  up to date: nothing to create");
    } else {
      for (const name of result.tables) console.log(`  ${verb} table  ${name}`);
      for (const name of result.indexes) console.log(`  ${verb} index  ${name}`);
    }

    const core = CORE_TABLES.map((table) => `${table} ${result.counts.get(table)}`).join(" · ");
    console.log("");
    console.log(`  rows ${dryRun ? "found" : "unchanged"} in ${result.counts.size} existing tables: ${core}`);
    const { before, after } = result.userVersion;
    console.log(`  user_version ${before}${after === before ? "" : ` ${dryRun ? "would become" : "->"} ${after}`}`);

    if (result.drift.length > 0) {
      console.error("");
      console.error("  Column drift: these existing tables lack columns the schema expects.");
      for (const { table, missing } of result.drift) console.error(`    ${table}: ${missing.join(", ")}`);
      console.error("  Nothing was altered. Rebuild with npm run db:reset, or add the columns deliberately.");
      process.exitCode = 1;
    }
  } finally {
    database.close();
  }
  console.log("");
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) || process.argv[1].endsWith("db-migrate.mjs"));

if (invokedDirectly) {
  try {
    main();
  } catch (error) {
    console.error("\n  db-migrate failed:\n");
    console.error(error);
    process.exitCode = 1;
  }
}
