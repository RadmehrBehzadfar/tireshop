import "server-only";

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { PGlite, types as pgliteTypes } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { firstRow } from "./rows";
import * as schema from "./schema";

/**
 * The database connection.
 *
 * ── WHICH DATABASE, DECIDED ONCE ────────────────────────────────────────────
 *   DATABASE_URL set         Postgres over postgres-js. Production is Supabase
 *                            through its TRANSACTION pooler (port 6543); local
 *                            development can point at the docker-compose one.
 *   DEMO_MODE=1, no URL      PGlite in memory, loaded from a seeded snapshot
 *                            (data/demo-snapshot.tar.gz). Every copy of the
 *                            app gets its own private shop that resets when it
 *                            restarts. For demos and zero-setup development.
 *   neither                  Refuse, with a message that says what to set.
 *
 * There is deliberately no third option that "just works". The old build fell
 * back to demo behaviour whenever configuration was missing, which on a live
 * site meant recording orders as paid when nothing had been charged.
 * ────────────────────────────────────────────────────────────────────────────
 *
 * ── LAZY, ON PURPOSE ────────────────────────────────────────────────────────
 * Nothing connects when this module is imported. `next build` imports server
 * modules to collect page data, and the build runs with every secret stripped
 * from its environment (scripts/build.mjs), so a connection opened at import
 * would fail every build. The first query opens it; a misconfiguration throws
 * there, on a request, where it is visible.
 * ────────────────────────────────────────────────────────────────────────────
 */

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;
/** The handle inside `db.transaction(async (tx) => ...)`. Use it, never `db`, in there. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type DatabaseMode = "postgres" | "demo";

type Handle = { db: Db; mode: DatabaseMode; close: () => Promise<void> };

/**
 * Where the demo snapshot lives. Written by scripts/db-snapshot.mjs, and pinned
 * into the server bundle by outputFileTracingIncludes in next.config.ts.
 */
function demoSnapshotPath(): string {
  return path.join(/* turbopackIgnore: true */ process.cwd(), "data", "demo-snapshot.tar.gz");
}

/**
 * Postgres returns bigint (int8) as a string, because it can exceed what a JS
 * number holds exactly. Every bigint in this schema is a millisecond timestamp
 * or a count, all far below 2^53, so reading them as numbers is exact — and
 * leaving them as strings is how `count + count` becomes "53" in production
 * while the tests, on a different driver, pass.
 */
const INT8_OID = 20;
const parseInt8 = (value: string) => Number(value);

function isLocalHost(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "db";
  } catch {
    return false;
  }
}

export function createPostgresDb(url: string, options: { max?: number } = {}): Handle {
  const client = postgres(url, {
    /* Supabase's transaction pooler hands each statement to whichever backend
       is free, so a statement prepared on one does not exist on the next.
       Prepared statements must be off, or queries fail at random. */
    prepare: false,
    /* One connection per serverless instance. Supabase counts connections,
       and many warm instances each holding a pool is how a small project hits
       "too many clients" on a busy Saturday in October. */
    max: options.max ?? Number(process.env.DATABASE_POOL_MAX ?? 1),
    idle_timeout: 20,
    connect_timeout: 10,
    ssl: isLocalHost(url) ? false : "require",
    types: {
      bigint: { to: INT8_OID, from: [INT8_OID], serialize: (value: number) => String(value), parse: parseInt8 },
    },
    // Postgres NOTICEs (e.g. "relation already exists, skipping") are not errors.
    onnotice: () => {},
  });

  return {
    db: drizzlePostgres(client, { schema }) as unknown as Db,
    mode: "postgres",
    close: () => client.end({ timeout: 5 }),
  };
}

/**
 * An in-memory Postgres. With a snapshot, it starts as a fully seeded shop;
 * without one, empty (the test harness applies migrations itself).
 */
export function createPgliteDb(options: { snapshot?: Blob } = {}): Handle {
  const client = new PGlite({
    ...(options.snapshot ? { loadDataDir: options.snapshot } : {}),
    parsers: { [pgliteTypes.INT8]: parseInt8 },
  });
  return {
    db: drizzlePglite(client, { schema }) as unknown as Db,
    mode: "demo",
    close: () => client.close(),
  };
}

function openFromEnvironment(): Handle {
  const url = (process.env.DATABASE_URL ?? "").trim();
  if (url) return createPostgresDb(url);

  if (process.env.DEMO_MODE === "1") {
    const file = demoSnapshotPath();
    if (!existsSync(file)) {
      throw new Error(
        "DEMO_MODE is on but there is no demo database at data/demo-snapshot.tar.gz. " +
          "Build it with `npm run db:snapshot`.",
      );
    }
    return createPgliteDb({ snapshot: new Blob([readFileSync(file)]) });
  }

  throw new Error(
    "No database is configured. Set DATABASE_URL to a Postgres connection string " +
      "(Supabase's transaction pooler in production), or set DEMO_MODE=1 for a " +
      "self-contained demo shop that resets on restart. See .env.example.",
  );
}

/* One handle per process, in EVERY environment. Next's dev server re-evaluates
   modules on each edit, and a serverless instance serves many requests; both
   must reuse the connection rather than open another each time. */
const globalForDb = globalThis as unknown as { __tireshopDb?: Handle };

function handle(): Handle {
  if (!globalForDb.__tireshopDb) globalForDb.__tireshopDb = openFromEnvironment();
  return globalForDb.__tireshopDb;
}

/**
 * The database. A proxy so that importing it costs nothing and opens nothing;
 * the real connection is made by the first call on it.
 */
export const db: Db = new Proxy({} as Db, {
  get(_target, property) {
    const real = handle().db as unknown as Record<PropertyKey, unknown>;
    const value = Reflect.get(real, property, real);
    return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(real) : value;
  },
});

/** Which kind of database this process is using. Opens the connection if needed. */
export function databaseMode(): DatabaseMode {
  return handle().mode;
}

/** True once the schema has been migrated. Route handlers can fail loudly without it. */
export async function isDatabaseReady(): Promise<boolean> {
  try {
    const row = firstRow<{ ready: boolean }>(
      await db.execute(sql`select to_regclass('public.products') is not null as ready`),
    );
    return row?.ready === true;
  } catch {
    return false;
  }
}

/**
 * Point the app's `db` at a specific database. For the test suite (a fresh
 * PGlite per test file) and for scripts that build a database and then run
 * app code against it (the demo snapshot). Never called by the app itself.
 */
export function useDatabase(next: Handle): void {
  globalForDb.__tireshopDb = next;
}

export type DatabaseHandle = Handle;

/** For scripts and tests. The app never closes its connection. */
export async function closeDatabase(): Promise<void> {
  const current = globalForDb.__tireshopDb;
  globalForDb.__tireshopDb = undefined;
  if (current) await current.close();
}
