/**
 * POST /api/pos/v1/webhooks — signed events pushed at us by the POS.
 *
 * Authentication here is a signature, not a bearer key: a POS delivering a
 * webhook has our shared secret, not our API key, and giving it one would
 * mean handing a write-capable credential to every retry queue between here
 * and the till.
 *
 *   signature = HMAC-SHA256(POS_WEBHOOK_SECRET, "<timestamp>.<raw body>")
 *   headers   = X-Pos-Signature: sha256=<hex>   (or  t=<unix>,v1=<hex>)
 *               X-Pos-Timestamp: <unix seconds>
 *
 * Two layers stop a replay. The timestamp is *inside* the signed string, so a
 * captured body cannot be moved forward past the five-minute window without
 * breaking the signature; and the delivery id is remembered for an hour, so
 * it cannot be replayed inside the window either.
 *
 * Unrecognised event types are acknowledged with 202 and ignored. Returning
 * 4xx would make most POS systems retry a delivery that can never succeed,
 * and eventually disable the endpoint.
 */

import { z } from "zod";

import {
  inboundPosWebhooksEnabled,
  newRequestId,
  posError,
  posJson,
  posNotFound,
  posUnsupportedMethods,
  readRawBody,
  verifyWebhookSignature,
} from "@/lib/pos/http";
import { rememberWebhookDelivery } from "@/lib/pos/idempotency";
import {
  applyCustomerUpserts,
  applyInventoryAdjustments,
  applyOrderUpserts,
  applyProductUpserts,
  type IngestContext,
} from "@/lib/pos/ingest";
import { recordSyncLog } from "@/lib/pos/outbox";
import {
  PosCustomerUpsertSchema,
  PosInventoryAdjustmentSchema,
  PosOrderUpsertSchema,
  PosProductUpsertSchema,
  PosWebhookEnvelopeSchema,
} from "@/lib/pos/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Off unless POS_API_KEY and POS_WEBHOOK_SECRET are both set. Every other
// method answers 404 while it is off, rather than Next's 405.
const unsupported = posUnsupportedMethods(["POST"], inboundPosWebhooksEnabled);
export const GET = unsupported.notAllowed;
export const HEAD = unsupported.notAllowed;
export const PUT = unsupported.notAllowed;
export const PATCH = unsupported.notAllowed;
export const DELETE = unsupported.notAllowed;
export const OPTIONS = unsupported.options;

/**
 * A webhook's `data` may be one record or several, and vendors disagree about
 * whether to wrap the list. All three shapes are accepted and normalised.
 */
const InventoryPayload = z
  .union([
    PosInventoryAdjustmentSchema,
    z.array(PosInventoryAdjustmentSchema).min(1).max(200),
    z.object({ adjustments: z.array(PosInventoryAdjustmentSchema).min(1).max(200) }),
  ])
  .transform((value) =>
    Array.isArray(value) ? value : "adjustments" in value ? value.adjustments : [value],
  );

const ProductPayload = z
  .union([
    PosProductUpsertSchema,
    z.array(PosProductUpsertSchema).min(1).max(200),
    z.object({ products: z.array(PosProductUpsertSchema).min(1).max(200) }),
  ])
  .transform((value) =>
    Array.isArray(value) ? value : "products" in value ? value.products : [value],
  );

const OrderPayload = z
  .union([
    PosOrderUpsertSchema,
    z.array(PosOrderUpsertSchema).min(1).max(50),
    z.object({ orders: z.array(PosOrderUpsertSchema).min(1).max(50) }),
  ])
  .transform((value) =>
    Array.isArray(value) ? value : "orders" in value ? value.orders : [value],
  );

const CustomerPayload = z
  .union([
    PosCustomerUpsertSchema,
    z.array(PosCustomerUpsertSchema).min(1).max(200),
    z.object({ customers: z.array(PosCustomerUpsertSchema).min(1).max(200) }),
  ])
  .transform((value) =>
    Array.isArray(value) ? value : "customers" in value ? value.customers : [value],
  );

function badPayload(
  requestId: string,
  type: string,
  error: z.ZodError,
  deliveryId: string,
): Response {
  recordSyncLog({
    direction: "pull",
    entity: "webhook",
    entityId: null,
    operation: type,
    status: "error",
    message: `Webhook ${type} (${deliveryId}) failed validation.`,
    payload: { issues: error.issues },
  });
  return posError("invalid_request", `The \`data\` for ${type} failed validation.`, {
    requestId,
    details: error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    })),
  });
}

export async function POST(request: Request): Promise<Response> {
  // Closed before the body is read or anything is logged.
  if (!inboundPosWebhooksEnabled()) return posNotFound();

  const requestId = newRequestId();
  const now = new Date();

  const raw = await readRawBody(request, requestId);
  if (!raw.ok) return raw.response;

  const verified = verifyWebhookSignature({
    raw: raw.raw,
    signatureHeader: request.headers.get("x-pos-signature"),
    timestampHeader: request.headers.get("x-pos-timestamp"),
    nowMs: now.getTime(),
  });

  if (!verified.ok) {
    const code = verified.reason === "not_configured" ? "pos_not_configured" : "invalid_signature";
    recordSyncLog({
      direction: "pull",
      entity: "webhook",
      entityId: null,
      operation: "webhook",
      status: "error",
      message: `Rejected webhook: ${verified.reason} — ${verified.message}`,
      occurredAt: now,
    });
    return posError(code, verified.message, { requestId });
  }

  let json: unknown;
  try {
    json = JSON.parse(raw.raw);
  } catch {
    return posError("invalid_request", "Body is not valid JSON.", { requestId });
  }

  const envelope = PosWebhookEnvelopeSchema.safeParse(json);
  if (!envelope.success) {
    return posError(
      "invalid_request",
      "A webhook body needs `id` and `type` alongside its `data`.",
      {
        requestId,
        details: envelope.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
    );
  }

  const { id: deliveryId, type } = envelope.data;

  if (!rememberWebhookDelivery(deliveryId, now.getTime())) {
    // Already processed. Acknowledging is correct: the POS is retrying
    // because it did not see our first 200, not because anything is wrong.
    return posJson(
      { received: true, delivery: deliveryId, type, handled: false, reason: "duplicate_delivery", requestId },
      { requestId },
    );
  }

  const ctx: IngestContext = {
    now,
    source: "webhook",
    actor: `${type}:${deliveryId}`,
    ip: request.headers.get("x-forwarded-for"),
  };

  try {
    switch (type) {
      case "ping": {
        recordSyncLog({
          direction: "pull",
          entity: "webhook",
          entityId: null,
          operation: "ping",
          status: "ok",
          message: `Signed ping accepted (${deliveryId}).`,
          occurredAt: now,
        });
        return posJson(
          { received: true, delivery: deliveryId, type, handled: true, requestId },
          { requestId },
        );
      }

      case "inventory.updated": {
        const parsed = InventoryPayload.safeParse(envelope.data.data);
        if (!parsed.success) return badPayload(requestId, type, parsed.error, deliveryId);
        const results = applyInventoryAdjustments(parsed.data, ctx);
        return posJson(
          { received: true, delivery: deliveryId, type, handled: true, results, requestId },
          { requestId },
        );
      }

      case "product.updated": {
        const parsed = ProductPayload.safeParse(envelope.data.data);
        if (!parsed.success) return badPayload(requestId, type, parsed.error, deliveryId);
        const results = applyProductUpserts(parsed.data, ctx);
        return posJson(
          { received: true, delivery: deliveryId, type, handled: true, results, requestId },
          { requestId },
        );
      }

      case "order.updated": {
        const parsed = OrderPayload.safeParse(envelope.data.data);
        if (!parsed.success) return badPayload(requestId, type, parsed.error, deliveryId);
        const results = applyOrderUpserts(parsed.data, ctx);
        return posJson(
          { received: true, delivery: deliveryId, type, handled: true, results, requestId },
          { requestId },
        );
      }

      case "customer.updated": {
        const parsed = CustomerPayload.safeParse(envelope.data.data);
        if (!parsed.success) return badPayload(requestId, type, parsed.error, deliveryId);
        const results = applyCustomerUpserts(parsed.data, ctx);
        return posJson(
          { received: true, delivery: deliveryId, type, handled: true, results, requestId },
          { requestId },
        );
      }

      default: {
        recordSyncLog({
          direction: "pull",
          entity: "webhook",
          entityId: null,
          operation: type,
          status: "skipped",
          message: `Unhandled webhook type "${type}" (${deliveryId}). Acknowledged and ignored.`,
          occurredAt: now,
        });
        return posJson(
          {
            received: true,
            delivery: deliveryId,
            type,
            handled: false,
            reason: "unhandled_event_type",
            requestId,
          },
          { requestId, status: 202 },
        );
      }
    }
  } catch (error) {
    console.error(`[pos] webhook ${type} failed`, error);
    recordSyncLog({
      direction: "pull",
      entity: "webhook",
      entityId: null,
      operation: type,
      status: "error",
      message: error instanceof Error ? error.message : String(error),
      occurredAt: now,
    });
    // 500 rather than 200: the POS should retry this delivery.
    return posError("internal_error", `Could not process the ${type} event.`, { requestId });
  }
}
