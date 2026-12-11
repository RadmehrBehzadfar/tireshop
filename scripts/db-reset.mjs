#!/usr/bin/env node
/**
 * Rebuild the LOCAL development database from nothing.
 *
 *   npm run db:reset              drop the app's tables, migrate, seed
 *   npm run db:reset -- --no-seed drop and migrate only
 *
 * With DATABASE_URL set, it must name a database on this machine (localhost,
 * 127.0.0.1, ::1, or the docker-compose service `db`); anything else is
 * refused with exit code 1, and there is no flag that changes that. With no
 * DATABASE_URL it is a dry run: it builds the shop in an in-memory Postgres,
 * prints what it made, and writes nothing anywhere.
 *
 * On hosted infrastructure (VERCEL, VERCEL_ENV, APP_ENV=production/preview)
 * it refuses outright, dry run included.
 *
 * NEVER put this in a build command. Production gets its schema from
 * `npm run db:migrate` and its first account from `npm run db:create-owner`.
 * The DEMO_MODE database is built by `npm run db:snapshot`.
 *
 * The schema comes from drizzle/ (generated from src/db/schema.ts), the same
 * migrations Supabase runs. There is no hand-written DDL here any more.
 */

import { createPostgresDb } from "@/db/client";
import { assertLocalDatabase, assertNotHosted } from "@/db/seed/guard";
import { seed } from "@/db/seed";
import { describeDatabase, describeFailure, dropAppObjects, migratedPglite } from "@/db/seed/scripts";

import { migratePostgres } from "./db-migrate.mjs";

async function main() {
  const skipSeed = process.argv.includes("--no-seed");
  const url = (process.env.DATABASE_URL ?? "").trim();
  const started = Date.now();

  // First, before the dry-run branch: on Vercel (or APP_ENV=production/preview)
  // this refuses whether or not DATABASE_URL is set, so a leftover
  // `npm run db:reset` in a build command fails the build instead of passing.
  assertNotHosted("db:reset");

  console.log("");
  console.log("  database reset");

  if (!url) {
    console.log("  no DATABASE_URL: dry run in an in-memory Postgres. Nothing is written anywhere.");
    console.log("  (for the DEMO_MODE database, run `npm run db:snapshot`)");
    const handle = await migratedPglite();
    try {
      console.log("  migrations applied");
      if (!skipSeed) await seed(handle.db);
    } finally {
      await handle.close();
    }
    console.log(`\n  dry run done in ${Date.now() - started} ms\n`);
    return;
  }

  // Throws, with the reason, for anything that is not this machine.
  assertLocalDatabase(url, "db:reset");
  console.log(`  ${describeDatabase(url)}`);

  const handle = createPostgresDb(url, { max: 1 });
  try {
    const dropped = await dropAppObjects(handle.db);
    console.log(`  dropped ${dropped.tables} tables and ${dropped.sequences} sequences`);

    await migratePostgres(url);
    console.log("  migrations applied");

    if (skipSeed) console.log("  --no-seed: schema only");
    else await seed(handle.db);
  } finally {
    await handle.close();
  }

  console.log(`\n  done in ${Date.now() - started} ms\n`);
}

main().catch((error) => {
  console.error(`\n  db:reset refused or failed: ${describeFailure(error)}\n`);
  process.exit(1);
});
