#!/usr/bin/env node
/**
 * Seed a LOCAL Postgres that is already migrated and still empty.
 *
 *   npm run db:migrate && npm run db:seed
 *
 * Same wall as db:reset: DATABASE_URL must name a database on this machine,
 * or it refuses with exit code 1. There is no override. It also refuses a
 * database that already has users or products, rather than half-colliding
 * with them; `npm run db:reset` is the way to start again.
 *
 * Owner and staff accounts get "demo1234" only on a developer machine. Set
 * DEMO_ADMIN_PASSWORD to choose theirs. Customer demo accounts always use the
 * published demo password.
 */

import { createPostgresDb } from "@/db/client";
import { seed } from "@/db/seed";
import { assertLocalDatabase, assertNotHosted } from "@/db/seed/guard";
import { describeDatabase, describeFailure, isMigrated } from "@/db/seed/scripts";

async function main() {
  assertNotHosted("db:seed");
  const url = (process.env.DATABASE_URL ?? "").trim();
  if (!url) {
    throw new Error(
      "db:seed needs DATABASE_URL pointing at a local Postgres. " +
        "For a dry run with no database, use `npm run db:reset`; for the demo database, `npm run db:snapshot`.",
    );
  }

  // Throws, with the reason, for anything that is not this machine.
  assertLocalDatabase(url, "db:seed");

  const started = Date.now();
  console.log("");
  console.log(`  seeding ${describeDatabase(url)}`);

  const handle = createPostgresDb(url, { max: 1 });
  try {
    if (!(await isMigrated(handle.db))) {
      throw new Error("the database has no schema yet. Run `npm run db:migrate` first (or `npm run db:reset`).");
    }
    await seed(handle.db);
  } finally {
    await handle.close();
  }
  console.log(`\n  done in ${Date.now() - started} ms\n`);
}

main().catch((error) => {
  console.error(`\n  db:seed refused or failed: ${describeFailure(error)}\n`);
  process.exit(1);
});
