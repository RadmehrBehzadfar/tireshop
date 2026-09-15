/**
 * drizzle-kit config.
 *
 * The demo is provisioned by `node scripts/db-reset.mjs`, which applies raw
 * DDL that mirrors src/db/schema.ts — no TypeScript build step, no migration
 * folder to keep in sync during a week of concurrent work. drizzle-kit is here
 * for the two things it is genuinely better at:
 *
 *   npx drizzle-kit studio    — browse and edit data/fahrenheit.db
 *   npx drizzle-kit generate  — produce SQL to diff against the hand DDL when
 *                               schema.ts changes, as a drift check
 *
 * Do not run `drizzle-kit push` against the demo database; db-reset.mjs owns
 * the shape of that file.
 */

import path from "node:path";

import type { Config } from "drizzle-kit";

export default {
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dialect: "sqlite",
  dbCredentials: {
    url: process.env.DATABASE_PATH ?? path.join("data", "fahrenheit.db"),
  },
  strict: true,
  verbose: true,
} satisfies Config;
