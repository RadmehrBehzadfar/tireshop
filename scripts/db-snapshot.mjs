#!/usr/bin/env node
/**
 * Build the demo database DEMO_MODE loads: data/demo-snapshot.tar.gz.
 *
 *   npm run db:snapshot
 *
 * An in-memory Postgres (PGlite), migrated from drizzle/ and seeded, then its
 * data directory dumped as a gzipped tarball. src/db/client.ts loads that file
 * into a fresh PGlite on start, so every copy of a demo deployment is a
 * private, fully stocked shop that resets when it restarts.
 *
 * Touches no real database, ever: DATABASE_URL is ignored. That makes it safe
 * to run in a hosted build, which is where the hosted demo's snapshot should
 * be made — see the privileged-account rule below.
 *
 * ── OWNER AND STAFF LOGINS IN THE SNAPSHOT ──────────────────────────────────
 *   DEMO_ADMIN_PASSWORD set    they use it
 *   hosted build (VERCEL set)  they get an unusable random password: a public
 *                              demo site never has owner / demo1234
 *   local machine              they use "demo1234", and this script says so,
 *                              because that file must not be what gets deployed
 * ────────────────────────────────────────────────────────────────────────────
 *
 * After writing, it proves the file: loads it exactly the way client.ts does
 * and counts what is inside.
 */

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { sql } from "drizzle-orm";

import { createPgliteDb } from "@/db/client";
import { firstRow } from "@/db/rows";
import { seed } from "@/db/seed";
import { describeFailure, migratedPglite } from "@/db/seed/scripts";

const OUTPUT = path.join(process.cwd(), "data", "demo-snapshot.tar.gz");

async function counts(db) {
  return firstRow(
    await db.execute(sql`
      select (select count(*) from products)::int as "products",
             (select count(*) from orders)::int as "orders",
             (select count(*) from users)::int as "users",
             (select count(*) from storage_contracts)::int as "storage",
             (select count(*) from appointments)::int as "appointments"
    `),
  );
}

async function main() {
  const started = Date.now();
  console.log("");
  console.log("  demo snapshot (in-memory Postgres; DATABASE_URL is not used)");

  const handle = await migratedPglite();
  let result;
  let expected;
  let archive;
  try {
    console.log("  migrations applied");
    result = await seed(handle.db);
    expected = await counts(handle.db);
    /* The PGlite client behind the drizzle handle. A checkpoint first, so the
       dump holds every page on disk rather than relying on WAL replay. */
    await handle.db.execute(sql`checkpoint`);
    archive = await handle.db.$client.dumpDataDir("gzip");
  } finally {
    await handle.close();
  }

  // Write beside the target, then rename: a reader never sees half a file.
  mkdirSync(path.dirname(OUTPUT), { recursive: true });
  const partial = `${OUTPUT}.partial`;
  writeFileSync(partial, Buffer.from(await archive.arrayBuffer()));
  renameSync(partial, OUTPUT);
  const megabytes = (statSync(OUTPUT).size / 1024 / 1024).toFixed(2);
  console.log(`\n  wrote data/demo-snapshot.tar.gz (${megabytes} MB)`);

  // Prove it: load the file the way src/db/client.ts does and count.
  const loaded = createPgliteDb({ snapshot: new Blob([readFileSync(OUTPUT)]) });
  let actual;
  try {
    actual = await counts(loaded.db);
  } finally {
    await loaded.close();
  }
  for (const key of Object.keys(expected)) {
    if (actual?.[key] !== expected[key]) {
      throw new Error(`the snapshot does not load back intact: ${key} is ${actual?.[key]}, expected ${expected[key]}`);
    }
  }
  console.log(
    `  verified: loads back with ${actual.products} products, ${actual.orders} orders, ` +
      `${actual.users} users, ${actual.storage} storage contracts, ${actual.appointments} appointments`,
  );

  if (result.privilegedLogins === "demo") {
    console.log("");
    console.log("  NOTE: this snapshot's owner and staff accounts use the published password demo1234.");
    console.log("  It is for this machine. Do not deploy it: a hosted build (VERCEL set) regenerates it");
    console.log("  with owner/staff sign-in disabled, or with DEMO_ADMIN_PASSWORD if that is set.");
  }

  console.log(`\n  done in ${Date.now() - started} ms\n`);
}

main().catch((error) => {
  console.error(`\n  db:snapshot failed: ${describeFailure(error)}\n`);
  process.exit(1);
});
