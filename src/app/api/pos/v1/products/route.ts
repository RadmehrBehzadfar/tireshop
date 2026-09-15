/**
 * GET  /api/pos/v1/products  — pull the catalogue, cursor-paginated
 * POST /api/pos/v1/products  — push POS-authoritative product fields
 *
 * The POS owns price and cost. The website owns which products exist and
 * everything a customer reads: slug, blurb, features, tread programme,
 * featured flag. A push that carries those fields has them dropped rather
 * than rejected, and a SKU we have never heard of comes back `unmatched`
 * rather than being invented — see docs/POS-INTEGRATION.md for the full
 * authority table.
 *
 * `costCents` is present in the response only when the key carries
 * `catalog:cost`.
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
import { applyProductUpserts } from "@/lib/pos/ingest";
import { listPosProducts } from "@/lib/pos/repository";
import { PosProductUpsertSchema } from "@/lib/pos/types";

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

const FilterSchema = z.object({
  kind: z.enum(["tire", "service"]).optional(),
  sku: z.string().min(1).max(64).optional(),
  active: z.enum(["true", "false"]).optional(),
});

const PushBodySchema = z
  .union([
    z.array(PosProductUpsertSchema).min(1).max(MAX_BATCH),
    z.object({ products: z.array(PosProductUpsertSchema).min(1).max(MAX_BATCH) }),
  ])
  .transform((value) => (Array.isArray(value) ? value : value.products));

export async function GET(request: Request): Promise<Response> {
  const requestId = newRequestId();
  const auth = authenticate(request, ["catalog:read"], requestId);
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const page = parseListQuery(url, requestId);
  if (!page.ok) return page.response;

  const filters = FilterSchema.safeParse({
    kind: url.searchParams.get("kind") ?? undefined,
    sku: url.searchParams.get("sku") ?? undefined,
    active: url.searchParams.get("active") ?? undefined,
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

  try {
    const result = listPosProducts(
      {
        limit: page.query.limit,
        cursor: page.query.cursor,
        updatedSince: page.query.updatedSince,
        kind: filters.data.kind,
        sku: filters.data.sku,
        active: filters.data.active == null ? undefined : filters.data.active === "true",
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
    console.error("[pos] products pull failed", error);
    return posError("internal_error", "Could not read the catalogue.", { requestId });
  }
}

export async function POST(request: Request): Promise<Response> {
  const requestId = newRequestId();
  const auth = authenticate(request, ["catalog:write"], requestId);
  if (!auth.ok) return auth.response;

  const raw = await readRawBody(request, requestId);
  if (!raw.ok) return raw.response;

  const parsed = parseBody(raw.raw, PushBodySchema, requestId);
  if (!parsed.ok) return parsed.response;

  const now = new Date();

  try {
    // An upsert is naturally idempotent, so the key is honoured but not
    // demanded — a POS that sends one gets exact replay, one that does not
    // still cannot double-apply a price.
    return await runIdempotent({
      scope: "products",
      keyHeader: request.headers.get("idempotency-key"),
      required: false,
      raw: raw.raw,
      requestId,
      now,
      handler: () => {
        const results = applyProductUpserts(parsed.data, {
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
              updated: results.filter((r) => r.status === "updated").length,
              unchanged: results.filter((r) => r.status === "unchanged").length,
              unmatched: results.filter((r) => r.status === "unmatched").length,
              stale: results.filter((r) => r.status === "stale").length,
            },
            requestId,
          },
        };
      },
    });
  } catch (error) {
    console.error("[pos] products push failed", error);
    return posError("internal_error", "Could not apply the product push.", { requestId });
  }
}
