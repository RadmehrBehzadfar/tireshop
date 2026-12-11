/**
 * GET /api/cron/kaissa-retry-orders — daily on Vercel Hobby, every minute on Pro (src/lib/jobs/schedule.ts).
 *
 * The retry job of spec section 6.4: gives up on card holds about to lapse,
 * sweeps checkouts that died before recording their payment, sends the
 * 15-minute "still not confirmed" notices, then resends the saved body of each
 * order Kaissa has not confirmed — same external_order_id every time — until
 * its 40-second budget runs out.
 *
 *   curl -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/kaissa-retry-orders
 *
 * Recorded as `skipped` when Kaissa is not configured. See src/lib/jobs.
 */

import { cronHandler } from "@/lib/jobs/cron";
import { kaissaRetryJob } from "@/lib/jobs/kaissa";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Must match JOBS["kaissa-retry-orders"].maxDurationSeconds (checked by a test). */
export const maxDuration = 60;

const handler = cronHandler("kaissa-retry-orders", kaissaRetryJob);

export const GET = handler;
export const POST = handler;
