/**
 * P-012: a "use server" module may export nothing but async functions.
 *
 * Next turns every export of such a module into a POST endpoint, and refuses
 * to load one that exports anything else (E352: "can only export async
 * functions, found object"). The build does not catch it — the failure
 * happens when the module is first evaluated at runtime — which is how
 * EMPTY_GARAGE_STATE, a plain object exported from garage-actions.ts, took
 * every vehicle and address form down while the build stayed green.
 *
 * Two checks:
 *   1. every file in src/ that starts with the directive is read, and any
 *      export that is not `export async function` (or a type) fails the test;
 *   2. the auth and account action modules are imported and every runtime
 *      export is checked to be an AsyncFunction.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import "../../../test/setup.mjs";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

/** True when the file's first statement is the "use server" directive. */
function isServerModule(source) {
  const withoutComments = source.replace(/^\s*(\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*/, "");
  return /^["']use server["']/.test(withoutComments);
}

/** Every export statement that would put something other than an async function on the module. */
function badExports(source) {
  const bad = [];
  for (const match of source.matchAll(/^export\s+(?!async\s+function\b|type\b|interface\b)[^\n]*/gm)) {
    bad.push(match[0].trim());
  }
  return bad;
}

test("every \"use server\" module in src/ exports async functions and types only", () => {
  const offenders = [];
  const modules = [];
  for (const file of sourceFiles(SRC)) {
    if (file.includes(`${path.sep}__tests__${path.sep}`)) continue;
    const source = readFileSync(file, "utf8");
    if (!isServerModule(source)) continue;
    modules.push(path.relative(SRC, file));
    for (const statement of badExports(source)) offenders.push(`${path.relative(SRC, file)}: ${statement}`);
  }
  assert.ok(modules.length >= 5, `found the server-action modules (${modules.length})`);
  assert.deepEqual(offenders, [], "move these into a plain module and import them from there");
});

test("the checker itself catches the P-012 shape", () => {
  assert.deepEqual(badExports(`"use server";\nexport const EMPTY_GARAGE_STATE = {};\n`), [
    "export const EMPTY_GARAGE_STATE = {};",
  ]);
  assert.deepEqual(badExports(`export { helper };\nexport function sync() {}\n`).length, 2);
  assert.deepEqual(badExports(`export async function ok() {}\nexport type T = {};\n`), []);
  assert.equal(isServerModule(`/** doc */\n"use server";\n`), true);
  assert.equal(isServerModule(`import "server-only";\n`), false);
});

test("the auth and account action modules export only async functions at runtime", async () => {
  const modules = {
    "@/lib/auth/actions": await import("@/lib/auth/actions"),
    "@/lib/auth/account-actions": await import("@/lib/auth/account-actions"),
    "@/lib/auth/reset-actions": await import("@/lib/auth/reset-actions"),
    "@/lib/auth/mfa-actions": await import("@/lib/auth/mfa-actions"),
    "@/lib/auth/link-actions": await import("@/lib/auth/link-actions"),
    "@/lib/account/garage-actions": await import("@/lib/account/garage-actions"),
  };
  for (const [name, exported] of Object.entries(modules)) {
    const entries = Object.entries(exported);
    assert.ok(entries.length > 0, `${name} exports something`);
    for (const [key, value] of entries) {
      assert.equal(
        value?.constructor?.name,
        "AsyncFunction",
        `${name} exports ${key}, which is not an async function`,
      );
    }
  }
});
