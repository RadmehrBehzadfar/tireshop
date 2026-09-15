/**
 * GET  /api/pos/v1/health          — is the boundary up, and what is queued
 * POST /api/pos/v1/health?drain=1  — run the outbox drain
 *
 * The drain lives on the health endpoint rather than on a route of its own
 * because there is no scheduler in this project. In production this is what a
 * cron entry or an uptime monitor calls every minute; in a demo it is what
 * an operator calls by hand. Either way, nothing runs on a
 * timer inside the app, and the queue is never drained by a side effect of
 * somebody loading a page.
 */

import { z } from "zod";

import { isDatabaseReady } from "@/db";
import { resolvePosAdapter } from "@/lib/pos/adapter";
import {
  authenticate,
  newRequestId,
  parseBody,
  posError,
  posJson,
  posKeyState,
  posUnsupportedMethods,
  readRawBody,
  webhookSecretState,
  WEBHOOK_TOLERANCE_SECONDS,
} from "@/lib/pos/http";
import { idempotencyStats } from "@/lib/pos/idempotency";
import {
  DEFAULT_DRAIN_LIMIT,
  MAX_DELIVERY_ATTEMPTS,
  MAX_DRAIN_LIMIT,
  drain,
  lastSyncAt,
  outboxSummary,
} from "@/lib/pos/outbox";
import { POS_API_VERSION } from "@/lib/pos/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Next would answer these with 405, or 204 for OPTIONS, and so admit the
// route exists. While the inbound API is off they answer 404 like the rest.
const unsupported = posUnsupportedMethods(["GET", "POST"]);
export const PUT = unsupported.notAllowed;
export const PATCH = unsupported.notAllowed;
export const DELETE = unsupported.notAllowed;
export const OPTIONS = unsupported.options;

const DrainBodySchema = z
  .object({
    drain: z.boolean().optional(),
    limit: z.number().int().min(1).max(MAX_DRAIN_LIMIT).optional(),
    workerId: z.string().min(1).max(80).optional(),
  })
  .optional()
  .default({});

async function snapshot(now: Date) {
  const resolution = resolvePosAdapter();
  const keys = posKeyState();
  const webhook = webhookSecretState();
  const summary = outboxSummary(now.getTime());
  const ready = isDatabaseReady();

  let adapterHealth;
  try {
    adapterHealth = await resolution.adapter.health();
  } catch (error) {
    adapterHealth = {
      ok: false,
      status: "unreachable" as const,
      message: error instanceof Error ? error.message : String(error),
      checkedAt: now.toISOString(),
    };
  }

  const problems = [resolution.problem, keys.problem, webhook.problem].filter(
    (problem): problem is string => problem != null,
  );

  return {
    service: "fahrenheit-tire",
    api: POS_API_VERSION,
    time: now.toISOString(),
    ok: ready && adapterHealth.ok && problems.length === 0,
    database: { ready },
    adapter: {
      id: resolution.adapter.id,
      label: resolution.adapter.label,
      requestedId: resolution.requestedId,
      registered: resolution.registeredIds,
      capabilities: resolution.adapter.capabilities,
      health: adapterHealth,
    },
    auth: {
      keyConfigured: keys.configured,
      scopes: keys.scopes,
    },
    webhooks: {
      secretConfigured: webhook.configured,
      toleranceSeconds: WEBHOOK_TOLERANCE_SECONDS,
      signedPayload: "<x-pos-timestamp>.<raw body>",
      algorithm: "HMAC-SHA256",
    },
    outbox: {
      depth: summary.depth,
      readyNow: summary.readyNow,
      oldestPendingAt: summary.oldestPendingAt
        ? new Date(summary.oldestPendingAt).toISOString()
        : null,
      lastSentAt: summary.lastSentAt ? new Date(summary.lastSentAt).toISOString() : null,
      lastError: summary.lastError
        ? { at: new Date(summary.lastError.at).toISOString(), message: summary.lastError.message }
        : null,
      maxAttempts: MAX_DELIVERY_ATTEMPTS,
    },
    idempotency: idempotencyStats(now.getTime()),
    lastSyncAt: (() => {
      const at = lastSyncAt();
      return at ? new Date(at).toISOString() : null;
    })(),
    problems,
  };
}

export async function GET(request: Request): Promise<Response> {
  const requestId = newRequestId();
  const auth = authenticate(request, [], requestId);
  if (!auth.ok) return auth.response;

  try {
    const body = await snapshot(new Date());
    return posJson({ ...body, requestId }, { requestId, status: body.ok ? 200 : 503 });
  } catch (error) {
    console.error("[pos] health check failed", error);
    return posError("internal_error", "Health check failed.", { requestId });
  }
}

export async function POST(request: Request): Promise<Response> {
  const requestId = newRequestId();
  const auth = authenticate(request, ["sync:drain"], requestId);
  if (!auth.ok) return auth.response;

  const url = new URL(request.url);
  const raw = await readRawBody(request, requestId, { requireJson: false });
  if (!raw.ok) return raw.response;

  const parsed = parseBody(raw.raw, DrainBodySchema, requestId);
  if (!parsed.ok) return parsed.response;

  const wantsDrain =
    url.searchParams.get("drain") === "1" ||
    url.searchParams.get("drain") === "true" ||
    parsed.data.drain === true;

  const now = new Date();

  if (!wantsDrain) {
    const body = await snapshot(now);
    return posJson(
      { ...body, drained: null, requestId, hint: "Add ?drain=1 to run the outbox." },
      { requestId },
    );
  }

  const limitParam = url.searchParams.get("limit");
  const limitFromQuery = limitParam != null ? Number(limitParam) : undefined;
  const limit =
    parsed.data.limit ??
    (Number.isFinite(limitFromQuery) ? limitFromQuery : undefined) ??
    DEFAULT_DRAIN_LIMIT;

  try {
    const report = await drain({
      limit,
      workerId: parsed.data.workerId ?? "api@pos/v1/health",
      now,
    });
    const body = await snapshot(new Date());
    return posJson({ ...body, drained: report, requestId }, { requestId });
  } catch (error) {
    console.error("[pos] drain failed", error);
    return posError(
      "internal_error",
      error instanceof Error ? error.message : "The drain failed.",
      { requestId },
    );
  }
}
