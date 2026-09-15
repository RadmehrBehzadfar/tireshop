/**
 * POST /api/jobs/kaissa/retry-orders
 *
 * The retry job of spec section 6.4. Resends the saved body of every order
 * Kaissa has not confirmed, with the same external_order_id every time, and
 * releases a payment hold that is about to lapse rather than carrying it.
 *
 *   curl -X POST -H "Authorization: Bearer $KAISSA_JOBS_SECRET" \
 *        http://localhost:3000/api/jobs/kaissa/retry-orders
 *
 * scripts/kaissa-worker.mjs calls it every 60 seconds.
 */

import { retryPendingOrders } from "@/lib/kaissa/order-sync";

import { runJob } from "../job-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return runJob(request, "retry-orders", async () => {
    const report = await retryPendingOrders();
    return { ...report };
  });
}
