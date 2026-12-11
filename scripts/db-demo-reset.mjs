#!/usr/bin/env node
/**
 * Starts the hosted demo over: `npm run db:demo-reset -- --confirm=wipe-the-demo`
 *
 * Empties every table of the HOSTED demo's database (DEMO_MODE=shared) and
 * seeds it fresh, so the client sees a clean shop again after a round of test
 * orders. Run it from your own machine with the demo's connection strings in
 * the environment; it refuses to run on Vercel, refuses anything that is not
 * declared a shared demo, and does nothing without the confirmation flag.
 *
 * It cannot reach the real shop's database unless somebody sets
 * DEMO_MODE=shared against it, which is why the real shop's settings never
 * contain DEMO_MODE at all.
 */

import { sql } from "drizzle-orm";

import { createPostgresDb } from "@/db/client";
import { seed } from "@/db/seed";
import { assertNotHosted } from "@/db/seed/guard";
import { appObjects, describeDatabase, describeFailure, isMigrated } from "@/db/seed/scripts";
import { isStampedDemoDatabase, stampDemoDatabase } from "@/lib/platform/demo-database";
import { demoKind } from "@/lib/platform/demo-mode";

const CONFIRMATION = "--confirm=wipe-the-demo";

async function main() {
  assertNotHosted("db:demo-reset");
  if (demoKind() !== "shared") {
    throw new Error("db:demo-reset only resets a hosted demo. Set DEMO_MODE=shared and the demo's DATABASE_URL.");
  }
  if (!process.argv.includes(CONFIRMATION)) {
    throw new Error(`this deletes every order, customer and booking in the demo. Run it again with ${CONFIRMATION}`);
  }
  const url = (process.env.DATABASE_URL_DIRECT ?? "").trim() || (process.env.DATABASE_URL ?? "").trim();

  const started = Date.now();
  console.log(`\n  demo reset: ${describeDatabase(url)}`);
  const handle = createPostgresDb(url, { max: 1 });
  try {
    if (!(await isMigrated(handle.db))) throw new Error("the database has no schema yet");
    /* Only a database that is already a demo can be wiped as one. */
    if (!(await isStampedDemoDatabase(handle.db))) {
      throw new Error("this database is not stamped as the demo's. db:demo-reset only wipes a database db:seed-demo created.");
    }
    const { tables, sequences } = appObjects();
    await handle.db.transaction(async (tx) => {
      await tx.execute(sql.raw(`truncate table ${tables.map((t) => `"${t}"`).join(", ")} restart identity cascade`));
      for (const sequence of sequences) await tx.execute(sql.raw(`alter sequence "${sequence}" restart`));
    });
    console.log(`  demo reset: emptied ${tables.length} tables`);
    await seed(handle.db);
    await stampDemoDatabase(handle.db);
  } finally {
    await handle.close();
  }
  console.log(`  demo reset: done in ${Date.now() - started} ms\n`);
}

main().catch((error) => {
  console.error(`\n  db:demo-reset refused or failed: ${describeFailure(error)}\n`);
  process.exit(1);
});
