/**
 * The three Next runtime modules the checkout action reaches for, small
 * enough to run under plain `node --test`.
 *
 * `cookies()` is a real jar, because the cart is addressed by its cookie:
 * clearing it at the end of a checkout is part of what these tests assert.
 * `revalidatePath` and `redirect` only have to behave the way the action
 * expects — one records, the other throws the way Next's does, which is how
 * a server action signals "this checkout finished".
 *
 * One module answers for next/headers, next/cache and next/navigation alike;
 * the resolve hook in checkout-setup.mjs points all three at it.
 */

/* ── next/headers ────────────────────────────────────────────────────────── */

const jar = new Map();

export function cookies() {
  return {
    get(name) {
      const value = jar.get(name);
      return value === undefined ? undefined : { name, value };
    },
    getAll() {
      return [...jar].map(([name, value]) => ({ name, value }));
    },
    set(name, value) {
      jar.set(name, String(value));
    },
    delete(name) {
      jar.delete(name);
    },
    has(name) {
      return jar.has(name);
    },
  };
}

export function headers() {
  return new Headers();
}

/** Test-side access to the jar. Not part of any Next API. */
export const cookieJar = {
  set: (name, value) => jar.set(name, String(value)),
  get: (name) => jar.get(name) ?? null,
  has: (name) => jar.has(name),
  clear: () => jar.clear(),
};

/* ── next/cache ──────────────────────────────────────────────────────────── */

export const revalidated = [];

export function revalidatePath(path, type) {
  revalidated.push({ path, type: type ?? null });
}

export function revalidateTag(tag) {
  revalidated.push({ tag });
}

/* ── next/navigation ─────────────────────────────────────────────────────── */

/** What Next throws out of `redirect()`: control flow, not a failure. */
export class RedirectError extends Error {
  constructor(url) {
    super(`NEXT_REDIRECT ${url}`);
    this.name = "RedirectError";
    this.url = url;
    this.digest = `NEXT_REDIRECT;push;${url};307;`;
  }
}

export function redirect(url) {
  throw new RedirectError(url);
}

export function permanentRedirect(url) {
  throw new RedirectError(url);
}

export function notFound() {
  throw new Error("NEXT_NOT_FOUND");
}

/** The redirect a settled promise carries, or null if it is not one. */
export function redirectOf(result) {
  const error = result?.status === "rejected" ? result.reason : null;
  return error instanceof RedirectError ? error.url : null;
}
