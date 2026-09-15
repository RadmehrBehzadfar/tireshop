/**
 * POST /api/jobs/kaissa/refresh-status
 *
 * Reads Kaissa's status back for every order still `received` or `accepted`
 * (spec section 6.5). Staff move an order inside Kaissa; the website only
 * looks. A cancelled or returned order is flagged and the shop is emailed —
 * nothing is ever refunded automatically.
 *
 *   curl -X POST -H "Authorization: Bearer $KAISSA_JOBS_SECRET" \
 *        http://localhost:3000/api/jobs/kaissa/refresh-status
 *
 * scripts/kaissa-worker.mjs calls it every 12 minutes, which is inside the
 * spec's 10–15 and far inside the key's 120 requests a minute.
 */

import { refreshOrderStatuses } from "@/lib/kaissa/order-sync";

import { runJob } from "../job-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return runJob(request, "refresh-status", async () => {
    const result = await refreshOrderStatuses();
    return { ...result };
  });
}
