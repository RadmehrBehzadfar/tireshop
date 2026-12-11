#!/usr/bin/env node
/**
 * Seeds the HOSTED demo's database, once: `npm run db:seed-demo`.
 *
 * The hosted demo (DEMO_MODE=shared, src/lib/platform/demo-mode.ts) runs on a
 * real Postgres so every visitor and every server instance sees the same shop.
 * scripts/build.mjs runs this after migrating, on every build. It does nothing
 * when the database already holds data, so redeploying never touches orders
 * people have placed in the demo. To start the demo over, see db:demo-reset.
 *
 * Why this is not `db:seed`: db:seed refuses anything but a local database, on
 * purpose, so seed data can never land in the real shop. This refuses anything
 * but a database the deployment has explicitly declared to be a demo with
 * DEMO_MODE=shared, and only ever writes into an EMPTY one.
 *
 * Owner and staff sign in with DEMO_ADMIN_PASSWORD (at least 8 characters, and
 * on hosted infrastructure never the published demo1234). Without it they get
 * an unusable password; the demo customers always use demo1234.
 */

import { sql } from "drizzle-orm";

import { createPostgresDb } from "@/db/client";
import { firstRow } from "@/db/rows";
import { seed } from "@/db/seed";
import { describeDatabase, describeFailure, isMigrated } from "@/db/seed/scripts";
import { isStampedDemoDatabase, stampDemoDatabase } from "@/lib/platform/demo-database";
import { demoKind } from "@/lib/platform/demo-mode";

export function demoDatabaseUrl(env = process.env) {
  return ((env.DATABASE_URL_DIRECT ?? "").trim() || (env.DATABASE_URL ?? "").trim()) || null;
}

async function main() {
  if (demoKind() !== "shared") {
    throw new Error("db:seed-demo only seeds a hosted demo. Set DEMO_MODE=shared and DATABASE_URL.");
  }
  const url = demoDatabaseUrl();
  if (!url) throw new Error("no DATABASE_URL_DIRECT or DATABASE_URL");

  const started = Date.now();
  console.log(`\n  demo seed: ${describeDatabase(url)}`);
  const handle = createPostgresDb(url, { max: 1 });
  try {
    if (!(await isMigrated(handle.db))) {
      throw new Error("the database has no schema yet. Migrate first (`npm run db:migrate`, or let the build do it).");
    }
    const existing = firstRow(
      await handle.db.execute(sql`select (select count(*) from users)::int as "users", (select count(*) from products)::int as "products"`),
    );
    if ((existing?.users ?? 0) > 0 || (existing?.products ?? 0) > 0) {
      /* Never stamped here: a database that already holds data could be the
         real shop's, and the stamp is what lets the demo's public mailbox run. */
      const stamped = await isStampedDemoDatabase(handle.db);
      console.log(
        `  demo seed: already seeded (${existing.users} users, ${existing.products} products), left as it is` +
          (stamped ? "" : ". WARNING: it is not stamped as a demo database, so DEMO_MODE=shared will refuse to start on it."),
      );
      return;
    }
    // seed() prints its own summary and any warning about the owner password.
    await seed(handle.db);
    // The server refuses to run as a shared demo against an unstamped database.
    await stampDemoDatabase(handle.db);
  } finally {
    await handle.close();
  }
  console.log(`  demo seed: done in ${Date.now() - started} ms\n`);
}

main().catch((error) => {
  console.error(`\n  db:seed-demo refused or failed: ${describeFailure(error)}\n`);
  process.exit(1);
});
