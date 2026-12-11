/**
 * GET /api/cron/kaissa-refresh-status — every 10 minutes (vercel.json).
 *
 * Reads Kaissa's status back for web orders still `received` or `accepted`
 * (spec section 6.5: every 10–15 minutes). Staff move an order inside Kaissa;
 * the website only looks. A cancelled or returned order is flagged and the
 * shop is emailed — nothing is ever refunded automatically.
 *
 *   curl -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/kaissa-refresh-status
 *
 * Recorded as `skipped` when Kaissa is not configured. See src/lib/jobs.
 */

import { cronHandler } from "@/lib/jobs/cron";
import { kaissaRefreshJob } from "@/lib/jobs/kaissa";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Must match JOBS["kaissa-refresh-status"].maxDurationSeconds (checked by a test). */
export const maxDuration = 60;

const handler = cronHandler("kaissa-refresh-status", kaissaRefreshJob);

export const GET = handler;
export const POST = handler;
