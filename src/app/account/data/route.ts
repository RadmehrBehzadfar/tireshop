/**
 * GET /account/data — everything the shop holds about the signed-in customer.
 *
 * PIPEDA gives an individual the right to what an organisation holds about
 * them. A route handler rather than a server action because the point is a
 * FILE: this sets Content-Disposition so the browser saves it, which a server
 * action cannot do.
 *
 * Scoped entirely by the session. There is no parameter here at all, so there
 * is nothing to tamper with.
 */

import { buildAccountExport } from "@/lib/account/export";
import { getSession } from "@/lib/auth/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  const session = await getSession();

  /* 404, not 401. A signed-out visitor should not learn that this path is a
     real endpoint that would hand over personal data to the right cookie. */
  if (!session) return new Response("Not found", { status: 404 });

  const data = await buildAccountExport(session.id);
  const stamp = new Date().toISOString().slice(0, 10);

  return new Response(JSON.stringify(data, null, 2), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="bandb-my-data-${stamp}.json"`,
      // Personal data must not sit in a shared cache on the way back.
      "cache-control": "no-store, private",
    },
  });
}
