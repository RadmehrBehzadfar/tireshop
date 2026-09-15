/**
 * GET  /api/pos/v1/customers  — pull customer records, cursor-paginated
 * POST /api/pos/v1/customers  — push customer identity from the counter
 *
 * The POS owns customer identity, because the counter is where walk-ins are
 * created. It does not own credentials: `password_hash` and `password_salt`
 * are not in the patch type at all, and a customer created here gets an
 * unusable random password until they set one themselves. Nothing that could
 * authenticate anyone crosses this boundary in either direction.
 *
 * Marketing consent is also not accepted from a POS. It was given on this
 * site, under this site's wording, and a till cannot grant it on a
 * customer's behalf.
 *
 * Staff and owner logins are excluded by default — a POS syncing "customers"
 * has no business pulling the shop's own accounts. Pass `role=all` if the
 * integration genuinely needs them.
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
import { applyCustomerUpserts } from "@/lib/pos/ingest";
import { listPosCustomers } from "@/lib/pos/repository";
import { PosCustomerUpsertSchema } from "@/lib/pos/types";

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
  role: z.enum(["customer", "staff", "owner", "all"]).optional(),
  email: z.string().min(3).max(200).optional(),
});

const PushBodySchema = z
  .union([
    z.array(PosCustomerUpsertSchema).min(1).max(MAX_BATCH),
    z.object({ customers: z.array(PosCustomerUpsertSchema).min(1).max(MAX_BATCH) }),
  ])
  .transform((value) => (Array.isArray(value) ? value : value.customers));

export async function GET(request: Request): Promise<Response> {
  const requestId = newRequestId();
  const auth = authenticate(request, ["customers:read"], requestId);
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const page = parseListQuery(url, requestId);
  if (!page.ok) return page.response;

  const filters = FilterSchema.safeParse({
    role: url.searchParams.get("role") ?? undefined,
    email: url.searchParams.get("email") ?? undefined,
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
    const result = listPosCustomers({
      limit: page.query.limit,
      cursor: page.query.cursor,
      updatedSince: page.query.updatedSince,
      role: filters.data.role,
      email: filters.data.email,
    });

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
    console.error("[pos] customers pull failed", error);
    return posError("internal_error", "Could not read customers.", { requestId });
  }
}

export async function POST(request: Request): Promise<Response> {
  const requestId = newRequestId();
  const auth = authenticate(request, ["customers:write"], requestId);
  if (!auth.ok) return auth.response;

  const raw = await readRawBody(request, requestId);
  if (!raw.ok) return raw.response;

  const parsed = parseBody(raw.raw, PushBodySchema, requestId);
  if (!parsed.ok) return parsed.response;

  const now = new Date();

  try {
    return await runIdempotent({
      scope: "customers",
      keyHeader: request.headers.get("idempotency-key"),
      required: false,
      raw: raw.raw,
      requestId,
      now,
      handler: () => {
        const results = applyCustomerUpserts(parsed.data, {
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
              created: results.filter((r) => r.status === "created").length,
              updated: results.filter((r) => r.status === "updated").length,
              unchanged: results.filter((r) => r.status === "unchanged").length,
              stale: results.filter((r) => r.status === "stale").length,
              rejected: results.filter((r) => r.status === "rejected").length,
            },
            requestId,
          },
        };
      },
    });
  } catch (error) {
    console.error("[pos] customers push failed", error);
    return posError("internal_error", "Could not apply the customer push.", { requestId });
  }
}
