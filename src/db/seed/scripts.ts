/**
 * The pieces scripts/db-reset.mjs, db-seed.mjs and db-snapshot.mjs share:
 * building a migrated in-memory database, dropping a local one, and printing
 * a failure without leaking a connection string.
 *
 * Lives beside the seed rather than in scripts/ so it is TypeScript, and so
 * the test suite can build a seeded PGlite with exactly the code the demo
 * snapshot is built with.
 */

import { fileURLToPath } from "node:url";

import { is, sql } from "drizzle-orm";
import { getTableConfig, isPgSequence, PgTable } from "drizzle-orm/pg-core";
import { migrate } from "drizzle-orm/pglite/migrator";

import { createPgliteDb, type Db, type DatabaseHandle } from "../client";
import { firstRow } from "../rows";
import * as schema from "../schema";
import { databaseHosts, LocalOnlyError } from "./guard";

/** drizzle/, the generated migrations. The only source of the schema. */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../../drizzle/", import.meta.url));

/**
 * A fresh PGlite in memory with every migration applied and nothing else.
 * The same migrations Supabase gets, so what works here works there.
 */
export async function migratedPglite(): Promise<DatabaseHandle> {
  const handle = createPgliteDb();
  /* drizzle's PGlite migrator wants the concrete PgliteDatabase; the handle
     is typed as the driver-neutral Db. Same object. */
  await migrate(handle.db as unknown as Parameters<typeof migrate>[0], { migrationsFolder: MIGRATIONS_FOLDER });
  return handle;
}

/** True once the migrations have created the app's tables. */
export async function isMigrated(database: Db): Promise<boolean> {
  const row = firstRow<{ ready: boolean }>(
    await database.execute(sql`select to_regclass('public.products') is not null as "ready"`),
  );
  return row?.ready === true;
}

/**
 * The app's own tables and sequences, read from schema.ts so the drop list
 * can never drift from what the migrations create. Nothing else in the
 * database is touched: a developer's local Postgres may hold other projects.
 */
export function appObjects(): { tables: string[]; sequences: string[] } {
  const tables: string[] = [];
  const sequences: string[] = [];
  for (const value of Object.values(schema)) {
    if (is(value, PgTable)) tables.push(getTableConfig(value).name);
    else if (isPgSequence(value) && value.seqName) sequences.push(value.seqName);
  }
  return { tables: tables.sort(), sequences: sequences.sort() };
}

/**
 * Drop the app's tables, its sequences and drizzle's record of applied
 * migrations, so the next migrate starts from nothing. One transaction.
 *
 * The CALLER must have passed the database through assertLocalDatabase().
 * This function does not check again, because a second, different check is
 * how the two drift apart; it trusts the one guard.
 */
export async function dropAppObjects(database: Db): Promise<{ tables: number; sequences: number }> {
  const { tables, sequences } = appObjects();
  await database.transaction(async (tx) => {
    for (const table of tables) {
      // Names come from schema.ts, never from input; quoted as identifiers.
      await tx.execute(sql.raw(`drop table if exists "public"."${table}" cascade`));
    }
    for (const sequence of sequences) {
      await tx.execute(sql.raw(`drop sequence if exists "public"."${sequence}" cascade`));
    }
    await tx.execute(sql.raw(`drop table if exists "drizzle"."__drizzle_migrations"`));
  });
  return { tables: tables.length, sequences: sequences.length };
}

/**
 * One line for a failed script. A refusal prints as the sentence it is. Any
 * other error prints its message and its cause's message, never the error
 * object: a driver error can carry the connection options, and a database
 * error's text can carry the bound parameters.
 */
export function describeFailure(error: unknown): string {
  if (error instanceof LocalOnlyError) return error.message;
  if (!(error instanceof Error)) return "unknown error";
  /* drizzle wraps a failed statement as "Failed query: <sql>\nparams: <values>".
     The values are what must not be printed (password hashes, emails); the
     statement is useful. The database's own reason is on `cause`. */
  const message = (error.message.split("\nparams:")[0] ?? "").slice(0, 400);
  const cause = error.cause instanceof Error ? ` — ${error.cause.message}` : "";
  return `${message}${cause}`;
}

/**
 * Host(s) and database of a connection string. Never the credentials. Only
 * called on a URL that has already passed assertLocalDatabase(), so the host
 * list is the guard's strict, credential-free reading of it.
 */
export function describeDatabase(url: string): string {
  if (databaseHosts(url).length === 0) return "(unparseable url)";
  const rest = url.slice(url.indexOf("://") + 3);
  const end = rest.search(/[/?]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  // The guard allows at most one "@", so everything after it is host:port pairs.
  const hostPart = authority.slice(authority.indexOf("@") + 1);
  const database = /^\/([A-Za-z0-9_.-]+)/.exec(end === -1 ? "" : rest.slice(end))?.[1] ?? "";
  return `${hostPart}/${database}`;
}
