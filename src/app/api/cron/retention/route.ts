/**
 * GET /api/cron/retention — nightly at 07:30 UTC (vercel.json).
 *
 * Deletes or redacts what the retention policy (src/lib/jobs/retention-policy.ts)
 * says is no longer needed: old assistant conversations, sent email bodies,
 * spent tokens, expired sessions, ended rate-limit windows, idle and finished
 * carts, and carts stranded by a checkout that died. Orders, payments,
 * refunds and the audit log are never touched.
 *
 *   curl -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/retention
 */

import { cronHandler } from "@/lib/jobs/cron";
import { retentionJob } from "@/lib/jobs/retention";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Must match JOBS.retention.maxDurationSeconds (checked by a test). */
export const maxDuration = 60;

const handler = cronHandler("retention", retentionJob);

export const GET = handler;
export const POST = handler;
