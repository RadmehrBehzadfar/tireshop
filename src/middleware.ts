import { NextResponse, type NextRequest } from "next/server";

/**
 * Edge middleware. Two jobs, neither of which is access control on its own.
 *
 * 1. Stamp every request with the path being served, so a server component can
 *    build `/login?next=…` without being told where it is.
 *
 * 2. Bounce a request to /admin/** or /account/** that carries no session
 *    cookie straight to the login page, before any database work happens.
 *
 * THIS IS DEFENCE IN DEPTH, NOT THE CHECK. All it can see is whether a cookie
 * is present — not whether the token is real, not whether it has expired, and
 * not what role it belongs to, because the edge runtime cannot open the SQLite
 * file. Every protected page calls `requireUser()` or `requireRole()` in its
 * own server component, and that is the check that actually holds.
 *
 * The cookie name is duplicated from src/lib/auth/session.ts on purpose:
 * importing that module here would pull better-sqlite3 into the edge bundle
 * and the build would fail. Change one, change the other.
 */

const SESSION_COOKIE = "fh_session";

const PATHNAME_HEADER = "x-fh-pathname";

/** Prefixes that require a signed-in user. Role checks happen in the pages. */
const PROTECTED = [/^\/admin(?:\/|$)/, /^\/account(?:\/|$)/];

/**
 * The path as the user sees it. Next appends its own `_rsc` cache-buster to
 * client-side navigations; leaving it in would put it inside `?next=` and it
 * would come back on the post-login redirect.
 */
function visiblePath(url: NextRequest["nextUrl"]): string {
  const params = new URLSearchParams(url.search);
  params.delete("_rsc");
  const query = params.toString();
  return query ? `${url.pathname}?${query}` : url.pathname;
}

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const target = visiblePath(request.nextUrl);

  if (PROTECTED.some((pattern) => pattern.test(pathname))) {
    const hasCookie = Boolean(request.cookies.get(SESSION_COOKIE)?.value);

    if (!hasCookie) {
      const url = request.nextUrl.clone();
      url.pathname = "/login";
      url.search = "";
      url.searchParams.set("next", target);
      return NextResponse.redirect(url);
    }
  }

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(PATHNAME_HEADER, target);

  return NextResponse.next({ request: { headers: requestHeaders } });
}

export const config = {
  // Everything except Next's own asset routes and files with an extension.
  // The header is worth setting app-wide; the redirect above is what narrows
  // the actual enforcement to /admin and /account.
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.[\\w]+$).*)"],
};
