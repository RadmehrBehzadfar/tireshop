/**
 * GET  /api/pos/v1/inventory  — on-hand levels, cursor-paginated
 * POST /api/pos/v1/inventory  — apply stock movements (Idempotency-Key required)
 *
 * The POS is authoritative for on-hand. That does not make it authoritative
 * for *our ledger*: every change it sends is appended to
 * `inventory_movements` with a running balance, and `products.stock` is only
 * ever written to that balance. There is no path in this file that assigns a
 * POS number straight into the stock column, because doing so would silently
 * throw away any web sale that happened between the count and the push.
 *
 * `Idempotency-Key` is mandatory here. A till that retries a dropped
 * `delta: -4` must not take eight tires off the shelf.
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
import { applyInventoryAdjustments } from "@/lib/pos/ingest";
import { listPosInventoryLevels } from "@/lib/pos/repository";
import { PosInventoryAdjustmentSchema } from "@/lib/pos/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Next would answer these with 405, or 204 for OPTIONS, and so admit the
// route exists. While the inbound API is off they answer 404 like the rest.
const unsupported = posUnsupportedMethods(["GET", "POST"]);
export const PUT = unsupported.notAllowed;
export const PATCH = unsupported.notAllowed;
export const DELETE = unsupported.notAllowed;
export const OPTIONS = unsupported.options;

const MAX_BATCH = 200;

const PushBodySchema = z
  .union([
    z.array(PosInventoryAdjustmentSchema).min(1).max(MAX_BATCH),
    z.object({ adjustments: z.array(PosInventoryAdjustmentSchema).min(1).max(MAX_BATCH) }),
  ])
  .transform((value) => (Array.isArray(value) ? value : value.adjustments));

export async function GET(request: Request): Promise<Response> {
  const requestId = newRequestId();
  const auth = authenticate(request, ["inventory:read"], requestId);
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const page = parseListQuery(url, requestId);
  if (!page.ok) return page.response;

  const sku = url.searchParams.get("sku") ?? undefined;
  const includeServices = url.searchParams.get("includeServices") === "1";

  try {
    const result = listPosInventoryLevels(
      {
        limit: page.query.limit,
        cursor: page.query.cursor,
        updatedSince: page.query.updatedSince,
        sku,
        includeServices,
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
    console.error("[pos] inventory pull failed", error);
    return posError("internal_error", "Could not read inventory levels.", { requestId });
  }
}

export async function POST(request: Request): Promise<Response> {
  const requestId = newRequestId();
  const auth = authenticate(request, ["inventory:write"], requestId);
  if (!auth.ok) return auth.response;

  const raw = await readRawBody(request, requestId);
  if (!raw.ok) return raw.response;

  const parsed = parseBody(raw.raw, PushBodySchema, requestId);
  if (!parsed.ok) return parsed.response;

  const now = new Date();

  try {
    return await runIdempotent({
      scope: "inventory",
      keyHeader: request.headers.get("idempotency-key"),
      required: true,
      raw: raw.raw,
      requestId,
      now,
      handler: () => {
        const results = applyInventoryAdjustments(parsed.data, {
          now,
          source: "api",
          actor: "pos-api-key",
          ip: request.headers.get("x-forwarded-for"),
        });

        return {
          status: 200,
          body: {
            results,
            summary: {
              received: parsed.data.length,
              applied: results.filter((r) => r.status === "applied").length,
              unchanged: results.filter((r) => r.status === "unchanged").length,
              unmatched: results.filter((r) => r.status === "unmatched").length,
              negative: results.filter((r) => r.warning != null).length,
            },
            requestId,
          },
        };
      },
    });
  } catch (error) {
    console.error("[pos] inventory push failed", error);
    return posError("internal_error", "Could not apply the inventory push.", { requestId });
  }
}
