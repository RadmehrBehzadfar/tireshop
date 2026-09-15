/**
 * The better-sqlite3 connection and the drizzle instance over it.
 *
 * Server-only. `better-sqlite3` is in Next's default serverExternalPackages
 * list, so the native binding is required at runtime rather than bundled.
 *
 * The `server-only` package is not a dependency of this project, so the guard
 * below is a runtime check instead of a build-time one: importing this module
 * from a client component throws immediately rather than failing obscurely
 * inside the native binding.
 */

import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";

import * as schema from "./schema";

if (typeof window !== "undefined") {
  throw new Error(
    "@/db/client is server-only. Fetch data in a server component or route handler and pass it down.",
  );
}

/**
 * True inside a Vercel build and inside a deployed function. Vercel sets it;
 * nothing else does.
 */
const ON_VERCEL = Boolean(process.env.VERCEL);

/**
 * The seeded database as it ships inside the deployment.
 *
 * This path is written out as a literal on purpose: `@vercel/nft` traces it
 * statically at build time, and that trace is how the file gets into the
 * function bundle at all. Assembling it from a variable would make it
 * invisible to the tracer. `next.config.ts` pins it a second time with
 * `outputFileTracingIncludes`, because the tracer is not given the build
 * environment and so cannot know which branch below is taken.
 */
const BUNDLED_DATABASE = path.resolve(process.cwd(), path.join("data", "fahrenheit.db"));

/**
 * Where the running server actually opens the database.
 *
 * A Vercel function gets a read-only filesystem with exactly one exception,
 * /tmp, so on a deployment the bundled file is copied there and opened from
 * there instead. That copy belongs to one instance and lives only as long as
 * that instance: right for a demo, wrong for a shop taking orders. Moving the
 * data to Supabase is what retires this whole branch.
 *
 * Off Vercel nothing changes: same file scripts/db-reset.mjs writes to, and
 * `DATABASE_PATH` still overrides it. It may be relative — .env.example ships
 * it as `data/fahrenheit.db` — so it is resolved against the working directory
 * rather than handed to the driver raw.
 */
export const DATABASE_PATH = ON_VERCEL
  ? "/tmp/fahrenheit.db"
  : path.resolve(process.cwd(), process.env.DATABASE_PATH ?? path.join("data", "fahrenheit.db"));

function openDatabase(): Database.Database {
  const directory = path.dirname(DATABASE_PATH);
  if (!existsSync(directory)) mkdirSync(directory, { recursive: true });

  if (ON_VERCEL && !existsSync(DATABASE_PATH)) {
    /* Cold start: lay the bundled database down in /tmp before opening it.
       The sidecars come too. A clean close folds the WAL back into the .db,
       so usually there is nothing to copy — but when one does exist it holds
       writes the .db file does not, and taking the .db alone would lose them
       silently. */
    for (const suffix of ["", "-wal", "-shm"]) {
      const from = BUNDLED_DATABASE + suffix;
      if (existsSync(from)) copyFileSync(from, DATABASE_PATH + suffix);
    }

    /* better-sqlite3 creates a missing file rather than refusing, and no
       storefront page checks whether the tables exist — so a copy that
       silently missed would leave an empty database behind, every route
       failing on `no such table: products` for the life of the instance and
       nothing saying why. Fail here instead, where the message can. */
    if (!existsSync(DATABASE_PATH)) {
      throw new Error(
        `No database at ${DATABASE_PATH}, and none bundled at ${BUNDLED_DATABASE}. ` +
          "The seeded file was not traced into this function: check that the build ran " +
          "`npm run db:reset` and that outputFileTracingIncludes still covers data/fahrenheit.db*.",
      );
    }
  }

  const connection = new Database(DATABASE_PATH);

  // WAL keeps the dev server's reads from blocking behind a seed or an admin
  // write. NORMAL synchronous is the right trade for a single-machine demo.
  connection.pragma("journal_mode = WAL");
  connection.pragma("synchronous = NORMAL");
  connection.pragma("foreign_keys = ON");
  // A slow query beats SQLITE_BUSY when two route handlers write at once.
  connection.pragma("busy_timeout = 5000");

  return connection;
}

// Next's dev server re-evaluates modules on every HMR pass. Without a global
// singleton each pass would open another handle to the same file and the
// process would run out of them within a few edits.
const globalForDb = globalThis as unknown as {
  __fahrenheitSqlite?: Database.Database;
};

export const sqlite: Database.Database = globalForDb.__fahrenheitSqlite ?? openDatabase();

if (process.env.NODE_ENV !== "production") {
  globalForDb.__fahrenheitSqlite = sqlite;
}

export const db = drizzle(sqlite, { schema });

export type Db = typeof db;

/** True once scripts/db-reset.mjs has run. Route handlers can fail loudly. */
export function isDatabaseReady(): boolean {
  const row = sqlite
    .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'products'")
    .get() as { n: number };
  return row.n > 0;
}
