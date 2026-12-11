import "server-only";

import { randomBytes } from "node:crypto";

import { after } from "next/server";

import { safeError, setErrorReporter, type ErrorReporter, type LogFields, type SafeError } from "./log";
import { appEnvironment } from "./settings";

/**
 * Error reporting to Sentry, over its plain HTTP envelope API.
 *
 * ── WHY NO SDK ──────────────────────────────────────────────────────────────
 * The SDK instruments everything it can reach: request bodies, headers,
 * cookies, breadcrumbs of every console line and fetch. Each of those is a
 * route by which a customer's name, email or session token reaches a third
 * party, and each has to be found and switched off. This sends one thing:
 * what `log.error` already reduced to a SafeError (src/lib/platform/log.ts),
 * plus the event name and the id-only fields the caller logged. Nothing else
 * exists here to leak.
 * ────────────────────────────────────────────────────────────────────────────
 *
 * Belt and braces: the SafeError message and every field value are scrubbed
 * once more on the way out — email addresses, phone numbers and anything
 * token-shaped are replaced — and fields whose NAME suggests personal data are
 * dropped whole. Callers are told to log ids only; this is what happens when
 * one forgets.
 *
 * Switched on by SENTRY_DSN. Unset, errors go to the log only.
 */

export type SentryDsn = {
  /** The envelope endpoint: https://<host>/api/<project>/envelope/ */
  endpoint: string;
  publicKey: string;
  projectId: string;
  /** The DSN as given, for the envelope header. It holds only the public key. */
  dsn: string;
};

/** https://<publicKey>@<host>[/<path>]/<projectId>, or null when it is not one. */
export function parseDsn(raw: string | null | undefined): SentryDsn | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const publicKey = decodeURIComponent(url.username);
    const segments = url.pathname.split("/").filter(Boolean);
    const projectId = segments.pop() ?? "";
    if (!publicKey || !/^\d+$/.test(projectId)) return null;
    const prefix = segments.length > 0 ? `/${segments.join("/")}` : "";
    return {
      endpoint: `${url.protocol}//${url.host}${prefix}/api/${projectId}/envelope/`,
      publicKey,
      projectId,
      dsn: value,
    };
  } catch {
    return null;
  }
}

/**
 * The CSP report endpoint for the same project, used by src/proxy.ts while the
 * policy runs Report-Only. Null without a usable DSN.
 */
export function cspReportUri(raw: string | null | undefined): string | null {
  const dsn = parseDsn(raw);
  if (!dsn) return null;
  const base = dsn.endpoint.replace(/\/envelope\/$/, "/security/");
  return `${base}?sentry_key=${encodeURIComponent(dsn.publicKey)}`;
}

/* ──────────────────────────────────────────────────────────── scrubbing ── */

/** Field names whose values are personal data or secrets, whatever the caller meant by them. */
const PERSONAL_FIELD =
  /(e-?mail|phone|address|street|postal|password|passcode|secret|token|cookie|api_?key|plate)|^(name|full_?name|first_?name|last_?name|customer_?name|ip|ip_?address|city|note|notes|body|message|vin|query|search)$/i;

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
/* 10+ digits with optional separators: phone numbers, card-like numbers. Order
   ids and counts are shorter than this and survive. */
const LONG_NUMBER = /\+?\d[\d\s().-]{8,}\d/g;
/* 24+ characters of token alphabet: session and reset tokens, hashes, keys. */
const TOKEN_LIKE = /[A-Za-z0-9_-]{24,}/g;

/** Replace anything in free text that could identify a person or unlock something. */
export function scrubText(text: string, max = 300): string {
  return text
    .replace(EMAIL, "[email]")
    .replace(TOKEN_LIKE, "[token]")
    .replace(LONG_NUMBER, "[number]")
    .slice(0, max);
}

/** Drop personal-looking fields; scrub the rest. Numbers and booleans pass unchanged. */
export function scrubFields(fields: LogFields): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    if (PERSONAL_FIELD.test(key)) continue;
    out[key] = typeof value === "string" ? scrubText(value, 200) : value;
  }
  return out;
}

/* ───────────────────────────────────────────────────────────── delivery ── */

type Fetch = typeof fetch;

export type SentryReporterOptions = {
  fetch?: Fetch;
  environment?: string;
  release?: string | null;
  /** Events per minute this instance will send; the rest are dropped. A crash loop must not become a bill. */
  perMinute?: number;
  timeoutMs?: number;
  now?: () => number;
};

/* ─────────────────────────────────────────────── one copy per process ── */

/*
 * ── WHY GLOBALTHIS, AND WHY THE CONSOLE ─────────────────────────────────────
 * Next bundles src/instrumentation.ts as its own entry, apart from the route
 * bundles, so this file and log.ts exist more than once in a running server:
 * once in the instrumentation bundle (where installErrorReporter runs) and
 * again in the app bundles (where route handlers, server actions and cron
 * jobs call log.error). log.ts keeps its reporter in a module-level variable,
 * so setErrorReporter() here reaches only the instrumentation copy: a
 * reporter installed at startup saw the uncaught errors onRequestError hands
 * it and none of the handled failures the app logs itself — a failed Kaissa
 * capture, a dead email, a failing cron job, an unreachable database.
 *
 * Two things fix that without touching every caller:
 *
 * 1. The installed reporter, and the sends in flight, live on globalThis
 *    under registry symbols (Symbol.for returns the same symbol in every
 *    copy), in ERROR_REPORTER_SLOT. A log.ts that reads that slot in
 *    log.error reports directly from any bundle.
 * 2. Until every copy of log.ts does, the console carries the rest. console
 *    is ONE object for the whole process, and every log.error writes exactly
 *    one line to console.error — a JSON object in production, "[error] event
 *    key=value ..." in development — carrying the already-sanitised error.
 *    installLogBridge() wraps console.error, recognises those lines, and hands
 *    them to the shared reporter. A copy of log.ts that DID report directly
 *    marks the event in the same synchronous step (log.error prints, then
 *    calls its reporter), and the bridge checks for that mark a microtask
 *    later, so an error is never sent twice whichever way it arrived.
 * ────────────────────────────────────────────────────────────────────────────
 */

/**
 * Where the active ErrorReporter lives for every copy of log.ts. A log.ts that
 * reads `globalThis[Symbol.for("tireshop.errorReporter")]` in log.error
 * reports directly; one that does not is covered by the console bridge. The
 * key is spelled out rather than imported, because log.ts must not import this
 * server-only module.
 */
export const ERROR_REPORTER_SLOT: unique symbol = Symbol.for("tireshop.errorReporter");
const PENDING_SLOT: unique symbol = Symbol.for("tireshop.errorReports.pending");
/** The unwrapped reporter the console bridge delivers to. */
const BRIDGE_TARGET_SLOT: unique symbol = Symbol.for("tireshop.errorReports.bridgeTarget");
/** Events reported directly in the current synchronous step, by name, with a count. */
const DIRECT_SLOT: unique symbol = Symbol.for("tireshop.errorReports.direct");

type SharedSlots = {
  [ERROR_REPORTER_SLOT]?: ErrorReporter | null;
  [PENDING_SLOT]?: Set<Promise<void>>;
  [BRIDGE_TARGET_SLOT]?: ErrorReporter | null;
  [DIRECT_SLOT]?: Map<string, number>;
};
const shared = globalThis as typeof globalThis & SharedSlots;
const directReports: Map<string, number> = (shared[DIRECT_SLOT] ??= new Map<string, number>());

/** The reporter every copy of log.ts should use, or null. */
export function sharedErrorReporter(): ErrorReporter | null {
  return shared[ERROR_REPORTER_SLOT] ?? null;
}

/**
 * Note that `event` was reported directly, for the bridge. The bridge takes
 * the mark in a microtask queued BEFORE it was set (log.error prints first),
 * so every mark is either taken or stale once the microtask queue has drained;
 * setImmediate runs after that drain and clears what is left. (A microtask
 * would be too early: it could run between two lines printed in one step and
 * wipe the second line's mark before its bridge looked.)
 */
function markDirect(event: string): void {
  if (directReports.size === 0) setImmediate(() => directReports.clear());
  directReports.set(event, (directReports.get(event) ?? 0) + 1);
}

/** Was `event` reported directly in this step? Consumes one mark. */
function takeDirect(event: string): boolean {
  const count = directReports.get(event) ?? 0;
  if (count === 0) return false;
  if (count === 1) directReports.delete(event);
  else directReports.set(event, count - 1);
  return true;
}

/**
 * Install (or remove) the reporter for this process: the shared slot, this
 * copy of log.ts, and the console bridge that reaches every other copy.
 */
function publishReporter(next: ErrorReporter | null): void {
  const direct: ErrorReporter | null = next
    ? (event, error, fields) => {
        markDirect(event);
        next(event, error, fields);
      }
    : null;
  shared[BRIDGE_TARGET_SLOT] = next;
  shared[ERROR_REPORTER_SLOT] = direct;
  setErrorReporter(direct);
  if (next) installLogBridge();
}

/** In flight right now, across every copy of this module. flushReports() waits for these. */
const pending: Set<Promise<void>> = (shared[PENDING_SLOT] ??= new Set<Promise<void>>());

/**
 * Let a send finish after the response. Inside a request Next's after() keeps
 * the function alive until it settles; outside one (a script, a cron worker
 * that awaits flushReports) there is no request to extend and it simply runs.
 */
function keepAlive(work: Promise<void>): void {
  pending.add(work);
  void work.finally(() => pending.delete(work));
  try {
    after(() => work);
  } catch {
    /* Not inside a request: nothing to extend. */
  }
}

/** Wait (bounded) for every report in flight. onRequestError calls this before returning. */
export async function flushReports(timeoutMs = 2_000): Promise<void> {
  if (pending.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled([...pending]),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
}

/** The Sentry event for one log.error call. Exported for the tests. */
export function sentryEvent(
  event: string,
  error: SafeError,
  fields: LogFields,
  options: { environment: string; release: string | null; at: number; eventId: string },
): Record<string, unknown> {
  const tags: Record<string, string> = { event: scrubText(event, 200) };
  if (error.code) tags.code = error.code;
  if (error.constraint) tags.constraint = error.constraint;
  if (error.table) tags.table = error.table;
  const extra = scrubFields(fields);
  for (const [key, value] of Object.entries(extra)) {
    // The route and kind of failure make good tags; the rest stays as context.
    if (key === "routeType" || key === "routePath" || key === "method") tags[key] = String(value);
  }
  return {
    event_id: options.eventId,
    timestamp: options.at / 1000,
    platform: "node",
    level: "error",
    logger: "tireshop",
    environment: options.environment,
    ...(options.release ? { release: options.release } : {}),
    // The event name groups like failures together; the message varies too much to.
    fingerprint: [event, error.name, error.code ?? ""],
    message: { formatted: scrubText(`${event}: ${error.message}`, 400) },
    exception: {
      values: [{ type: error.name || "Error", value: scrubText(error.message) }],
    },
    tags,
    extra,
  };
}

/**
 * A reporter that posts each error to Sentry. Never throws and never waits:
 * log.error returns at once, and the send finishes after the response.
 */
export function sentryReporter(dsn: SentryDsn, options: SentryReporterOptions = {}): ErrorReporter {
  const send = options.fetch ?? fetch;
  const perMinute = options.perMinute ?? 30;
  const timeoutMs = options.timeoutMs ?? 3_000;
  const now = options.now ?? Date.now;
  let windowStart = 0;
  let sentInWindow = 0;

  return (event, error, fields) => {
    const at = now();
    if (at - windowStart >= 60_000) {
      windowStart = at;
      sentInWindow = 0;
    }
    if (sentInWindow >= perMinute) return;
    sentInWindow += 1;

    const eventId = randomBytes(16).toString("hex");
    const payload = sentryEvent(event, error, fields, {
      environment: options.environment ?? appEnvironment(),
      release: options.release ?? null,
      at,
      eventId,
    });
    const body = [
      JSON.stringify({ event_id: eventId, sent_at: new Date(at).toISOString(), dsn: dsn.dsn }),
      JSON.stringify({ type: "event" }),
      JSON.stringify(payload),
    ].join("\n");

    const work = (async () => {
      try {
        await send(dsn.endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/x-sentry-envelope",
            "x-sentry-auth": `Sentry sentry_version=7, sentry_key=${dsn.publicKey}, sentry_client=tireshop/1`,
          },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        /* The tracker being down must never become an error of our own. The
           line is already in the log. */
      }
    })();
    keepAlive(work);
  };
}

/**
 * Called once at startup (src/instrumentation.ts). Installs the Sentry
 * reporter when SENTRY_DSN is usable; says why not otherwise. Returns whether
 * errors are now being reported.
 */
export function installErrorReporter(): { reporting: boolean; problem: string | null } {
  const raw = (process.env.SENTRY_DSN ?? "").trim();
  if (!raw) {
    publishReporter(null);
    return { reporting: false, problem: null };
  }
  const dsn = parseDsn(raw);
  if (!dsn) {
    publishReporter(null);
    return { reporting: false, problem: "SENTRY_DSN is set but is not a Sentry DSN (https://<key>@<host>/<project>)." };
  }
  publishReporter(
    sentryReporter(dsn, {
      // The deployed commit, when Vercel says which; groups errors by release.
      release: (process.env.VERCEL_GIT_COMMIT_SHA ?? "").trim().slice(0, 40) || null,
    }),
  );
  return { reporting: true, problem: null };
}

/* ──────────────────────────────────────────────────── console scrubbing ── */

/*
 * ── WHY THE CONSOLE TOO ─────────────────────────────────────────────────────
 * log.error sanitises what WE log. But for an uncaught error Next prints the
 * raw error itself (next/dist/build/output/log.js: console.error("⨯", error))
 * alongside onRequestError, and a failed query's raw error carries the SQL,
 * its bound parameters (`params:` in the message AND as an own property) and,
 * from Postgres, a `detail` that quotes row values. On Vercel that line goes
 * to the log drain like any other, so whatever the failing query was keyed on
 * (an email, a name, a password hash) would be in it.
 *
 * So console.error and console.warn are wrapped once at startup: an Error that
 * carries query data is replaced by one holding only safeError()'s fields and
 * the original stack FRAMES (code locations, no values). Everything else
 * passes through untouched, so Next's own messages and our log lines read as
 * before. console is one object shared by every bundle, so one wrap covers the
 * whole server.
 * ────────────────────────────────────────────────────────────────────────────
 */

/** Own properties of drizzle and Postgres errors that hold query text or row values. */
const DATA_PROPERTIES = ["params", "query", "detail", "where", "parameters"] as const;

function carriesQueryData(value: unknown, depth = 0): boolean {
  if (!(value instanceof Error) || depth > 4) return false;
  const message = typeof value.message === "string" ? value.message : "";
  if (message.startsWith("Failed query:") || /(^|\n)params:/.test(message)) return true;
  const record = value as unknown as Record<string, unknown>;
  if (DATA_PROPERTIES.some((key) => Object.prototype.hasOwnProperty.call(record, key) && record[key] != null)) return true;
  return carriesQueryData(record.cause, depth + 1);
}

/** The stack's "    at ..." lines only: where the fault was, never what it was about. */
function stackFrames(stack: unknown): string {
  if (typeof stack !== "string") return "";
  return stack
    .split("\n")
    .filter((line) => /^\s+at\s/.test(line))
    .join("\n");
}

const RAW_QUERY_TEXT = /Failed query:[\s\S]*/;

/**
 * What console.error should print in place of `value`. An Error carrying query
 * data becomes a sanitised copy; a string quoting a failed query is cut at the
 * query; anything else is returned as is. Exported for the tests.
 */
export function scrubConsoleArgument(value: unknown): unknown {
  if (typeof value === "string") {
    return RAW_QUERY_TEXT.test(value) ? value.replace(RAW_QUERY_TEXT, "query failed [query and values removed]") : value;
  }
  if (!carriesQueryData(value)) return value;

  const original = value as Error & { digest?: unknown };
  const safe = safeError(original);
  const copy = new Error(safe.message);
  copy.name = safe.name;
  const frames = stackFrames(original.stack);
  copy.stack = `${safe.name}: ${safe.message}${frames ? `\n${frames}` : ""}`;
  const extra: Record<string, string> = {};
  if (safe.code) extra.code = safe.code;
  if (safe.constraint) extra.constraint = safe.constraint;
  if (safe.table) extra.table = safe.table;
  // Next's digest is how the reference a customer quotes is matched to this line.
  if (typeof original.digest === "string") extra.digest = original.digest;
  return Object.assign(copy, extra);
}

const CONSOLE_SCRUBBED: unique symbol = Symbol.for("tireshop.consoleScrubbed");

/**
 * Wrap console.error and console.warn so query data cannot be printed through
 * them. Idempotent: a method that is already our wrapper is left alone, so a
 * second call (from this or another copy of this module) adds nothing.
 * Next's own console patches wrap whatever is there when they run, so ours
 * stays in the chain whichever order they are applied in. Returns how many
 * methods this call wrapped.
 */
export function installConsoleScrubber(target: Console = console): number {
  let installed = 0;
  for (const method of ["error", "warn"] as const) {
    const original = target[method] as Console[typeof method] & { [CONSOLE_SCRUBBED]?: true };
    if (original[CONSOLE_SCRUBBED]) continue;
    const wrapped = function (this: unknown, ...args: unknown[]): void {
      let scrubbed = args;
      try {
        scrubbed = args.map(scrubConsoleArgument);
      } catch {
        /* Never let the scrubber swallow a line; print what we have. */
      }
      original.apply(this === undefined ? target : this, scrubbed);
    };
    Object.defineProperty(wrapped, "name", { value: original.name || method });
    Object.defineProperty(wrapped, CONSOLE_SCRUBBED, { value: true });
    target[method] = wrapped;
    installed += 1;
  }
  return installed;
}

/* ───────────────────────────────────────────── reaching every log.ts ── */

/** What log.ts adds to a log.error line besides the caller's fields. */
const ERROR_KEYS = ["errorName", "errorMessage", "errorCode", "constraint", "table"] as const;
const LINE_KEYS = new Set<string>(["level", "event", "at", ...ERROR_KEYS]);

type LoggedError = { event: string; error: SafeError; fields: LogFields };

function fieldValue(raw: string): string | number | boolean {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?\d{1,15}$/.test(raw)) return Number(raw);
  return raw;
}

function toLoggedError(event: string, record: Record<string, unknown>): LoggedError | null {
  // log.error without an error prints a line too; log.ts does not report those, and neither does this.
  if (typeof record.errorName !== "string") return null;
  const error: SafeError = {
    name: record.errorName,
    message: typeof record.errorMessage === "string" ? record.errorMessage : "",
  };
  if (typeof record.errorCode === "string") error.code = record.errorCode;
  if (typeof record.constraint === "string") error.constraint = record.constraint;
  if (typeof record.table === "string") error.table = record.table;
  const fields: LogFields = {};
  for (const [key, value] of Object.entries(record)) {
    if (LINE_KEYS.has(key)) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null) fields[key] = value;
  }
  return { event, error, fields };
}

/**
 * Read a log.error line back into what log.error had in hand, or null for any
 * other console output. Production lines are JSON; development lines are
 * "[error] <event> key=value key=value", where a value may contain spaces, so
 * a key is recognised as " name=" (the fields log.ts writes are identifiers).
 * Every value in the line has already been through safeError, and is scrubbed
 * again on the way to Sentry. Exported for the tests.
 */
export function parseLogErrorLine(line: string): LoggedError | null {
  if (line.startsWith("{")) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      return null;
    }
    if (!record || typeof record !== "object") return null;
    const { level, event } = record as Record<string, unknown>;
    if (level !== "error" || typeof event !== "string" || !event) return null;
    return toLoggedError(event, record as Record<string, unknown>);
  }

  const head = /^\[error\] (\S+)(?: ([\s\S]*))?$/.exec(line);
  if (!head) return null;
  const [, event, rest = ""] = head;
  const record: Record<string, unknown> = {};
  const keys = [...rest.matchAll(/(?:^| )([A-Za-z_][A-Za-z0-9_]*)=/g)];
  keys.forEach((match, index) => {
    const valueStart = (match.index ?? 0) + match[0].length;
    const valueEnd = index + 1 < keys.length ? (keys[index + 1].index ?? rest.length) : rest.length;
    const raw = rest.slice(valueStart, valueEnd);
    record[match[1]] = (ERROR_KEYS as readonly string[]).includes(match[1]) ? raw : fieldValue(raw);
  });
  return toLoggedError(event, record);
}

/*
 * One bridge per console per process, however many copies of this module ask
 * and whatever Next has wrapped round console.error since: two bridges would
 * send every error twice. (A mark on the wrapper function, as the scrubber
 * uses, is lost as soon as anything else wraps console.error over it.)
 */
const BRIDGED_SLOT: unique symbol = Symbol.for("tireshop.logBridged");
const bridged: WeakSet<Console> = ((globalThis as typeof globalThis & { [BRIDGED_SLOT]?: WeakSet<Console> })[BRIDGED_SLOT] ??=
  new WeakSet<Console>());

/**
 * Wrap console.error so every log.error line, from whichever copy of log.ts
 * printed it, reaches the shared reporter exactly once. Idempotent across
 * copies of this module (see BRIDGED_SLOT). Called by publishReporter
 * when a reporter is installed; each line is checked against the shared slot
 * at delivery time, so with no reporter it only prints. Returns whether this
 * call wrapped.
 */
export function installLogBridge(target: Console = console): boolean {
  if (bridged.has(target)) return false;
  bridged.add(target);
  const original = target.error as Console["error"] & { [CONSOLE_SCRUBBED]?: true };
  const wrapped = function (this: unknown, ...args: unknown[]): void {
    original.apply(this === undefined ? target : this, args);
    try {
      if (args.length !== 1 || typeof args[0] !== "string") return;
      const logged = parseLogErrorLine(args[0]);
      if (!logged) return;
      // log.error calls its own reporter straight after printing; decide once that step is over.
      queueMicrotask(() => {
        if (takeDirect(logged.event)) return;
        const reporter = shared[BRIDGE_TARGET_SLOT];
        if (!reporter) return;
        try {
          reporter(logged.event, logged.error, logged.fields);
        } catch {
          /* A broken reporter must never take the request down with it. */
        }
      });
    } catch {
      /* Reporting is best effort; the line is already printed. */
    }
  };
  Object.defineProperty(wrapped, "name", { value: original.name || "error" });
  // Carry the scrubber's mark, so a later installConsoleScrubber() does not wrap a second time.
  if (original[CONSOLE_SCRUBBED]) Object.defineProperty(wrapped, CONSOLE_SCRUBBED, { value: true });
  target.error = wrapped;
  return true;
}
