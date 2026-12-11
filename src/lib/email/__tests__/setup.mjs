/**
 * Setup for the email tests.
 *
 * Loads the project's TypeScript loader (which also maps `server-only` to a
 * no-op), then stands in for `next/server`: plain Node cannot resolve it, and
 * the one thing the outbox wants from it is `after()`. The stand-in records
 * each callback instead of running it, so a test can prove that queueing an
 * email schedules a delivery, then run that delivery when it chooses.
 *
 * Import this first, then `await import()` the modules under test.
 */

import { registerHooks } from "node:module";

import "../../promotions/__tests__/ts-loader.mjs";

const NEXT_SERVER = `data:text/javascript,${encodeURIComponent(
  `const queue = (globalThis.__afterCallbacks ??= []);
   export function after(callback) {
     if (globalThis.__outsideRequest) {
       throw new Error("\`after\` was called outside a request scope.");
     }
     queue.push(callback);
   }`,
)}`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/server") return { url: NEXT_SERVER, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

/** The callbacks `after()` has been handed, in order. Tests drain it. */
export function afterCallbacks() {
  return (globalThis.__afterCallbacks ??= []);
}
