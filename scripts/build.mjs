#!/usr/bin/env node
/**
 * The production build: `npm run build` (package.json "build": "node scripts/build.mjs").
 *
 *   1. Migrate the database, when this build has one and is allowed to.
 *   2. Seed the hosted demo's database when it is empty (DEMO_MODE=shared), or
 *      build the in-memory demo snapshot (DEMO_MODE=1).
 *   3. Run `next build` with every secret REMOVED from its environment.
 *
 * ── WHY STRIP THE BUILD'S ENVIRONMENT ───────────────────────────────────────
 * Turbopack records the environment it builds with into .next/cache, in
 * cleartext, and a CI cache or a container image that keeps .next keeps every
 * key that was in it. `next build` needs none of them: the database is opened
 * lazily on the first request (src/db/client.ts), and the Kaissa key, email
 * credentials and the rest are read at runtime by the server. So anything that
 * looks like a secret — a name containing KEY, SECRET, TOKEN, PASSWORD or DSN,
 * and every DATABASE_URL* — is removed before Next ever sees it. The names
 * removed are printed; the values never are.
 * ────────────────────────────────────────────────────────────────────────────
 *
 * ── WHEN IT MIGRATES ────────────────────────────────────────────────────────
 * With DATABASE_URL_DIRECT (preferred: the direct connection, port 5432) or
 * DATABASE_URL set. drizzle applies each pending migration once, in order, in a
 * transaction; with nothing pending it does nothing. A failed migration fails
 * the build, so the code that needs the new schema is never promoted onto the
 * old one.
 *
 * NOT on a Vercel preview build: a preview branch must not change the schema
 * of a database production is using. Give previews their own database (a
 * Supabase branch) and migrate it with `npm run db:migrate`.
 *
 * Never seeds and never resets. db:reset and db:seed refuse hosted databases,
 * and do not belong in a build.
 * ────────────────────────────────────────────────────────────────────────────
 */

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

/** Names that never reach `next build`. */
export const SECRET_NAME = /KEY|SECRET|TOKEN|PASSWORD|DSN/i;
export const DATABASE_NAME = /^DATABASE_URL/i;

/** The environment `next build` gets: this one, less every secret. */
export function buildEnvironment(source = process.env) {
  const env = {};
  const removed = [];
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (SECRET_NAME.test(name) || DATABASE_NAME.test(name)) removed.push(name);
    else env[name] = value;
  }
  return { env, removed: removed.sort() };
}

/** Whether this build should migrate, and against which URL. The URL is never printed. */
export function migrationPlan(source = process.env) {
  const url = (source.DATABASE_URL_DIRECT ?? "").trim() || (source.DATABASE_URL ?? "").trim();
  if (!url) return { migrate: false, reason: "no DATABASE_URL_DIRECT or DATABASE_URL" };
  if ((source.VERCEL_ENV ?? "").trim() === "preview") {
    return { migrate: false, reason: "a preview build never migrates a shared database" };
  }
  return { migrate: true, url, direct: Boolean((source.DATABASE_URL_DIRECT ?? "").trim()) };
}

function run(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: ROOT, env, stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${path.basename(args[0] ?? command)} ${args.slice(1).join(" ")} exited with ${signal ?? code}`));
    });
  });
}

/**
 * Why this build would deploy a site that cannot start, or null.
 *
 * On Vercel, a build with no DATABASE_URL and no DEMO_MODE=1 compiles fine and
 * is promoted, and then every request fails: there is no database to open.
 * That would replace a working deployment with a broken one, so the build
 * stops here instead and the previous deployment stays live.
 */
export function deploymentProblem(source = process.env) {
  if (!(source.VERCEL ?? "").trim()) return null;
  if ((source.DATABASE_URL ?? "").trim()) return null;
  if ((source.DEMO_MODE ?? "").trim() === "1") return null;
  return (
    "this Vercel build has neither DATABASE_URL nor DEMO_MODE=1, so the site it produces could not open a database. " +
    "Set DEMO_MODE=1 (the self-contained demo) or DATABASE_URL (a real database) in Vercel: " +
    "Project, Settings, Environment Variables. Then redeploy. Nothing was deployed; the previous deployment stays live."
  );
}

/** `npm run <script>`, through the npm that is running this build when there is one. */
function npmRun(script, env) {
  const npmCli = process.env.npm_execpath;
  if (npmCli && npmCli.endsWith(".js")) return run(process.execPath, [npmCli, "run", script], env);
  // Not started by npm: find it on the PATH (npm.cmd on Windows needs the shell).
  return new Promise((resolve, reject) => {
    const child = spawn("npm", ["run", script], { cwd: ROOT, env, stdio: "inherit", shell: process.platform === "win32" });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`npm run ${script} exited with ${code}`))));
  });
}

async function main() {
  const extraArgs = process.argv.slice(2);

  const problem = deploymentProblem();
  if (problem) throw new Error(problem);

  const plan = migrationPlan();
  if (plan.migrate) {
    const { migratePostgres } = await import("./db-migrate.mjs");
    console.log(`\n  build: migrating (${plan.direct ? "DATABASE_URL_DIRECT" : "DATABASE_URL"})`);
    const started = Date.now();
    await migratePostgres(plan.url);
    console.log(`  build: schema up to date in ${Date.now() - started} ms`);
  } else {
    console.log(`\n  build: not migrating — ${plan.reason}`);
  }

  /* The hosted demo (DEMO_MODE=shared) seeds its database the first time it is
     built, and leaves it alone after that (scripts/db-seed-demo.mjs). Only once
     the schema is known to be current, so never on a preview. */
  if ((process.env.DEMO_MODE ?? "").trim() === "shared") {
    if (plan.migrate) {
      console.log("  build: DEMO_MODE=shared, seeding the demo database if it is empty");
      await npmRun("db:seed-demo", process.env);
    } else {
      console.log("  build: DEMO_MODE=shared but this build did not migrate, so it does not seed either");
    }
  }

  if (process.env.DEMO_MODE === "1") {
    console.log("  build: DEMO_MODE=1, building the demo database");
    // The snapshot needs DEMO_ADMIN_PASSWORD, so it gets the full environment. It never opens DATABASE_URL.
    await npmRun("db:snapshot", process.env);
  }

  const { env, removed } = buildEnvironment();
  if (removed.length > 0) console.log(`  build: withheld from next build: ${removed.join(", ")}`);
  const nextBin = require.resolve("next/dist/bin/next");
  await run(process.execPath, [nextBin, "build", ...extraArgs], env);
}

// Run only when invoked directly, so the tests can import the helpers.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    /* The message only: a postgres-js error can carry the connection options,
       and those carry the password. */
    console.error(`\n  build failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exit(1);
  });
}
