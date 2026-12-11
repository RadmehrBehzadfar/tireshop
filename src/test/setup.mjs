/**
 * The one setup for every test that imports project code.
 *
 *   import "<relative>/src/test/setup.mjs";            // FIRST, before anything else
 *   const { placeOrder } = await import("@/app/(shop)/actions");
 *
 * It registers the project's TypeScript loader (scripts/lib/register-ts.mjs:
 * `@/` alias, extensionless imports, server-only as a no-op) and then points
 * the four Next runtime modules server code reaches for at ./next-stubs.mjs.
 * Hooks are registered synchronously on import, so modules under test must be
 * loaded with `await import()` AFTER this one — a static import would be
 * resolved before the hooks exist.
 *
 * This replaces three setups that disagreed: kaissa/__tests__/setup.mjs (no
 * Next stubs), kaissa/__tests__/checkout-setup.mjs (a global cookie jar) and
 * admin/__tests__/setup.mjs (a cookies() that threw, so no admin action could
 * be driven at all). Those files now forward here.
 */

import { registerHooks } from "node:module";

import "./isolate-env.mjs";
import "../../scripts/lib/register-ts.mjs";

/* The shell's configuration is removed and NODE_ENV forced to "test" by
   ./isolate-env.mjs; the lists are re-exported for the harness's own test. */
export { SCRUBBED_ENV_NAMES, SCRUBBED_ENV_PREFIXES } from "./isolate-env.mjs";

const NEXT_STUBS = new URL("./next-stubs.mjs", import.meta.url).href;

const STUBBED = new Set(["next/headers", "next/cache", "next/navigation", "next/server"]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    // The stub module itself loads the REAL next/server for NextResponse.
    if (STUBBED.has(specifier) && context.parentURL !== NEXT_STUBS) {
      return { url: NEXT_STUBS, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
