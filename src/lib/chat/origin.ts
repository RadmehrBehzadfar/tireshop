/**
 * Whether a request to /api/chat came from the shop's own pages.
 *
 * ── WHY A ROUTE HANDLER NEEDS THIS ──────────────────────────────────────────
 * Server actions get Next's built-in Origin check; route handlers do not. The
 * session cookie is SameSite=Lax, which keeps it off a cross-site POST — so a
 * hostile page could not act as the customer — but it could still post
 * anonymous turns from every visitor's browser and spend the model budget, and
 * a same-SITE page (another subdomain) would carry the cookie along.
 *
 * Two signals, checked in order of how much a browser vouches for them:
 *
 *   1. Sec-Fetch-Site (Fetch Metadata). Set by the browser, not forgeable by
 *      page script. Present and anything other than "same-origin" — including
 *      "same-site", which is the subdomain case — is refused outright.
 *   2. Origin. Every current browser sends it on a POST. It must name this
 *      site: either the configured public origin (SITE_ORIGIN) or the host the
 *      request was actually addressed to, which is Next's own rule for server
 *      actions and what makes preview deployments and local ports work.
 *
 * A request with neither is not from a browser page at all. There is nothing
 * cross-site about a script calling the endpoint directly — Origin checks never
 * stop that; the rate limiter does — but the widget always sends Origin, so
 * nothing legitimate is lost by refusing it.
 *
 * Pure, with no imports: the route passes in the headers and the configured
 * origin, and the tests call it directly.
 * ────────────────────────────────────────────────────────────────────────────
 */
export function isSameOriginRequest(headers: Headers, siteOrigin: string | null): boolean {
  const fetchSite = headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite !== "same-origin") return false;

  const origin = headers.get("origin");
  if (origin === null || origin === "null") {
    /* "null" is what a browser sends under a no-referrer policy or from a
       sandboxed frame. Only a browser that ALSO attested same-origin through
       Fetch Metadata gets through without a usable Origin. */
    return fetchSite === "same-origin";
  }

  let claimed: URL;
  try {
    claimed = new URL(origin);
  } catch {
    return false;
  }
  if (claimed.protocol !== "https:" && claimed.protocol !== "http:") return false;

  if (siteOrigin !== null && claimed.origin === siteOrigin) return true;

  /* The host this request was addressed to. x-forwarded-host first, as Next
     does: behind Vercel's edge it is the public host. A cross-site page cannot
     set it on a fetch — it is not a CORS-safelisted header, so the browser
     would preflight and this route answers no preflight. */
  const forwarded = headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const host = (forwarded || headers.get("host") || "").toLowerCase();
  return host.length > 0 && claimed.host.toLowerCase() === host;
}
