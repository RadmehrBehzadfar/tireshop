#!/usr/bin/env node
/**
 * Create, or re-activate, the shop owner's account. Meant for production.
 *
 *   npm run db:create-owner -- --email owner@example.ca --name "Owner Name"
 *   npm run db:create-owner -- --email owner@example.ca --name "Owner Name" --force
 *
 * This is how a real database gets its first privileged account. The seed
 * never runs against production, so production starts with no demo accounts
 * at all, and no owner login is a password printed in a README.
 *
 * Against DATABASE_URL: refuses if an owner already exists unless --force;
 * creates the account (or promotes and re-activates the one with that email);
 * sets a strong random ONE-TIME password; clears any second-factor enrolment
 * so the owner enrols one at first sign-in; signs the account out everywhere;
 * records it in the audit log. The rules live in src/db/seed/owner.ts.
 *
 * The password is printed ONCE, to this terminal, and nowhere else: not a
 * file, not the audit log, not an error. For the same reason the script
 * refuses to run when its output is not a terminal (a pipe, a CI log, a hosted
 * build), where the password would be kept by whatever captures the output.
 *
 * Change the password after the first sign-in.
 */

import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";

import { createPostgresDb } from "@/db/client";
import { isHostedEnvironment } from "@/db/seed/guard";
import { createOrReactivateOwner, normaliseOwnerInput, OwnerRefusal } from "@/db/seed/owner";
import { describeDatabase, describeFailure, isMigrated } from "@/db/seed/scripts";

const USAGE = 'usage: npm run db:create-owner -- --email <address> --name "<full name>" [--force]';

function readArguments() {
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        email: { type: "string" },
        name: { type: "string" },
        force: { type: "boolean", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
  } catch (error) {
    throw new OwnerRefusal(`${error instanceof Error ? error.message : "bad arguments"}\n  ${USAGE}`);
  }
  if (!parsed.values.email || !parsed.values.name) throw new OwnerRefusal(USAGE);
  return { ...normaliseOwnerInput(parsed.values.email, parsed.values.name), force: parsed.values.force === true };
}

async function main() {
  const { email, name, force } = readArguments();

  const url = (process.env.DATABASE_URL ?? "").trim();
  if (!url) throw new OwnerRefusal("DATABASE_URL is not set. Point it at the database the owner account belongs in.");

  if (!process.stdout.isTTY || isHostedEnvironment()) {
    throw new OwnerRefusal(
      "run this in an interactive terminal on your own machine. Output here is not a terminal " +
        "(a pipe, a CI log or a hosted build), and the one-time password would be kept wherever it goes. " +
        "In Git Bash on Windows, prefix the command with `winpty`, or use PowerShell.",
    );
  }

  console.log("");
  console.log(`  owner account on ${describeDatabase(url)}`);

  // 24 characters of base64url: 144 bits, well past guessing, easy to type once.
  const password = randomBytes(18).toString("base64url");
  const handle = createPostgresDb(url, { max: 1 });
  let outcome;
  try {
    if (!(await isMigrated(handle.db))) {
      throw new OwnerRefusal("that database has no schema. Run `npm run db:migrate` against it first.");
    }
    outcome = await createOrReactivateOwner(handle.db, { email, name, password, force });
  } finally {
    await handle.close();
  }

  const verb = { created: "created", reset: "reset", promoted: "promoted to owner and re-activated" }[outcome.action];
  console.log(`  ${email} ${verb} (user ${outcome.userId}). Any existing session for it is signed out.`);
  console.log("");
  console.log("  ONE-TIME PASSWORD (shown once, stored nowhere; copy it now):");
  console.log("");
  console.log(`      ${password}`);
  console.log("");
  console.log("  Next: sign in with it, enrol an authenticator app when asked, then change the password.");
  console.log("");
}

main().catch((error) => {
  const message = error instanceof OwnerRefusal ? error.message : describeFailure(error);
  console.error(`\n  db:create-owner refused or failed: ${message}\n`);
  process.exit(1);
});
