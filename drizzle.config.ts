/**
 * drizzle-kit config.
 *
 *   npm run db:generate   diff src/db/schema.ts against drizzle/ and write the
 *                         next numbered migration. Commit what it writes.
 *   npm run db:migrate    apply pending migrations (scripts/db-migrate.mjs, which
 *                         uses drizzle's migrator, not drizzle-kit).
 *   npx drizzle-kit studio  browse the database DATABASE_URL points at.
 *
 * Never `drizzle-kit push` against production. push changes the live schema
 * with no migration file, so the next deploy's migrations disagree with what
 * is actually there — and that disagreement surfaces as a failed deploy on the
 * day somebody needs a fix out quickly.
 *
 * Migrations run over the DIRECT connection (port 5432), not the transaction
 * pooler the app uses: DDL, and the migrator's own bookkeeping transaction,
 * want a session that stays on one backend.
 */

import type { Config } from "drizzle-kit";

export default {
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: {
    url:
      process.env.DATABASE_URL_DIRECT ??
      process.env.DATABASE_URL ??
      "postgres://postgres:postgres@127.0.0.1:55432/postgres",
  },
  strict: true,
  verbose: true,
} satisfies Config;
