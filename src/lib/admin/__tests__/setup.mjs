/**
 * Setup for tests that import the admin query layer from plain Node.
 *
 * `@/lib/admin/queries` reaches the session guard, which imports `next/headers`
 * and `next/navigation`; those resolve only inside Next's own build. The hooks
 * below map them — and `server-only` — to stubs that throw if anything
 * actually calls them, so a test that accidentally reaches a request-scoped
 * API fails loudly instead of passing for the wrong reason.
 *
 * Import this first, then `await import()` the modules under test.
 */

import { registerHooks } from "node:module";

import "../../promotions/__tests__/ts-loader.mjs";

const EMPTY = "data:text/javascript,export {};";

const STUBS = {
  "server-only": EMPTY,
  "next/headers": `data:text/javascript,${encodeURIComponent(
    `const out = () => { throw new Error("next/headers is not available outside a request"); };
     export const cookies = out;
     export const headers = out;
     export const draftMode = out;`,
  )}`,
  "next/navigation": `data:text/javascript,${encodeURIComponent(
    `export function redirect(to) { throw new Error("redirect(" + to + ")"); }
     export function notFound() { throw new Error("notFound()"); }
     export function permanentRedirect(to) { throw new Error("permanentRedirect(" + to + ")"); }`,
  )}`,
  "next/cache": `data:text/javascript,${encodeURIComponent(
    `export function revalidatePath() {}
     export function revalidateTag() {}`,
  )}`,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    const stub = STUBS[specifier];
    if (stub) return { url: stub, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
