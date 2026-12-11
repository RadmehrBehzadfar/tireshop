/**
 * next/headers, next/cache, next/navigation and next/server, small enough to
 * run a server action or a server component's data code under plain
 * `node --test`.
 *
 * One module answers for all four; the resolve hook in ./setup.mjs points
 * every one of them here, so the app and the test share one instance of the
 * state below.
 *
 * ── REQUESTS ────────────────────────────────────────────────────────────────
 * Next scopes cookies() and headers() to the request being served. So does
 * this: every call made inside `withRequest(request, fn)` (and runAs() in
 * ./session.mjs, which is built on it) sees that request's cookies and
 * headers, through AsyncLocalStorage. Two actors can therefore run at once —
 * a customer and a staff member racing for the same order — without sharing a
 * cookie jar, which the old single global jar could not model.
 *
 * Calls made outside withRequest() fall back to a DEFAULT request, which is
 * what the older single-actor tests use: seed a cookie, call the action, read
 * the cookie back. outsideRequest() is the opposite case — no request at all,
 * as for a scheduled job — where cookies(), headers() and after() throw.
 *
 * A request's cookies belong to its BROWSER, not to the request: a browser is
 * a jar that outlives one request, exactly like the real thing, so "sign in,
 * then sign out, then load the page" is three requests sharing one browser.
 * ────────────────────────────────────────────────────────────────────────────
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";

/* ────────────────────────────────────────────────────────────────────────────
   Browsers and requests
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * A cookie jar that persists across requests. Values are stored with the
 * options they were set with, so a test can assert `httpOnly` or `path`.
 */
export class TestBrowser {
  constructor({ cookies = {}, headers = {} } = {}) {
    /** name -> { name, value, ...options } */
    this.jar = new Map();
    /** Sent with every request this browser makes, unless a request overrides it. */
    this.headers = { ...headers };
    for (const [name, value] of Object.entries(cookies)) this.setCookie(name, value);
  }

  setCookie(name, value, options = {}) {
    this.jar.set(name, { ...options, name, value: String(value) });
  }

  /** The cookie's value, or null. */
  cookie(name) {
    return this.jar.get(name)?.value ?? null;
  }

  /** The whole stored cookie, options included, or null. */
  cookieRecord(name) {
    const record = this.jar.get(name);
    return record ? { ...record } : null;
  }

  hasCookie(name) {
    return this.jar.has(name);
  }

  deleteCookie(name) {
    this.jar.delete(name);
  }

  clearCookies() {
    this.jar.clear();
  }
}

/**
 * One request. `mode` decides what cookies() allows, as Next does:
 *   "action"     a server action or route handler: cookies can be written.
 *   "component"  a server component: writing a cookie throws.
 */
export class TestRequest {
  constructor(browser, { headers = {}, mode = "action" } = {}) {
    this.browser = browser;
    this.mode = mode;
    this.headers = new Headers({ ...browser.headers, ...headers });
    /** Callbacks handed to after(), run once the "response" is done. */
    this.afterQueue = [];
  }
}

const requestScope = new AsyncLocalStorage();

/** The scope outsideRequest() enters: no request at all, like a cron job or a script. */
const NO_REQUEST = Symbol("no request");

let defaultBrowser = new TestBrowser();
let defaultRequest = new TestRequest(defaultBrowser);

/**
 * The request in scope: the one withRequest() entered, or the default.
 * Inside outsideRequest() there is none, and asking throws the way Next does.
 */
export function currentRequest(api = "cookies") {
  const request = requestScope.getStore() ?? defaultRequest;
  if (request === NO_REQUEST) throw new Error(`\`${api}\` was called outside a request scope.`);
  return request;
}

/**
 * Runs `fn` with no request in scope, as a scheduled job or a script runs:
 * cookies(), headers() and after() throw, with Next's own message. For code
 * that must work, or must refuse, when there is nobody on the other end.
 */
export function outsideRequest(fn) {
  return requestScope.run(NO_REQUEST, fn);
}

/** Runs `fn` as one request. Resolves to fn's value; after() callbacks are run before it settles. */
export async function withRequest(request, fn) {
  return requestScope.run(request, async () => {
    let failure = null;
    let value;
    try {
      value = await fn();
    } catch (error) {
      failure = { error };
    }
    // Next runs after() once the response is sent — a redirect included.
    const afterFailure = await drain(request);
    if (failure) throw failure.error;
    if (afterFailure) throw afterFailure;
    return value;
  });
}

/**
 * Forgets every cookie, header and queued after() of the default request and
 * the record of revalidations. Call it in beforeEach so one test's cookies
 * never leak into the next.
 */
export function resetRequestState({ cookies = {}, headers = {} } = {}) {
  defaultBrowser = new TestBrowser({ cookies, headers });
  defaultRequest = new TestRequest(defaultBrowser);
  revalidated.length = 0;
}

/** The browser behind the default request. */
export function defaultTestBrowser() {
  return defaultBrowser;
}

/**
 * Test-side access to the CURRENT request's cookies. Not part of any Next API.
 * Kept under the name the older checkout tests used.
 */
export const cookieJar = {
  set: (name, value, options) => currentRequest().browser.setCookie(name, value, options),
  get: (name) => currentRequest().browser.cookie(name),
  record: (name) => currentRequest().browser.cookieRecord(name),
  has: (name) => currentRequest().browser.hasCookie(name),
  delete: (name) => currentRequest().browser.deleteCookie(name),
  clear: () => currentRequest().browser.clearCookies(),
};

/* ────────────────────────────────────────────────────────────────────────────
   next/headers
   ──────────────────────────────────────────────────────────────────────────*/

class CookieWriteError extends Error {
  constructor() {
    // Next's own wording, so a test matching on it matches the real thing.
    super("Cookies can only be modified in a Server Action or Route Handler.");
    this.name = "CookieWriteError";
  }
}

/** Accepts `(name, value, options)` and `({ name, value, ...options })`, as Next does. */
function cookieArguments(args) {
  if (typeof args[0] === "object" && args[0] !== null) {
    const { name, value = "", ...options } = args[0];
    return { name, value, options };
  }
  return { name: args[0], value: args[1] ?? "", options: args[2] ?? {} };
}

function isExpired(options) {
  if (options.maxAge !== undefined && Number(options.maxAge) <= 0) return true;
  if (options.expires !== undefined) {
    const at = options.expires instanceof Date ? options.expires.getTime() : Number(options.expires);
    return Number.isFinite(at) && at <= Date.now();
  }
  return false;
}

function cookieStore(request) {
  const { browser } = request;
  const writable = () => {
    if (request.mode !== "action") throw new CookieWriteError();
  };
  const store = {
    get(nameOrCookie) {
      const name = typeof nameOrCookie === "object" ? nameOrCookie?.name : nameOrCookie;
      const record = browser.jar.get(name);
      return record ? { name: record.name, value: record.value } : undefined;
    },
    getAll(nameOrCookie) {
      const all = [...browser.jar.values()].map(({ name, value }) => ({ name, value }));
      if (nameOrCookie === undefined) return all;
      const name = typeof nameOrCookie === "object" ? nameOrCookie?.name : nameOrCookie;
      return all.filter((cookie) => cookie.name === name);
    },
    has(name) {
      return browser.jar.has(name);
    },
    set(...args) {
      writable();
      const { name, value, options } = cookieArguments(args);
      // A cookie set already expired is how a browser is told to drop it.
      if (isExpired(options)) browser.deleteCookie(name);
      else browser.setCookie(name, value, options);
      return store;
    },
    /** Accepts a name or `{ name, path, domain }`: session.ts uses the object form. */
    delete(nameOrOptions) {
      writable();
      const name = typeof nameOrOptions === "object" ? nameOrOptions?.name : nameOrOptions;
      if (typeof name !== "string") throw new TypeError("cookies().delete() needs a cookie name");
      browser.deleteCookie(name);
      return store;
    },
    clear() {
      writable();
      browser.clearCookies();
      return store;
    },
    get size() {
      return browser.jar.size;
    },
    toString() {
      return [...browser.jar.values()].map(({ name, value }) => `${name}=${encodeURIComponent(value)}`).join("; ");
    },
    [Symbol.iterator]() {
      return [...browser.jar.values()].map(({ name, value }) => [name, { name, value }])[Symbol.iterator]();
    },
  };
  return store;
}

/** Next 16: a Promise, never the store itself. The app always awaits it. */
export async function cookies() {
  return cookieStore(currentRequest("cookies"));
}

/** A copy, so app code cannot change what the next call sees. Next's is read-only. */
export async function headers() {
  return new Headers(currentRequest("headers").headers);
}

export async function draftMode() {
  return { isEnabled: false, enable() {}, disable() {} };
}

/* ────────────────────────────────────────────────────────────────────────────
   next/cache
   ──────────────────────────────────────────────────────────────────────────*/

/** Every revalidation the code under test asked for, in order. */
export const revalidated = [];

export function revalidatePath(path, type) {
  revalidated.push({ path, type: type ?? null });
}

export function revalidateTag(tag, profile) {
  revalidated.push({ tag, profile: profile ?? null });
}

export function updateTag(tag) {
  revalidated.push({ tag, update: true });
}

export function refresh() {
  revalidated.push({ refresh: true });
}

/** No cache outside Next: the function is called every time. */
export function unstable_cache(fn) {
  return typeof fn === "function" ? (...args) => fn(...args) : fn;
}

export function unstable_noStore() {}
export function cacheLife() {}
export function cacheTag() {}

/* ────────────────────────────────────────────────────────────────────────────
   next/navigation
   ──────────────────────────────────────────────────────────────────────────*/

export const RedirectType = { push: "push", replace: "replace" };

/** What Next throws out of `redirect()`: control flow, not a failure. */
export class RedirectError extends Error {
  constructor(url, type = RedirectType.push, status = 307) {
    super(`NEXT_REDIRECT ${url}`);
    this.name = "RedirectError";
    this.url = url;
    this.type = type;
    this.status = status;
    this.digest = `NEXT_REDIRECT;${type};${url};${status};`;
  }
}

/** What notFound(), forbidden() and unauthorized() throw. */
export class HttpFallbackError extends Error {
  constructor(status) {
    super(`NEXT_HTTP_ERROR_FALLBACK;${status}`);
    this.name = "HttpFallbackError";
    this.status = status;
    this.digest = `NEXT_HTTP_ERROR_FALLBACK;${status}`;
  }
}

export function redirect(url, type = RedirectType.push) {
  throw new RedirectError(url, type, 307);
}

export function permanentRedirect(url, type = RedirectType.push) {
  throw new RedirectError(url, type, 308);
}

export function notFound() {
  throw new HttpFallbackError(404);
}

export function forbidden() {
  throw new HttpFallbackError(403);
}

export function unauthorized() {
  throw new HttpFallbackError(401);
}

/** Next's rule: let its own control-flow errors through a catch-all. */
export function unstable_rethrow(error) {
  if (error instanceof RedirectError || error instanceof HttpFallbackError) throw error;
}

export function unstable_isUnrecognizedActionError() {
  return false;
}

/** The redirect a settled promise carries, or null if it is not one. */
export function redirectOf(result) {
  const error = result?.status === "rejected" ? result.reason : null;
  return error instanceof RedirectError ? error.url : null;
}

/**
 * Runs a server action (or awaits a promise) and turns Next's control flow
 * into data:
 *
 *   { value, redirect: "/account" | null, status: 404 | 403 | 401 | null }
 *
 * Any other error is rethrown, so a crash is never mistaken for a refusal.
 */
export async function outcome(work) {
  try {
    const value = await (typeof work === "function" ? work() : work);
    return { value, redirect: null, status: null };
  } catch (error) {
    if (error instanceof RedirectError) return { value: undefined, redirect: error.url, status: null };
    if (error instanceof HttpFallbackError) return { value: undefined, redirect: null, status: error.status };
    throw error;
  }
}

/* ────────────────────────────────────────────────────────────────────────────
   next/server
   ──────────────────────────────────────────────────────────────────────────*/

/*
 * NextRequest, NextResponse and friends are the real thing: they are plain
 * Request/Response subclasses and work outside Next. Only after() is replaced,
 * because the real one throws outside a request scope. The hook in setup.mjs
 * lets THIS module's require reach the real package instead of itself.
 */
const realServer = createRequire(import.meta.url)("next/server");

export const NextRequest = realServer.NextRequest;
export const NextResponse = realServer.NextResponse;
export const ImageResponse = realServer.ImageResponse;
export const userAgent = realServer.userAgent;
export const userAgentFromString = realServer.userAgentFromString;
export const URLPattern = realServer.URLPattern;

export async function connection() {}

/**
 * Queues work to run after the response, like Next's. Inside withRequest()
 * (and runAs()) it runs as that request finishes; outside one, call
 * flushAfter() to run it.
 */
export function after(task) {
  if (typeof task !== "function" && !(task && typeof task.then === "function")) {
    throw new TypeError("after() expects a function or a promise");
  }
  currentRequest("after").afterQueue.push(task);
}

async function drain(request) {
  const errors = [];
  // A task may queue another; keep going until the queue is empty.
  while (request.afterQueue.length > 0) {
    const task = request.afterQueue.shift();
    try {
      await (typeof task === "function" ? task() : task);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 0) return null;
  return errors.length === 1 ? errors[0] : new AggregateError(errors, "after() callbacks failed");
}

/** Runs every after() queued on the current (usually the default) request. */
export async function flushAfter() {
  const failure = await drain(currentRequest("flushAfter"));
  if (failure) throw failure;
}
