/**
 * GET /api/cron/storage-reminders — daily at 14:00 UTC, mid-morning in Toronto (vercel.json).
 *
 * Emails each storage customer who asked for it when their seasonal swap
 * window opens within 14 days, once per contract per season, stamping
 * reminder_sent_at in the same transaction.
 *
 *   curl -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/storage-reminders
 */

import { cronHandler } from "@/lib/jobs/cron";
import { storageRemindersJob } from "@/lib/jobs/storage-reminders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Must match JOBS["storage-reminders"].maxDurationSeconds (checked by a test). */
export const maxDuration = 60;

const handler = cronHandler("storage-reminders", storageRemindersJob);

export const GET = handler;
export const POST = handler;
