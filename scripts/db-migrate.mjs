#!/usr/bin/env node
/**
 * Apply pending database migrations.
 *
 *   npm run db:migrate
 *
 * Reads DATABASE_URL_DIRECT, falling back to DATABASE_URL. Against Supabase,
 * set DATABASE_URL_DIRECT to the DIRECT connection (port 5432): the app's own
 * DATABASE_URL points at the transaction pooler (6543), which is right for
 * short queries and wrong for DDL, because the migrator wants its bookkeeping
 * and the migration in one session on one backend.
 *
 * Safe to run on every deploy. drizzle records applied migrations in
 * drizzle.__drizzle_migrations and applies each one exactly once, in order,
 * inside a transaction; a second run with nothing new does nothing.
 *
 * What it will not do: drop, reset or seed. Those are db-reset's job, and
 * db-reset refuses to touch anything but a local database.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_FOLDER = path.resolve(HERE, "..", "drizzle");

function describe(url) {
  try {
    const parsed = new URL(url);
    // Host and database only. Never the password, never the full URL.
    return `${parsed.hostname}:${parsed.port || "5432"}${parsed.pathname}`;
  } catch {
    return "(unparseable url)";
  }
}

function isLocal(url) {
  try {
    const host = new URL(url).hostname;
    return ["localhost", "127.0.0.1", "::1", "db"].includes(host);
  } catch {
    return false;
  }
}

export async function migratePostgres(url) {
  const client = postgres(url, {
    max: 1,
    prepare: false,
    ssl: isLocal(url) ? false : "require",
    onnotice: () => {},
  });
  try {
    await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await client.end({ timeout: 5 });
  }
}

async function main() {
  const url = (process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL ?? "").trim();
  if (!url) {
    console.error(
      "\n  db:migrate needs DATABASE_URL_DIRECT (or DATABASE_URL).\n" +
        "  DEMO_MODE builds its database with `npm run db:snapshot` instead.\n",
    );
    process.exit(1);
  }

  console.log(`\n  migrating ${describe(url)}`);
  const started = Date.now();
  await migratePostgres(url);
  console.log(`  up to date in ${Date.now() - started} ms\n`);
}

// Run only when invoked directly, so the build script can import migratePostgres.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    /* The message only. A postgres-js error can carry the connection options,
       and the connection options carry the password. */
    console.error(`\n  migration failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exit(1);
  });
}
