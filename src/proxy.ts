import { demoKind } from "@/lib/platform/demo-mode";
import { NextResponse, type NextRequest } from "next/server";

/**
 * The request proxy (Next 16's name for middleware). Three jobs, none of which
 * is access control on its own.
 *
 * 1. Stamp every request with the path being served, so a server component can
 *    build `/login?next=…` without being told where it is.
 *
 * 2. Bounce a request to /admin/** or /account/** that carries no session
 *    cookie straight to the login page, before any database work happens.
 *
 * 3. Set the Content-Security-Policy, with a fresh nonce per request.
 *
 * ── 2 IS DEFENCE IN DEPTH, NOT THE CHECK ────────────────────────────────────
 * All it can see is whether a cookie is present — not whether the token is
 * real, not whether it has expired, and not what role it belongs to. Every
 * protected page calls `requireUser()` or `requireRole()` in its own server
 * component, and that is the check that actually holds.
 *
 * The cookie name is duplicated from src/lib/auth/session.ts on purpose:
 * importing that module here would pull the database drivers into the proxy
 * bundle, which runs in front of every request. Change one, change the other.
 * ────────────────────────────────────────────────────────────────────────────
 *
 * ── 3: THE POLICY ───────────────────────────────────────────────────────────
 * What the app actually loads, checked against the code:
 *   scripts  Next's own chunks and its inline bootstrap, nothing else. There
 *            is no next/script, no third-party tag and no JSON-LD. three.js
 *            arrives by dynamic import() of our own chunks, and uses neither
 *            eval nor new Function. So: a nonce, plus 'strict-dynamic' so the
 *            chunks Next's nonced runtime loads are trusted in turn. Next reads
 *            the nonce from this header and stamps it on every script it
 *            writes (app-render reads `content-security-policy`, or the
 *            -report-only header).
 *   styles   The Tailwind stylesheet from /_next/static, React `style`
 *            attributes, the Button's hoisted <style> and the 3D viewer's
 *            shadow-DOM <style>. Attributes cannot carry a nonce, so
 *            'unsafe-inline' — for styles only, where the risk is layout
 *            defacement, not code execution.
 *   fonts    self-hosted by next/font at build time.
 *   images   same-origin files, inline SVG, and data:/blob: from the tire
 *            renderer's canvas.
 *   fetches  same-origin only (/api/chat and Next's own RSC requests). Kaissa,
 *            Gemini and the email providers are called from the server.
 *   frames   none, either way: nothing is framed, and nothing may frame us —
 *            that is what stops a signed-in owner being clickjacked into an
 *            admin action.
 * A payment processor's hosted fields, when one is chosen, need its domains
 * added to script-src, frame-src and connect-src.
 *
 * Every page must be dynamically rendered for its scripts to carry the nonce:
 * a page prerendered at build time has no request to take one from. The root
 * layout opts the whole app in (src/app/layout.tsx).
 *
 * CSP_REPORT_ONLY=1 sends the policy as Content-Security-Policy-Report-Only:
 * nothing is blocked, violations are reported (to Sentry's security endpoint
 * when SENTRY_DSN is set). Run a week like that after any change to what the
 * site loads, read the reports, then switch it off to enforce.
 * ────────────────────────────────────────────────────────────────────────────
 */

const SESSION_COOKIE = "fh_session";

const PATHNAME_HEADER = "x-fh-pathname";

/** Prefixes that require a signed-in user. Role checks happen in the pages. */
const PROTECTED = [/^\/admin(?:\/|$)/, /^\/account(?:\/|$)/];

/**
 * Paths whose URL is itself a secret: a violation report carries the page's
 * full URL, so these never name a report endpoint.
 */
const SECRET_URL_PATHS = [/^\/reset\//, /^\/invite\//, /^\/verify\//, /^\/email-change\//, /^\/unsubscribe\//, /^\/login\/verify/];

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

/** Sentry's CSP endpoint for the project in SENTRY_DSN, or null. Mirrors cspReportUri in lib/platform/report.ts. */
function reportUri(): string | null {
  const raw = (process.env.SENTRY_DSN ?? "").trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    const segments = url.pathname.split("/").filter(Boolean);
    const project = segments.pop() ?? "";
    if (!url.username || !/^\d+$/.test(project)) return null;
    const prefix = segments.length > 0 ? `/${segments.join("/")}` : "";
    return `${url.protocol}//${url.host}${prefix}/api/${project}/security/?sentry_key=${encodeURIComponent(decodeURIComponent(url.username))}`;
  } catch {
    return null;
  }
}

export type PolicyOptions = {
  nonce: string;
  /** `next dev`: React's dev build needs eval for its error overlays, and HMR a websocket. */
  development: boolean;
  reportUri?: string | null;
};

/** The Content-Security-Policy value. Exported for the tests. */
export function contentSecurityPolicy({ nonce, development, reportUri: report }: PolicyOptions): string {
  const directives = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${development ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self'${development ? " ws: wss:" : ""}`,
    "media-src 'self'",
    "manifest-src 'self'",
    "worker-src 'self'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ];
  // Would rewrite http://localhost subresources to https in development.
  if (!development) directives.push("upgrade-insecure-requests");
  if (report) directives.push(`report-uri ${report}`);
  return directives.join("; ");
}

/** 128 bits from the platform CSPRNG, base64. Web Crypto, so it runs in either runtime. */
function freshNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * The opt-in half of src/app/robots.ts's rule. robots.ts also requires
 * production and a SITE_ORIGIN; those live in lib/platform/settings.ts, which is
 * server-only and not imported into the proxy. Vercel already sends noindex on
 * preview deployments, which covers the gap.
 */
function indexable(): boolean {
  /* A demo is never indexed, whatever SITE_INDEXABLE says: its pages are fake
     prices and a public mailbox. */
  return process.env.SITE_INDEXABLE === "1" && demoKind() === null;
}

export function proxy(request: NextRequest) {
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

  const reportOnly = process.env.CSP_REPORT_ONLY === "1";
  const policy = contentSecurityPolicy({
    nonce: freshNonce(),
    development: process.env.NODE_ENV === "development",
    reportUri: reportOnly && !SECRET_URL_PATHS.some((pattern) => pattern.test(pathname)) ? reportUri() : null,
  });
  const header = reportOnly ? "Content-Security-Policy-Report-Only" : "Content-Security-Policy";

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(PATHNAME_HEADER, target);
  // Next reads the nonce for its own scripts from the REQUEST's policy header.
  requestHeaders.set(header, policy);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set(header, policy);
  /* Belt and braces with robots.txt: a URL that is linked from elsewhere can
     be indexed without being crawled, unless the response itself says no. */
  if (!indexable()) response.headers.set("X-Robots-Tag", "noindex, nofollow");
  return response;
}

export const config = {
  // Everything except Next's own asset routes and files with an extension.
  // The pathname header and the policy are worth setting app-wide; the
  // redirect above is what narrows the actual enforcement to /admin and /account.
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.[\\w]+$).*)"],
};
