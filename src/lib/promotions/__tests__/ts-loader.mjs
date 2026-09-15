/**
 * Lets `node --test` import the engine's TypeScript directly.
 *
 * Node 24 strips types on its own, but it will not resolve an extensionless
 * specifier or the project's `@/*` alias — both of which are everywhere in
 * this codebase. Two small hooks close that gap, so the tests run against the
 * exact source the app imports, with no build step, no ts-node and no
 * duplicate copy of the pricing rules to drift out of sync.
 *
 * Registered synchronously on import, so a test file must `await import()` the
 * modules under test *after* importing this one.
 */

import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

/** …/src/, derived from this file's own location rather than the cwd. */
const SRC_ROOT = new URL("../../../", import.meta.url).href;

const TS_LIKE = /\.(m|c)?tsx?$/;
const ALREADY_EXPLICIT = /\.(m|c)?[jt]sx?$/;

function typescriptFormat(url) {
  return url.endsWith(".cts") ? "commonjs-typescript" : "module-typescript";
}

function resolved(href) {
  return TS_LIKE.test(href)
    ? { url: href, format: typescriptFormat(href), shortCircuit: true }
    : { url: href, shortCircuit: true };
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    // The alias always points at project source, so it is always ours.
    if (specifier.startsWith("@/")) {
      return resolveProjectFile(new URL(specifier.slice(2), SRC_ROOT), specifier, context, nextResolve);
    }

    // Only take over relative imports made BY project source. A CommonJS
    // dependency doing its own `require("./database")` must be left alone, or
    // better-sqlite3 stops loading.
    const parent = context.parentURL ?? "";
    const isOurs = parent.startsWith(SRC_ROOT) || (parent.startsWith("file:") && TS_LIKE.test(parent));
    if (!isOurs || !(specifier.startsWith("./") || specifier.startsWith("../"))) {
      return nextResolve(specifier, context);
    }

    return resolveProjectFile(new URL(specifier, parent), specifier, context, nextResolve);
  },

  // The project's package.json has no "type" field, so without this Node
  // reparses every .ts file as CommonJS first and prints a warning per module.
  load(url, context, nextLoad) {
    if (!TS_LIKE.test(url)) return nextLoad(url, context);
    return nextLoad(url, { ...context, format: typescriptFormat(url) });
  },
});

function resolveProjectFile(url, specifier, context, nextResolve) {
  if (ALREADY_EXPLICIT.test(url.pathname)) return resolved(url.href);

  const path = fileURLToPath(url);
  for (const candidate of [`${path}.ts`, `${path}.tsx`, `${path}/index.ts`]) {
    if (existsSync(candidate)) return resolved(pathToFileURL(candidate).href);
  }
  // Not a TypeScript module after all — let Node resolve it the usual way.
  return nextResolve(specifier, context);
}
