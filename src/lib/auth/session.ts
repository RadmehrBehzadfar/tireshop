/**
 * Sessions and authorisation for Fahrenheit Tire.
 *
 * The security boundary of the whole app. Four other streams import
 * `getSession`, `requireUser` and `requireRole` from here; their signatures
 * are a fixed contract.
 *
 * How it works
 * ------------
 * A session is an opaque 32-byte random token, hex, stored in the `sessions`
 * table and handed to the browser as an httpOnly, sameSite=lax, path=/ cookie
 * (secure in production). The cookie carries the token and nothing else.
 *
 * The ROLE IS NEVER IN THE COOKIE. Every authorisation decision re-reads the
 * user row, so revoking or demoting an account takes effect on that account's
 * very next request instead of whenever their cookie happens to expire.
 *
 * Expiry is 30 days and slides: a session seen more than a day after it was
 * last extended has its expiry pushed back out to a full 30 days.
 */

import { randomBytes } from "node:crypto";

import { and, eq, lt } from "drizzle-orm";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";

import { db, sessions, users } from "@/db";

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
 * Cookie name. src/middleware.ts hardcodes this same string: middleware runs
 * on the edge runtime and importing this module there would drag
 * better-sqlite3 into the edge bundle. Change one, change the other.
 */
export const SESSION_COOKIE = "fh_session";

/** 32 bytes of randomness, hex. 256 bits is not guessable. */
const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

const DAY_MS = 24 * 60 * 60 * 1000;
/** Session lifetime. Slides on use. */
export const SESSION_TTL_MS = 30 * DAY_MS;
/** Don't write to the database on every single request to extend an expiry. */
const SLIDE_AFTER_MS = DAY_MS;

/**
 * The request header src/middleware.ts stamps with the path being served, so
 * a server component can build `/login?next=…` without knowing where it is.
 */
export const PATHNAME_HEADER = "x-fh-pathname";

const ROLES: readonly Role[] = ["customer", "staff", "owner"];

function isRole(value: string): value is Role {
  return (ROLES as readonly string[]).includes(value);
}

/* ────────────────────────────────────────────────────────────────────────────
   Reading the session
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * `cache` dedupes this for the lifetime of one request, so a layout, three
 * nested pages and a server action all share a single database round trip and
 * a single sliding-expiry write.
 */
const loadSession = cache(async (): Promise<SessionUser | null> => {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;

  // Shape-check before touching the database: a junk cookie is not a query.
  if (!token || !TOKEN_PATTERN.test(token)) return null;

  const [row] = await db
    .select({
      sessionId: sessions.id,
      expiresAt: sessions.expiresAt,
      id: users.id,
      email: users.email,
      name: users.name,
      role: users.role,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(eq(sessions.token, token))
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

  await slideExpiry(row.sessionId, row.expiresAt, token, now);

  return { id: row.id, email: row.email, name: row.name, role: row.role };
});

async function slideExpiry(
  sessionId: number,
  expiresAt: number,
  token: string,
  now: number,
): Promise<void> {
  const fresh = now + SESSION_TTL_MS;
  if (fresh - expiresAt < SLIDE_AFTER_MS) return;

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

/** The signed-in user, or null. Never throws, never redirects. */
export function getSession(): Promise<SessionUser | null> {
  return loadSession();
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
  const user = await getSession();
  if (user) return user;
  redirect(await loginHref());
}

/**
 * Guard for a page restricted to particular roles. Signed out goes to the
 * login page; signed in with the wrong role goes to their own account with a
 * plain explanation. Never a 500 and never a blank page — a customer who
 * types /admin lands somewhere that makes sense.
 */
export async function requireRole(...roles: Role[]): Promise<SessionUser> {
  const user = await requireUser();
  if (roles.length === 0 || roles.includes(user.role)) return user;

  // /account is guarded by requireUser, not requireRole, so this can never
  // bounce between two guards.
  redirect(`/account?denied=${encodeURIComponent(roles.join(","))}`);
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
 */
export async function createSession(userId: number): Promise<string> {
  const token = randomBytes(TOKEN_BYTES).toString("hex");
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;

  const requestHeaders = await headers();

  await db.insert(sessions).values({
    token,
    userId,
    expiresAt,
    userAgent: requestHeaders.get("user-agent")?.slice(0, 400) ?? null,
    ip: clientIp(requestHeaders),
    createdAt: now,
    updatedAt: now,
  });

  (await cookies()).set(SESSION_COOKIE, token, cookieOptions(new Date(expiresAt)));

  // Cheap housekeeping on a rare write path, so the table cannot grow without
  // bound on a long-running demo machine.
  await db.delete(sessions).where(lt(sessions.expiresAt, now));

  return token;
}

/**
 * Sign out. Deletes the row, not just the cookie — a copied cookie value is
 * dead the moment its row is gone.
 */
export async function destroyCurrentSession(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;

  if (token && TOKEN_PATTERN.test(token)) {
    await db.delete(sessions).where(eq(sessions.token, token));
  }

  jar.delete({ name: SESSION_COOKIE, path: "/" });
}

/** Revoke every session belonging to a user. For a password change or a ban. */
export async function destroySessionsForUser(userId: number): Promise<void> {
  await db.delete(sessions).where(eq(sessions.userId, userId));
}

/** Revoke one specific session belonging to a user, and only that user's. */
export async function destroySessionById(sessionId: number, userId: number): Promise<void> {
  await db
    .delete(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)));
}

/* ────────────────────────────────────────────────────────────────────────────
   Request helpers
   ──────────────────────────────────────────────────────────────────────────*/

function clientIp(requestHeaders: Headers): string | null {
  const forwarded = requestHeaders.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]!.trim().slice(0, 64) || null;
  return requestHeaders.get("x-real-ip")?.slice(0, 64) ?? null;
}

/** The caller's IP as best the runtime can tell, for the login rate limiter. */
export async function requestIp(): Promise<string> {
  return clientIp(await headers()) ?? "local";
}

/** The path currently being served, from the header src/middleware.ts sets. */
export async function currentPathname(): Promise<string | null> {
  return safeNextPath((await headers()).get(PATHNAME_HEADER));
}

/**
 * Sanitise a `?next=` value before it is ever used as a redirect target.
 *
 * Only a same-origin absolute path survives. Rejecting a leading `//` and a
 * leading `/\` matters: both are read as protocol-relative URLs by browsers,
 * so `?next=//evil.example` would otherwise be an open redirect straight off
 * the login page.
 */
export function safeNextPath(value: string | null | undefined): string | null {
  if (!value) return null;
  if (!value.startsWith("/")) return null;
  if (value.startsWith("//") || value.startsWith("/\\")) return null;
  if (value.includes("\n") || value.includes("\r")) return null;
  if (value.startsWith("/login") || value.startsWith("/register")) return null;
  return value;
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
