/**
 * Which databases the destructive scripts may touch, and whether this process
 * is a hosted build.
 *
 * ── WHY THIS IS A HARD WALL AND NOT A FLAG ──────────────────────────────────
 * `db:reset` drops every table and `db:seed` writes demo accounts. Pointed at
 * Supabase, the first deletes every order, customer and storage contract the
 * shop has; the second creates an owner login whose password is printed in the
 * README. The old scripts had no guard at all, and the natural next step after
 * porting them to DATABASE_URL was to leave `db:reset` in the Vercel build
 * command, where it would have run on every deploy.
 *
 * So both refuse anything that is not a database on this machine (or the
 * docker-compose service called `db`), and there is deliberately no override.
 * An override is a line somebody pastes into a build command to make a red
 * build go green. Production is migrated by `db:migrate` and gets its first
 * account from `db:create-owner`; nothing else writes to it from a script.
 * ────────────────────────────────────────────────────────────────────────────
 *
 * ── HOW THE HOST IS CHECKED ─────────────────────────────────────────────────
 * Two independent checks, and a URL must pass both:
 *
 * 1. A strict reading of the string. Anything a parser could read two ways is
 *    refused outright rather than interpreted: a `#`, whitespace, a backslash,
 *    more than one raw `@`, an `@` outside the authority (a password with an
 *    unencoded `/`, `?` or `@` in it). What is left has one unambiguous host
 *    list, and every entry must be local.
 *
 * 2. The host postgres-js will ACTUALLY dial. The driver is built from the URL
 *    (building it opens no connection) and every entry of its resolved
 *    `options.host` must be local. This is the check that cannot drift from
 *    the driver, because it is the driver: it sees its own quirks, the WHATWG
 *    parse it relies on, and its PGHOST fallback.
 *
 * Refusal messages never echo the URL, the credentials, or anything the driver
 * produced; they name a host only when it is a plain hostname taken from the
 * part of the URL after the single `@`.
 * ────────────────────────────────────────────────────────────────────────────
 */

import postgres from "postgres";

/**
 * Hostnames that mean "this machine" (plus `db`, the docker-compose service).
 *
 * No `::1`: postgres-js 3.4 cannot dial a bracketed IPv6 literal from a URL
 * (`postgres://u@[::1]/app` resolves to the host "["), so it could never pass
 * check 2. Use 127.0.0.1.
 */
export const LOCAL_DATABASE_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "db"];

const HOSTNAME_SAFE_TO_PRINT = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i;

function isLocalHost(host: string): boolean {
  return LOCAL_DATABASE_HOSTS.includes(host.toLowerCase());
}

/** A host for a message: itself if it is a plain hostname, else nothing that came from the URL. */
function printable(host: string): string {
  return HOSTNAME_SAFE_TO_PRINT.test(host) ? host : "(a host that is not a plain hostname)";
}

type Parsed = { ok: true; hosts: string[] } | { ok: false; reason: string };

/**
 * Check 1: the host list, read strictly from the raw string. Refuses (rather
 * than guesses) anything two parsers could disagree about.
 */
function parseStrictly(url: string): Parsed {
  const schemeEnd = url.indexOf("://");
  const protocol = schemeEnd === -1 ? "" : url.slice(0, schemeEnd).toLowerCase();
  if (protocol !== "postgres" && protocol !== "postgresql") {
    return { ok: false, reason: "DATABASE_URL is not a postgres:// connection string" };
  }
  /* "#" starts a fragment for the URL parser (and so for postgres-js, which
     dials `new URL(url).hostname`) but not for a naive split on "/" and "?".
     `postgres://remote#@localhost` is the classic confusion. No real
     connection string needs one; a password containing it must encode it. */
  if (url.includes("#")) {
    return { ok: false, reason: "DATABASE_URL contains '#'. Percent-encode it in the password as %23" };
  }
  if (/[\s\\]/.test(url) || /[\u0000-\u001f\u007f]/.test(url)) {
    return { ok: false, reason: "DATABASE_URL contains whitespace, a backslash or a control character" };
  }

  const rest = url.slice(schemeEnd + 3);
  const authorityEnd = rest.search(/[/?]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  const afterAuthority = authorityEnd === -1 ? "" : rest.slice(authorityEnd);

  /* postgres-js splits the credentials at the FIRST "@", the URL parser at the
     LAST; a raw "@" in the password makes them disagree. An "@" after the
     authority means the password held a raw "/" or "?" and the real host is
     somewhere the naive reading never looked. Both are refused. */
  const ats = authority.split("@").length - 1;
  if (ats > 1 || afterAuthority.includes("@")) {
    return {
      ok: false,
      reason: "DATABASE_URL is ambiguous (an unencoded '@', '/' or '?' in the credentials). Percent-encode the password",
    };
  }

  // Credentials are split off the RAW string before anything is decoded, so a
  // %40 in the password can never end up on the host side.
  const rawHosts = ats === 1 ? authority.slice(authority.indexOf("@") + 1) : authority;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawHosts);
  } catch {
    return { ok: false, reason: "DATABASE_URL has a malformed percent-encoding in its host" };
  }
  if (decoded.includes("@") || decoded.includes("/")) {
    return { ok: false, reason: "DATABASE_URL has an encoded '@' or '/' in its host" };
  }

  const hosts = decoded.split(",").map((entry) => {
    const trimmed = entry.trim();
    // [::1]:5432 -> ::1. An IPv6 literal is bracketed; a port follows the bracket.
    return trimmed.startsWith("[") ? trimmed.slice(1, Math.max(trimmed.indexOf("]"), 1)) : (trimmed.split(":")[0] ?? "");
  });
  if (hosts.some((host) => host === "")) {
    return { ok: false, reason: "DATABASE_URL has no host (postgres-js would fall back to PGHOST)" };
  }
  return { ok: true, hosts };
}

/**
 * Check 2: the hosts postgres-js resolves for this URL, from the driver
 * itself. `postgres()` is lazy: this opens no socket.
 */
export function driverHosts(url: string): { hosts: string[]; socketPath: boolean } | null {
  try {
    const client = postgres(url, { max: 1, onnotice: () => {} });
    const options = client.options as unknown as { host?: unknown; path?: unknown };
    const hosts = Array.isArray(options.host) ? options.host.map(String) : [String(options.host ?? "")];
    return { hosts, socketPath: Boolean(options.path) };
  } catch {
    return null;
  }
}

/**
 * Every host a connection string names, read strictly (check 1). Empty when
 * the string is refused before a host list can be read.
 */
export function databaseHosts(url: string): string[] {
  const parsed = parseStrictly(url);
  return parsed.ok ? parsed.hosts : [];
}

/**
 * Null when `url` is a local database, else a sentence saying why not. The
 * sentence names a host only when it is a plain hostname from after the `@`:
 * never the password, never the whole URL, never driver output.
 */
export function nonLocalDatabaseReason(url: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const parsed = parseStrictly(url);
  if (!parsed.ok) return parsed.reason;

  const remote = parsed.hosts.filter((host) => !isLocalHost(host));
  if (remote.includes("::1")) {
    return "DATABASE_URL uses [::1], which postgres-js cannot dial from a URL. Use 127.0.0.1";
  }
  if (remote.length > 0) {
    return `DATABASE_URL points at ${[...new Set(remote.map(printable))].join(", ")}, which is not this machine`;
  }

  /* Not reachable with a host present (postgres-js uses PGHOST only when the
     URL has none), but a non-local PGHOST in the shell is exactly the kind of
     thing that turns a later edit into a remote reset. */
  const pgHost = (env.PGHOST ?? "").trim();
  if (pgHost && pgHost.split(",").some((host) => !isLocalHost(host.trim().split(":")[0] ?? ""))) {
    return "PGHOST is set to a host that is not this machine. Unset it";
  }

  const driver = driverHosts(url);
  if (!driver) return "postgres-js cannot parse DATABASE_URL";
  if (driver.socketPath) return "DATABASE_URL names a Unix socket, which this check does not vouch for";
  if (driver.hosts.length === 0 || driver.hosts.some((host) => !isLocalHost(host))) {
    // Deliberately not echoed: the driver's view is what disagreed with ours.
    return "postgres-js would connect somewhere other than this machine";
  }
  return null;
}

/**
 * True in a build or runtime on hosted infrastructure. Vercel sets VERCEL=1 in
 * both; APP_ENV is the self-hosting equivalent (see src/lib/platform/settings.ts).
 */
export function isHostedEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  const appEnv = (env.APP_ENV ?? "").trim();
  return Boolean(env.VERCEL) || Boolean(env.VERCEL_ENV) || appEnv === "production" || appEnv === "preview";
}

/**
 * Throws on hosted infrastructure, whatever the database. Called first, before
 * a script decides anything else, so no branch (a dry run included) can make a
 * leftover build-command entry go green.
 */
export function assertNotHosted(command: string): void {
  if (isHostedEnvironment()) {
    throw new LocalOnlyError(
      `${command} refuses to run on hosted infrastructure (VERCEL / APP_ENV is set). ` +
        "Remove it from the build command. Production is migrated by `npm run db:migrate` " +
        "and gets its owner account from `npm run db:create-owner`; the demo database is built by " +
        "`npm run db:snapshot`.",
    );
  }
}

/**
 * Throws unless `url` is a local database and this is not a hosted process.
 * `command` is only used to word the message.
 */
export function assertLocalDatabase(url: string, command: string): void {
  assertNotHosted(command);
  const reason = nonLocalDatabaseReason(url);
  if (reason) {
    throw new LocalOnlyError(
      `${command} only runs against a local database, and ${reason}. ` +
        `Allowed hosts: ${LOCAL_DATABASE_HOSTS.join(", ")}. There is no override.`,
    );
  }
}

/** Marks a refusal, so the scripts print it as a sentence rather than a stack. */
export class LocalOnlyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalOnlyError";
  }
}
