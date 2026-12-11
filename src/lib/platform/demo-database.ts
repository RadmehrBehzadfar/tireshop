import "server-only";

import { sql } from "drizzle-orm";

import { db as appDb, firstRow, type Db } from "@/db";

/**
 * The hosted demo's database carries a stamp, and a shared demo will not run
 * without it.
 *
 * DEMO_MODE=shared switches on things a real shop must never have: auth email
 * bodies kept and readable by anyone at /demo/inbox, and two-step sign-in
 * waived for the seeded staff. An environment variable alone is one careless
 * copy away from turning that on over the real shop's customers. So the demo
 * seed (scripts/db-seed-demo.mjs, db:demo-reset) stamps the database it filled,
 * and the server refuses to start in shared-demo mode against any database
 * without the stamp (src/instrumentation.ts). Only those two scripts write it,
 * and they only write it into a database they have just seeded from empty.
 *
 * The stamp is a comment on the users table: it lives with the schema, needs no
 * table or migration of its own, and nothing in the app reads or writes table
 * comments for any other reason.
 */

export const DEMO_DATABASE_STAMP = "tireshop: seeded demo database, fake data only";

export async function stampDemoDatabase(executor: Pick<Db, "execute">): Promise<void> {
  await executor.execute(sql.raw(`comment on table "users" is '${DEMO_DATABASE_STAMP}'`));
}

export async function isStampedDemoDatabase(executor: Pick<Db, "execute"> = appDb): Promise<boolean> {
  const row = firstRow<{ stamp: string | null }>(
    await executor.execute(sql`select obj_description('public.users'::regclass, 'pg_class') as "stamp"`),
  );
  return row?.stamp === DEMO_DATABASE_STAMP;
}
