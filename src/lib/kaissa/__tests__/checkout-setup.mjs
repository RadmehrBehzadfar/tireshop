/**
 * Setup for the tests that drive the checkout server action itself.
 *
 * Same idea as ./setup.mjs, one step further: the action lives in the App
 * Router, so besides `server-only` it imports next/headers, next/cache and
 * next/navigation. All four are mapped to stand-ins for the test process, and
 * then the project's TypeScript loader is registered.
 *
 * Import this first, then `await import()` the modules under test.
 */

import { registerHooks } from "node:module";

import "../../promotions/__tests__/ts-loader.mjs";

const EMPTY_MODULE = "data:text/javascript,export {};";
const NEXT_STUBS = new URL("./next-stubs.mjs", import.meta.url).href;

const STUBBED = new Map([
  ["server-only", EMPTY_MODULE],
  ["next/headers", NEXT_STUBS],
  ["next/cache", NEXT_STUBS],
  ["next/navigation", NEXT_STUBS],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const stub = STUBBED.get(specifier);
    if (stub) return { url: stub, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
