/**
 * Structured logging that cannot leak a customer.
 *
 * ── WHY NOT console.error(error) ────────────────────────────────────────────
 * A failed database query's message contains the query AND its bound
 * parameters: "Failed query: insert into users ... params: amara@example.ca,
 * Amara Osei, 5f3a...". Postgres adds a `detail` of its own — "Key (email)=
 * (amara@example.ca) already exists". Log the error object whole and every
 * name, email, address and password hash that passes through a failing query
 * lands in the hosting provider's log store, gets shipped to whatever reads
 * it, and is pasted into the next support ticket.
 *
 * So errors go through `safeError`, which keeps what helps diagnose a fault —
 * the kind of error, the Postgres code, the constraint and table — and throws
 * away every value.
 * ────────────────────────────────────────────────────────────────────────────
 *
 * In production each line is one JSON object, which Vercel's log search can
 * filter by field. In development it is a readable line.
 */

type FieldValue = string | number | boolean | null | undefined;
export type LogFields = Record<string, FieldValue>;

export type SafeError = {
  name: string;
  message: string;
  /** Postgres SQLSTATE, e.g. 23505 unique violation. */
  code?: string;
  constraint?: string;
  table?: string;
};

const MAX_MESSAGE = 300;

/**
 * Reduce any thrown value to fields that are safe to keep.
 *
 * Drops: drizzle's "params:" tail, the SQL text of a failed query, Postgres'
 * `detail` and `where` (which quote row values), and stack traces from
 * production logs.
 */
export function safeError(error: unknown): SafeError {
  if (!(error instanceof Error)) {
    return { name: "NonError", message: typeof error === "string" ? error.slice(0, MAX_MESSAGE) : "unknown" };
  }

  let message = error.message ?? "";
  /* drizzle: "Failed query: <sql>\nparams: <values>". Neither half is safe:
     the SQL can contain inlined literals, the params are the data itself. */
  if (message.startsWith("Failed query:")) {
    message = "query failed";
  }
  const paramsAt = message.indexOf("params:");
  if (paramsAt !== -1) message = message.slice(0, paramsAt).trim();

  const cause = (error as { cause?: unknown }).cause;
  const source = (cause && typeof cause === "object" ? cause : error) as Record<string, unknown>;

  const out: SafeError = {
    name: error.name || "Error",
    message: message.slice(0, MAX_MESSAGE),
  };
  if (typeof source.code === "string") out.code = source.code;
  if (typeof source.constraint_name === "string") out.constraint = source.constraint_name;
  else if (typeof source.constraint === "string") out.constraint = source.constraint;
  if (typeof source.table_name === "string") out.table = source.table_name;
  else if (typeof source.table === "string") out.table = source.table;

  // A Postgres error behind a drizzle wrapper: its own message names the fault.
  if (out.message === "query failed" && cause instanceof Error && typeof cause.message === "string") {
    const inner = cause.message;
    const innerParams = inner.indexOf("params:");
    out.message = `query failed: ${(innerParams === -1 ? inner : inner.slice(0, innerParams)).slice(0, MAX_MESSAGE)}`;
  }
  return out;
}

/* ─────────────────────────────────────────────────────── error reporting ── */

export type ErrorReporter = (event: string, error: SafeError, fields: LogFields) => void;

let reporter: ErrorReporter | null = null;

/**
 * Where report.ts publishes the process-wide reporter. Next compiles
 * instrumentation.ts as its own bundle, so setErrorReporter() there reaches
 * only that bundle's copy of this module; route handlers, server actions and
 * jobs each load another copy. globalThis is shared by all of them, so every
 * copy reads the reporter from this slot. Symbol.for, so the key is the same
 * in every bundle without importing report.ts (which would pull the Sentry
 * transport into every caller of log).
 */
const SHARED_REPORTER = Symbol.for("tireshop.errorReporter");

function activeReporter(): ErrorReporter | null {
  const shared = (globalThis as Record<symbol, unknown>)[SHARED_REPORTER] as ErrorReporter | null | undefined;
  /* One or the other, never both: in instrumentation's own copy they are the
     same function, and calling both would send every error twice. */
  return shared ?? reporter;
}

/**
 * Plug in an error-tracking service (see src/lib/platform/report.ts). It is
 * handed the already-sanitised error, never the original object, so a
 * reporter cannot become a way round `safeError`.
 */
export function setErrorReporter(next: ErrorReporter | null): void {
  reporter = next;
}

/* ──────────────────────────────────────────────────────────────── output ── */

const production = process.env.NODE_ENV === "production";

function emit(level: "info" | "warn" | "error", event: string, fields: LogFields): void {
  const clean: LogFields = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) clean[key] = typeof value === "string" ? value.slice(0, 500) : value;
  }

  if (production) {
    const line = JSON.stringify({ level, event, at: new Date().toISOString(), ...clean });
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
    return;
  }

  const detail = Object.entries(clean)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(" ");
  const line = `[${level}] ${event}${detail ? ` ${detail}` : ""}`;
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

export const log = {
  info(event: string, fields: LogFields = {}): void {
    emit("info", event, fields);
  },
  warn(event: string, fields: LogFields = {}): void {
    emit("warn", event, fields);
  },
  /**
   * Log a failure. Pass the thrown value as `error`; it is sanitised here.
   * Never interpolate personal data into `event` or `fields` — ids and
   * references only.
   */
  error(event: string, error?: unknown, fields: LogFields = {}): void {
    const safe = error === undefined ? undefined : safeError(error);
    emit("error", event, {
      ...fields,
      ...(safe
        ? {
            errorName: safe.name,
            errorMessage: safe.message,
            errorCode: safe.code,
            constraint: safe.constraint,
            table: safe.table,
          }
        : {}),
    });
    const active = safe ? activeReporter() : null;
    if (safe && active) {
      try {
        active(event, safe, fields);
      } catch {
        /* A broken reporter must never take the request down with it. */
      }
    }
  },
};
