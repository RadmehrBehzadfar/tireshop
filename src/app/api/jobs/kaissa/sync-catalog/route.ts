/**
 * POST /api/jobs/kaissa/sync-catalog
 *
 * Pulls Kaissa's whole catalogue into the website (spec section 8). Run it
 * nightly — `updated_since` cannot see a price, a stock level or a listing
 * being switched off, so there is no such thing as a useful partial sync.
 *
 *   curl -X POST -H "Authorization: Bearer $KAISSA_JOBS_SECRET" \
 *        http://localhost:3000/api/jobs/kaissa/sync-catalog
 *
 * scripts/kaissa-worker.mjs calls it on start and at 03:00 local.
 */

import { syncCatalog } from "@/lib/kaissa/catalog-sync";

import { runJob } from "../job-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return runJob(request, "sync-catalog", async () => {
    const result = await syncCatalog();
    return { ...result };
  });
}
