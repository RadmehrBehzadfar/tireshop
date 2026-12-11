/**
 * GET /api/cron/kaissa-catalog-sync — nightly at 07:00 UTC (vercel.json).
 *
 * Pulls Kaissa's whole catalogue into the website (spec section 8).
 * `updated_since` cannot see a price, a stock level or a listing being
 * switched off, so there is no useful partial sync: a pass that does not read
 * to the last page — a failed page, a cursor that never ends, the time budget
 * — is recorded failed and delists nothing.
 *
 *   curl -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/kaissa-catalog-sync
 *
 * Recorded as `skipped` when Kaissa is not configured, or when another sync
 * (the owner's "Sync now") is running. See src/lib/jobs.
 */

import { cronHandler } from "@/lib/jobs/cron";
import { kaissaCatalogJob } from "@/lib/jobs/kaissa";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Must match JOBS["kaissa-catalog-sync"].maxDurationSeconds (checked by a test). */
export const maxDuration = 300;

const handler = cronHandler("kaissa-catalog-sync", kaissaCatalogJob);

export const GET = handler;
export const POST = handler;
