/**
 * GET  /api/pos/v1/orders  — pull orders with lines and discounts
 * POST /api/pos/v1/orders  — counter sales and status transitions
 *                            (Idempotency-Key required)
 *
 * Orders originate on both sides. A web order is created here and pushed
 * through the outbox; a counter sale is created at the till and arrives here.
 * After that, status moves either way.
 *
 * Two things this endpoint will not do:
 *
 *   1. **Recompute money on an existing order from a pull.** If the POS sends
 *      totals that differ from ours, the order is flagged `conflict` and
 *      nothing is changed. A silent overwrite of an invoice a customer has
 *      already been emailed is not a sync, it is a discrepancy nobody sees.
 *   2. **Move stock for a counter sale.** The till already decremented its
 *      own inventory. On-hand arrives separately through `POST /inventory` or
 *      an `inventory.updated` webhook.
 *
 * `unitCostCents` appears on lines only when the key carries `catalog:cost`.
 */

import { z } from "zod";

import {
  authenticate,
  newRequestId,
  parseBody,
  parseListQuery,
  posError,
  posJson,
  posUnsupportedMethods,
  readRawBody,
} from "@/lib/pos/http";
import { runIdempotent } from "@/lib/pos/idempotency";
import { applyOrderUpserts } from "@/lib/pos/ingest";
import { listPosOrders } from "@/lib/pos/repository";
import { PosOrderUpsertSchema } from "@/lib/pos/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Next would answer these with 405, or 204 for OPTIONS, and so admit the
// route exists. While the inbound API is off they answer 404 like the rest.
const unsupported = posUnsupportedMethods(["GET", "POST"]);
export const PUT = unsupported.notAllowed;
export const PATCH = unsupported.notAllowed;
export const DELETE = unsupported.notAllowed;
export const OPTIONS = unsupported.options;

/** Smaller than the other batches: an order body is an order of magnitude larger. */
const MAX_BATCH = 50;

const FilterSchema = z.object({
  status: z
    .enum(["pending", "paid", "scheduled", "in_service", "fulfilled", "cancelled", "refunded"])
    .optional(),
  reference: z.string().min(1).max(40).optional(),
  channel: z.enum(["web", "pos", "all"]).optional(),
  placedSince: z.union([z.iso.datetime({ offset: true }), z.coerce.number().int().min(0)]).optional(),
});

const PushBodySchema = z
  .union([
    z.array(PosOrderUpsertSchema).min(1).max(MAX_BATCH),
    z.object({ orders: z.array(PosOrderUpsertSchema).min(1).max(MAX_BATCH) }),
  ])
  .transform((value) => (Array.isArray(value) ? value : value.orders));

export async function GET(request: Request): Promise<Response> {
  const requestId = newRequestId();
  const auth = authenticate(request, ["orders:read"], requestId);
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const page = parseListQuery(url, requestId);
  if (!page.ok) return page.response;

  const filters = FilterSchema.safeParse({
    status: url.searchParams.get("status") ?? undefined,
    reference: url.searchParams.get("reference") ?? undefined,
    channel: url.searchParams.get("channel") ?? undefined,
    placedSince: url.searchParams.get("placedSince") ?? undefined,
  });
  if (!filters.success) {
    return posError("invalid_request", "Invalid filter parameters.", {
      requestId,
      details: filters.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    });
  }

  const placedSince = filters.data.placedSince;

  try {
    const result = listPosOrders(
      {
        limit: page.query.limit,
        cursor: page.query.cursor,
        updatedSince: page.query.updatedSince,
        status: filters.data.status,
        reference: filters.data.reference,
        channel: filters.data.channel,
        placedSince:
          placedSince == null
            ? null
            : typeof placedSince === "number"
              ? placedSince
              : Date.parse(placedSince),
      },
      { includeCost: auth.auth.has("catalog:cost") },
    );

    return posJson(
      {
        data: result.data,
        page: {
          limit: page.query.limit,
          count: result.data.length,
          hasMore: result.hasMore,
          nextCursor: result.nextCursor,
        },
        requestId,
      },
      { requestId },
    );
  } catch (error) {
    console.error("[pos] orders pull failed", error);
    return posError("internal_error", "Could not read orders.", { requestId });
  }
}

export async function POST(request: Request): Promise<Response> {
  const requestId = newRequestId();
  const auth = authenticate(request, ["orders:write"], requestId);
  if (!auth.ok) return auth.response;

  const raw = await readRawBody(request, requestId);
  if (!raw.ok) return raw.response;

  const parsed = parseBody(raw.raw, PushBodySchema, requestId);
  if (!parsed.ok) return parsed.response;

  const now = new Date();

  try {
    return await runIdempotent({
      scope: "orders",
      keyHeader: request.headers.get("idempotency-key"),
      required: true,
      raw: raw.raw,
      requestId,
      now,
      handler: () => {
        const results = applyOrderUpserts(parsed.data, {
          now,
          source: "api",
          actor: "pos-api-key",
          ip: request.headers.get("x-forwarded-for"),
        });

        const rejected = results.filter((r) => r.status === "rejected").length;
        const conflicts = results.filter((r) => r.status === "conflict").length;

        return {
          // A batch where nothing landed is a failed request, not a 200 with
          // sad news buried in the body; a mixed batch is a 200 and the
          // caller reads `results`.
          status: rejected === results.length && rejected > 0 ? 422 : 200,
          body: {
            results,
            summary: {
              received: parsed.data.length,
              created: results.filter((r) => r.status === "created").length,
              updated: results.filter((r) => r.status === "updated").length,
              unchanged: results.filter((r) => r.status === "unchanged").length,
              stale: results.filter((r) => r.status === "stale").length,
              conflicts,
              rejected,
            },
            requestId,
          },
        };
      },
    });
  } catch (error) {
    console.error("[pos] orders push failed", error);
    return posError("internal_error", "Could not apply the order push.", { requestId });
  }
}
