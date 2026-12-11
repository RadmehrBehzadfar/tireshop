/**
 * GET /api/health/deep — the operator's view, for a monitor that alerts.
 *
 *   curl -H "Authorization: Bearer $HEALTH_TOKEN" https://<site>/api/health/deep
 *
 * Reports database reachability and mode, whether every migration in this
 * build is applied, any public table without row-level security, the boot
 * check's findings, the email queue (waiting,
 * oldest, dead, held by a provider setup problem), the last run of every
 * scheduled job and whether it is late, and — in Kaissa mode — whether the
 * POS answers. `ok` is false, and the status 503, when any of those needs a
 * person; `failures` names which, in words a monitor can match on.
 *
 * Authorised by HEALTH_TOKEN (give it to the uptime monitor) or CRON_SECRET,
 * either at least 32 characters. With neither set the endpoint does not
 * exist (404). A wrong token gets 401 and no detail; repeated wrong tokens
 * from one caller get 429.
 *
 * No personal data: counts, times and names of settings and jobs only.
 */

import { authorizeHealth, deepHealth } from "../checks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// The Kaissa probe has its own 10 s timeout; everything else is a few queries.
export const maxDuration = 30;

const NO_STORE = { "cache-control": "no-store" };

export async function GET(request: Request): Promise<Response> {
  const auth = await authorizeHealth(request);
  if (auth === "unconfigured") return new Response(null, { status: 404, headers: NO_STORE });
  if (auth === "throttled") return new Response(null, { status: 429, headers: { ...NO_STORE, "retry-after": "900" } });
  if (auth !== "ok") {
    return new Response(null, { status: 401, headers: { ...NO_STORE, "www-authenticate": "Bearer" } });
  }

  const health = await deepHealth();
  return Response.json(health, { status: health.ok ? 200 : 503, headers: NO_STORE });
}
