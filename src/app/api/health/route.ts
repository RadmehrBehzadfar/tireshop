/**
 * GET /api/health — for an uptime monitor.
 *
 *   200 {"ok":true}    this instance is serving and its database answers
 *   503 {"ok":false}   it is not
 *
 * No auth and no detail, on purpose: anyone may ask whether the shop is up,
 * and the answer tells them nothing else. The full picture (jobs, email,
 * migrations, config) is at /api/health/deep, behind a token.
 *
 * A production deployment that failed its boot check never gets here: every
 * request, this one included, fails until the configuration is fixed — which
 * is exactly what the monitor should see.
 */

import { shallowHealth } from "./checks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  const health = await shallowHealth();
  return Response.json(health, {
    status: health.ok ? 200 : 503,
    headers: { "cache-control": "no-store" },
  });
}
