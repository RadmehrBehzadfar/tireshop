/**
 * GET /api/cron/reservation-expiry — daily at 11:00 UTC, before the shop opens (vercel.json).
 *
 * Releases unpaid pay-in-store reservations nobody came for: an appointment
 * more than a day past that was never checked in, or a pickup that has waited
 * a week. Each is cancelled the way a customer cancels one — tires back on the
 * shelf, bay and rack freed, coupon uses reversed — and the customer is told.
 *
 *   curl -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/reservation-expiry
 */

import { cronHandler } from "@/lib/jobs/cron";
import { reservationExpiryJob } from "@/lib/jobs/reservation-expiry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Must match JOBS["reservation-expiry"].maxDurationSeconds (checked by a test). */
export const maxDuration = 60;

const handler = cronHandler("reservation-expiry", reservationExpiryJob);

export const GET = handler;
export const POST = handler;
