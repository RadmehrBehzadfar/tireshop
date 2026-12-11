/**
 * Lets plain `node` import the project's TypeScript directly: the test suite
 * (`node --test`) and the database scripts both register it.
 *
 * Node 24 strips types on its own, but it will not resolve an extensionless
 * specifier or the project's `@/*` alias — both of which are everywhere in
 * this codebase. Two small hooks close that gap, so the tests run against the
 * exact source the app imports, with no build step, no ts-node and no
 * duplicate copy of the pricing rules to drift out of sync.
 *
 * Registered synchronously on import, so a test file must `await import()` the
 * modules under test *after* importing this one.
 *
 * ── NODE VERSION ────────────────────────────────────────────────────────────
 * Two runtime features carry this file: `module.registerHooks` (Node 22.15+)
 * and type stripping ON BY DEFAULT (Node 22.18+; earlier 22.x needed a flag).
 * package.json allows any 22.x, so an older 22 would fail with a syntax error
 * deep inside some .ts file. Checked here instead, once, with the fix in the
 * message.
 * ────────────────────────────────────────────────────────────────────────────
 */

import { existsSync } from "node:fs";
import * as nodeModule from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const [major, minor] = process.versions.node.split(".").map(Number);
const tooOld = major < 22 || (major === 22 && minor < 18);
if (tooOld || typeof nodeModule.registerHooks !== "function" || process.features?.typescript === false) {
  throw new Error(
    `Node ${process.versions.node} cannot run this project's TypeScript directly: it needs ` +
      "Node 22.18 or later (module.registerHooks and type stripping without a flag). " +
      "Upgrade Node, or run under the version Vercel uses.",
  );
}
const { registerHooks } = nodeModule;

/** …/src/, derived from this file's own location rather than the cwd. */
const SRC_ROOT = new URL("../../src/", import.meta.url).href;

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

/**
 * `server-only` and `client-only` are build-time markers: each resolves to a
 * module that throws if it is pulled into the wrong bundle. Outside a Next
 * build there is no bundle and no wrong side, so importing a server module in
 * a test would throw for a reason that does not apply. They become no-ops here
 * — the marker still does its job where it matters, which is the build.
 */
const NO_OP_MODULE = "data:text/javascript,export{}";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only" || specifier === "client-only") {
      return { url: NO_OP_MODULE, shortCircuit: true };
    }

    // The alias always points at project source, so it is always ours.
    if (specifier.startsWith("@/")) {
      return resolveProjectFile(new URL(specifier.slice(2), SRC_ROOT), specifier, context, nextResolve);
    }

    // Only take over relative imports made BY project source. A CommonJS
    // dependency doing its own `require("./lib/...")` must be left alone, or
    // the dependency stops loading.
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
