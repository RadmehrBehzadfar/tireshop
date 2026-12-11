/**
 * Sessions and authorisation for BandB.
 *
 * The security boundary of the whole app. Other units import `getSession`,
 * `requireUser` and `requireRole` from here; their signatures are a fixed
 * contract.
 *
 * How it works
 * ------------
 * A session is an opaque random token (`randomToken()`, base64url) handed to
 * the browser as an httpOnly, sameSite=lax, path=/ cookie (secure in
 * production). The DATABASE HOLDS ONLY ITS SHA-256 (`sessions.token_hash`):
 * read access to the table, a backup or the Supabase dashboard is not a pile
 * of live logins, the owner's included (P-048). Existing plaintext sessions
 * died with the SQLite database; everyone signs in once after the move.
 *
 * The ROLE IS NEVER IN THE COOKIE. Every authorisation decision re-reads the
 * user row, so revoking, demoting or closing an account takes effect on that
 * account's very next request. A closed account (`users.deleted_at`) never
 * resolves, whatever its sessions table says (P-011).
 *
 * Two-step sign-in (owner and staff)
 * ----------------------------------
 * A correct password for an owner or staff account yields a session with
 * `mfa_pending = true`. That session is NOT a signed-in user: getSession()
 * returns null for it and requireUser() sends it to the second step. Only
 * getPendingSession() — used by the /login/verify and /login/two-factor pages
 * and their actions — can see it. A correct code replaces it with a fresh,
 * full session (a new token, so a cookie captured before the second factor is
 * worth nothing after it).
 *
 * The enrolment gate lives in requireRole(), which every /admin page and every
 * admin action reaches: an owner or staff account with `users.totp_enabled_at`
 * NULL is sent to enrol before anything else. THAT COLUMN IS THE WHOLE GATE —
 * a fixture that wants an enrolled admin sets totpEnabledAt (or calls
 * markTotpEnrolled in ./totp.ts, which also stores a usable secret).
 * DEMO_MODE (isDemo()) is the one exception: the hosted demo's seeded staff
 * may skip enrolment, and isTwoFactorWaived() tells the admin shell to say so.
 * Production never skips.
 *
 * Lifetimes: customers 30 days, sliding daily. Owner and staff 12 hours,
 * sliding every 15 minutes — a lost admin laptop is a smaller problem the
 * same evening. A pending second-factor session lasts 10 minutes.
 */

import { and, desc, eq, gt, isNull, lt, ne, type SQL } from "drizzle-orm";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";

import { db, sessions, users, type Tx } from "@/db";
import { isDemo } from "@/lib/platform/settings";
import { hashToken, looksLikeToken, randomToken } from "@/lib/platform/tokens";

if (typeof window !== "undefined") {
  throw new Error(
    "@/lib/auth/session is server-only. Read the session in a server component, a server action or a route handler and pass what you need down.",
  );
}

/* ────────────────────────────────────────────────────────────────────────────
   The contract
   ──────────────────────────────────────────────────────────────────────────*/

export type Role = "customer" | "staff" | "owner";

export type SessionUser = {
  id: number;
  email: string;
  name: string;
  role: Role;
};

/* ────────────────────────────────────────────────────────────────────────────
   Constants
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Cookie name. src/proxy.ts hardcodes this same string: the proxy runs
 * on the edge runtime and importing this module there would drag the database
 * driver into the edge bundle. Change one, change the other.
 */
export const SESSION_COOKIE = "fh_session";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Customer session lifetime. Slides on use. */
export const SESSION_TTL_MS = 30 * DAY_MS;
/** Owner and staff: one working day, sliding. */
export const PRIVILEGED_SESSION_TTL_MS = 12 * HOUR_MS;
/** Between a correct password and a correct second factor. Does not slide. */
export const MFA_PENDING_TTL_MS = 10 * MINUTE_MS;

/** Don't write to the database on every request to extend an expiry. */
const SLIDE_AFTER_MS = DAY_MS;
const PRIVILEGED_SLIDE_AFTER_MS = 15 * MINUTE_MS;

/** Where the second step lives. */
export const MFA_VERIFY_PATH = "/login/verify";
export const MFA_ENROL_PATH = "/login/two-factor";

/**
 * The request header src/proxy.ts stamps with the path being served, so
 * a server component can build `/login?next=…` without knowing where it is.
 */
export const PATHNAME_HEADER = "x-fh-pathname";

const ROLES: readonly Role[] = ["customer", "staff", "owner"];

function isRole(value: string): value is Role {
  return (ROLES as readonly string[]).includes(value);
}

/** Owner and staff: the accounts that need a second factor. */
export function isPrivilegedRole(role: string): boolean {
  return role === "owner" || role === "staff";
}

function ttlFor(role: string): number {
  return isPrivilegedRole(role) ? PRIVILEGED_SESSION_TTL_MS : SESSION_TTL_MS;
}

/* ────────────────────────────────────────────────────────────────────────────
   Reading the session
   ──────────────────────────────────────────────────────────────────────────*/

type SessionRecord = {
  sessionId: number;
  mfaPending: boolean;
  totpEnabled: boolean;
  user: SessionUser;
};

/** The cookie's token, if it is shaped like one. A junk cookie is not a query. */
async function cookieToken(): Promise<string | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  return looksLikeToken(token, 32, 128) ? token : null;
}

/**
 * `cache` dedupes this for the lifetime of one request, so a layout, three
 * nested pages and a server action all share a single database round trip and
 * a single sliding-expiry write.
 */
const loadSession = cache(async (): Promise<SessionRecord | null> => {
  const token = await cookieToken();
  if (!token) return null;

  const [row] = await db
    .select({
      sessionId: sessions.id,
      expiresAt: sessions.expiresAt,
      mfaPending: sessions.mfaPending,
      id: users.id,
      email: users.email,
      name: users.name,
      role: users.role,
      totpEnabledAt: users.totpEnabledAt,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    // A closed account never resolves, whatever its sessions say (P-011).
    .where(and(eq(sessions.tokenHash, hashToken(token)), isNull(users.deletedAt)))
    .limit(1);

  if (!row) return null;

  const now = Date.now();
  if (row.expiresAt <= now) {
    // Expired sessions are deleted on sight rather than left to a sweeper.
    await db.delete(sessions).where(eq(sessions.id, row.sessionId));
    return null;
  }

  // An unrecognised role is a corrupt or hand-edited row. Fail closed.
  if (!isRole(row.role)) return null;

  // A pending session is short and fixed: it never slides.
  if (!row.mfaPending) await slideExpiry(row.sessionId, row.expiresAt, token, ttlFor(row.role), now);

  return {
    sessionId: row.sessionId,
    mfaPending: row.mfaPending,
    totpEnabled: row.totpEnabledAt !== null,
    user: { id: row.id, email: row.email, name: row.name, role: row.role },
  };
});

async function slideExpiry(
  sessionId: number,
  expiresAt: number,
  token: string,
  ttl: number,
  now: number,
): Promise<void> {
  const fresh = now + ttl;
  const slideAfter = ttl === SESSION_TTL_MS ? SLIDE_AFTER_MS : PRIVILEGED_SLIDE_AFTER_MS;
  if (fresh - expiresAt < slideAfter) return;

  await db
    .update(sessions)
    .set({ expiresAt: fresh, updatedAt: now })
    .where(eq(sessions.id, sessionId));

  // Next only allows cookie writes from a server action or a route handler.
  // Most calls land here from a server component instead, where re-setting
  // the cookie throws — the database expiry is what actually governs the
  // session, so the browser-side refresh is best-effort by design.
  try {
    (await cookies()).set(SESSION_COOKIE, token, cookieOptions(new Date(fresh)));
  } catch {
    /* read-only request context — the row is already extended */
  }
}

/**
 * The signed-in user, or null. Never throws, never redirects. A session that
 * is still waiting for its second factor is null here: it has proved a
 * password and nothing else.
 */
export async function getSession(): Promise<SessionUser | null> {
  const record = await loadSession();
  return record && !record.mfaPending ? record.user : null;
}

export type PendingSession = {
  sessionId: number;
  user: SessionUser;
  /** False: the account has no authenticator yet, so the step is enrolment, not a code. */
  totpEnabled: boolean;
};

/**
 * The half-signed-in session between a password and a second factor, or null.
 * ONLY for the /login/verify and /login/two-factor pages and their actions.
 */
export async function getPendingSession(): Promise<PendingSession | null> {
  const record = await loadSession();
  if (!record || !record.mfaPending) return null;
  return { sessionId: record.sessionId, user: record.user, totpEnabled: record.totpEnabled };
}

/**
 * For the enrolment page: whoever may set up an authenticator right now — a
 * pending session, or a full session belonging to an owner or staff account
 * that has none (it signed in before enrolment was enforced, or in the demo).
 */
export async function getEnrolmentSession(): Promise<(PendingSession & { pending: boolean }) | null> {
  const record = await loadSession();
  if (!record) return null;
  if (record.mfaPending) {
    return { sessionId: record.sessionId, user: record.user, totpEnabled: record.totpEnabled, pending: true };
  }
  if (!isPrivilegedRole(record.user.role)) return null;
  return { sessionId: record.sessionId, user: record.user, totpEnabled: record.totpEnabled, pending: false };
}

/** Where a pending session goes next: the code, or enrolment if there is no authenticator yet. */
export function secondStepPath(totpEnabled: boolean, next?: string | null): string {
  const base = totpEnabled ? MFA_VERIFY_PATH : MFA_ENROL_PATH;
  const safe = safeNextPath(next);
  return safe ? `${base}?next=${encodeURIComponent(safe)}` : base;
}

/* ────────────────────────────────────────────────────────────────────────────
   Authorisation
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Guard for any page that needs a signed-in user. Call it in the page's own
 * server component — a check in a layout is not access control, because a
 * client-side navigation can render a page without re-running its layout.
 */
export async function requireUser(): Promise<SessionUser> {
  const record = await loadSession();
  if (record && !record.mfaPending) return record.user;
  if (record?.mfaPending) redirect(secondStepPath(record.totpEnabled, await currentPathname()));
  redirect(await loginHref());
}

/**
 * True in the hosted demo only, where the seeded owner and staff may use
 * /admin without an authenticator. The admin shell shows a notice when this
 * is true for a privileged user with no second factor. Never true in
 * production: isDemo() needs DEMO_MODE=1 with no DATABASE_URL, or the explicit
 * DEMO_MODE=shared (src/lib/platform/demo-mode.ts).
 */
export function isTwoFactorWaived(): boolean {
  return isDemo();
}

/**
 * True when the signed-in owner or staff member is in /admin ONLY because the
 * demo waives the second factor — the case the admin shell must say out loud
 * ("two-step sign-in is off on this demo"). False for everyone else,
 * including an enrolled admin on the demo. Request-cached, like every read here.
 */
export async function twoFactorWaivedForCurrentUser(): Promise<boolean> {
  if (!isTwoFactorWaived()) return false;
  const record = await loadSession();
  return Boolean(record && !record.mfaPending && isPrivilegedRole(record.user.role) && !record.totpEnabled);
}

/**
 * Guard for a page restricted to particular roles. Signed out goes to the
 * login page; signed in with the wrong role goes to their own account with a
 * plain explanation. Never a 500 and never a blank page — a customer who
 * types /admin lands somewhere that makes sense.
 *
 * An owner or staff account with no authenticator is sent to enrol first
 * (decision 11). Every /admin page and admin action passes through here, so
 * this one check gates the whole back office.
 */
export async function requireRole(...roles: Role[]): Promise<SessionUser> {
  const user = await requireUser();
  if (roles.length > 0 && !roles.includes(user.role)) {
    // /account is guarded by requireUser, not requireRole, so this can never
    // bounce between two guards.
    redirect(`/account?denied=${encodeURIComponent(roles.join(","))}`);
  }

  if (isPrivilegedRole(user.role) && !isTwoFactorWaived()) {
    const record = await loadSession();
    if (!record?.totpEnabled) redirect(secondStepPath(false, await currentPathname()));
  }

  return user;
}

/** True when the user may see the staff/owner side. */
export function isStaff(user: SessionUser | null): boolean {
  return user?.role === "staff" || user?.role === "owner";
}

/* ────────────────────────────────────────────────────────────────────────────
   Creating and destroying sessions
   ──────────────────────────────────────────────────────────────────────────*/

function cookieOptions(expires: Date) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    path: "/",
    // Not set in development: the demo runs on http://localhost and a secure
    // cookie would simply never be stored.
    secure: process.env.NODE_ENV === "production",
    expires,
  };
}

/**
 * Issue a session for `userId` and set the cookie. Only callable from a server
 * action or a route handler — anywhere else Next refuses the cookie write.
 *
 * `mfaPending: true` issues the half-signed-in session a privileged password
 * sign-in gets; it lasts ten minutes and authorises only the second step.
 */
export async function createSession(
  userId: number,
  options: { mfaPending?: boolean } = {},
): Promise<{ sessionId: number }> {
  const token = randomToken();
  const now = Date.now();
  const pending = options.mfaPending === true;

  const [account] = await db.select({ role: users.role }).from(users).where(eq(users.id, userId)).limit(1);
  const expiresAt = now + (pending ? MFA_PENDING_TTL_MS : ttlFor(account?.role ?? "customer"));

  const requestHeaders = await headers();

  const [row] = await db
    .insert(sessions)
    .values({
      tokenHash: hashToken(token),
      userId,
      expiresAt,
      mfaPending: pending,
      userAgent: requestHeaders.get("user-agent")?.slice(0, 400) ?? null,
      ip: clientIp(requestHeaders),
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: sessions.id });

  (await cookies()).set(SESSION_COOKIE, token, cookieOptions(new Date(expiresAt)));

  // Cheap housekeeping on a rare write path, so the table cannot grow without
  // bound. The retention job does the same on a schedule.
  await db.delete(sessions).where(lt(sessions.expiresAt, now));

  return { sessionId: row!.id };
}

/**
 * Sign out. Deletes the row, not just the cookie — a copied cookie value is
 * dead the moment its row is gone. Pending sessions included.
 */
export async function destroyCurrentSession(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;

  if (looksLikeToken(token, 32, 128)) {
    await db.delete(sessions).where(eq(sessions.tokenHash, hashToken(token)));
  }

  jar.delete({ name: SESSION_COOKIE, path: "/" });
}

/**
 * Revoke every session belonging to a user — for a password change, a reset,
 * a closure. `exceptSessionId` keeps one (the device doing the change). Pass
 * `tx` to make it part of the caller's transaction. Returns rows removed.
 */
export async function destroySessionsForUser(
  userId: number,
  options: { exceptSessionId?: number | null; tx?: Tx } = {},
): Promise<number> {
  const executor = options.tx ?? db;
  const where: SQL | undefined =
    options.exceptSessionId != null
      ? and(eq(sessions.userId, userId), ne(sessions.id, options.exceptSessionId))
      : eq(sessions.userId, userId);
  const removed = await executor.delete(sessions).where(where).returning({ id: sessions.id });
  return removed.length;
}

/** Revoke one specific session belonging to a user, and only that user's. Returns true if one went. */
export async function destroySessionById(sessionId: number, userId: number): Promise<boolean> {
  const removed = await db
    .delete(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)))
    .returning({ id: sessions.id });
  return removed.length > 0;
}

/**
 * The id of the session serving this request, or null.
 *
 * Only exists so the security page can mark one row "this device", and so a
 * password change can keep exactly this one. Kept off `SessionUser`
 * deliberately: that type crosses into client components, and a session id is
 * not something to hand a browser for no reason.
 */
export async function currentSessionId(): Promise<number | null> {
  const record = await loadSession();
  return record?.sessionId ?? null;
}

export type DeviceSession = {
  id: number;
  userAgent: string | null;
  ip: string | null;
  createdAt: number;
  expiresAt: number;
  current: boolean;
};

/** Every live, fully signed-in session on an account, newest first, for the security page. */
export async function sessionsForUser(userId: number): Promise<DeviceSession[]> {
  const [rows, here] = await Promise.all([
    db
      .select({
        id: sessions.id,
        userAgent: sessions.userAgent,
        ip: sessions.ip,
        createdAt: sessions.createdAt,
        expiresAt: sessions.expiresAt,
      })
      .from(sessions)
      .where(
        and(eq(sessions.userId, userId), gt(sessions.expiresAt, Date.now()), eq(sessions.mfaPending, false)),
      )
      .orderBy(desc(sessions.createdAt)),
    currentSessionId(),
  ]);

  return rows.map((row) => ({ ...row, current: row.id === here }));
}

/* ────────────────────────────────────────────────────────────────────────────
   Request helpers
   ──────────────────────────────────────────────────────────────────────────*/

/** An IPv4 or IPv6 literal, and nothing that could smuggle anything else into a key or a log. */
const IP_SHAPE = /^[0-9A-Fa-f:.]{2,45}$/;

function ipOrNull(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return IP_SHAPE.test(trimmed) ? trimmed : null;
}

/**
 * The caller's IP, from the header the platform vouches for (P-043).
 *
 * On Vercel, `x-vercel-forwarded-for` and `x-real-ip` are set by the edge and
 * cannot be supplied by the client. The LEFT-most X-Forwarded-For entry is
 * whatever the client typed, so it is never used; behind a self-hosted proxy
 * that appends to the header, the RIGHT-most entry is the one that proxy saw.
 *
 * A header that is present but not an IP is skipped, not trusted to mean
 * "unknown": off Vercel a client can send any x-vercel-forwarded-for it likes,
 * and stopping at a junk one would hide the x-real-ip the real proxy set —
 * a free way out of every per-IP limit.
 */
export function clientIp(requestHeaders: Headers): string | null {
  const vercel = ipOrNull(requestHeaders.get("x-vercel-forwarded-for")?.split(",")[0]);
  if (vercel) return vercel;
  const real = ipOrNull(requestHeaders.get("x-real-ip"));
  if (real) return real;
  const forwarded = requestHeaders.get("x-forwarded-for");
  if (forwarded) return ipOrNull(forwarded.split(",").at(-1));
  return null;
}

/**
 * The caller's IP from a trusted header, or null when none names it. Per-IP
 * rate limits take this through `attemptFromIp` (./throttle.ts), which skips
 * the bucket for null rather than putting every unknown caller in one.
 */
export async function requestClientIp(): Promise<string | null> {
  return clientIp(await headers());
}

/** The caller's user agent, trimmed, for consent evidence. */
export async function requestUserAgent(): Promise<string | null> {
  return (await headers()).get("user-agent")?.slice(0, 300) ?? null;
}

/** The path currently being served, from the header src/proxy.ts sets. */
export async function currentPathname(): Promise<string | null> {
  return safeNextPath((await headers()).get(PATHNAME_HEADER));
}

/** Any C0 control, space, DEL or backslash. Browsers strip or reinterpret every one of them. */
const UNSAFE_IN_PATH = /[\u0000- \u007f\\]/;
const PARSE_BASE = "http://next.invalid";

/**
 * Sanitise a `?next=` value before it is ever used as a redirect target.
 *
 * Only a same-origin absolute path survives. The WHATWG URL parser strips tabs
 * and newlines and reads a backslash as a slash, so `/\t/evil.example` and
 * `/\evil.example` are protocol-relative URLs to a browser even though they
 * start with one slash (P-046). So: refuse every control character, space and
 * backslash outright, then parse against a dummy origin and insist the result
 * is still on it, and return the parser's own normalised path rather than the
 * input.
 */
export function safeNextPath(value: string | null | undefined): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return null;
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  if (UNSAFE_IN_PATH.test(value)) return null;

  let url: URL;
  try {
    url = new URL(value, PARSE_BASE);
  } catch {
    return null;
  }
  if (url.origin !== PARSE_BASE) return null;

  // The sign-in pages themselves are never a destination: a loop, not a page.
  if (/^\/(login|register)/.test(url.pathname)) return null;

  const path = `${url.pathname}${url.search}${url.hash}`;
  return path.startsWith("//") ? null : path;
}

/** `/login?next=<the page that needed a session>`. */
export async function loginHref(next?: string | null): Promise<string> {
  const target = safeNextPath(next) ?? (await currentPathname());
  return target ? `/login?next=${encodeURIComponent(target)}` : "/login";
}

/** Where a given role belongs after signing in. */
export function landingPathFor(role: Role): string {
  return role === "customer" ? "/account" : "/admin";
}
