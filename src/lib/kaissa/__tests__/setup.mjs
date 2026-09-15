/**
 * Setup for tests that import the server-only Kaissa modules.
 *
 * `server-only` throws whenever it is imported outside a React Server
 * Components build, which includes plain Node. This maps it to an empty module
 * for the test process only, then loads the project's TypeScript loader.
 *
 * Import this first, then `await import()` the modules under test.
 */

import { registerHooks } from "node:module";

import "../../promotions/__tests__/ts-loader.mjs";

const EMPTY_MODULE = "data:text/javascript,export {};";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: EMPTY_MODULE, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
