/**
 * GET /api/cron/email-deliver — daily on Vercel Hobby, every minute on Pro (src/lib/jobs/schedule.ts).
 *
 * Drains the email outbox (deliverDue in @/lib/email/outbox): claims due rows
 * atomically, sends, backs off on failure and gives up after six attempts,
 * telling the shop. Most mail is already out by now — queueEmail asks Next to
 * deliver straight after the response — so this is the guarantee, not the
 * fast path. A provider that refuses the shop's sender setup fails the run
 * and logs `email.provider_setup_rejected` at ERROR.
 *
 *   curl -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/email-deliver
 */

import { cronHandler } from "@/lib/jobs/cron";
import { emailDeliverJob } from "@/lib/jobs/email";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Must match JOBS["email-deliver"].maxDurationSeconds (checked by a test). */
export const maxDuration = 60;

const handler = cronHandler("email-deliver", emailDeliverJob);

export const GET = handler;
export const POST = handler;
