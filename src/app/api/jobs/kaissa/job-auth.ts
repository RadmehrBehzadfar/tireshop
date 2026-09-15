import "server-only";

/**
 * The gate on /api/jobs/kaissa/*.
 *
 * These three endpoints run the background work of the Kaissa integration —
 * they resend orders, capture money and rewrite the catalogue — so they are
 * closed by default. They open only when Kaissa is switched on AND
 * KAISSA_JOBS_SECRET is set, and only for a caller that presents it.
 *
 * Not a route file: only route.ts is routable in the app directory, so this
 * module is shared code, not a fourth endpoint.
 */

import { createHash, timingSafeEqual } from "node:crypto";

import { isKaissaEnabled, shopSettings } from "@/lib/kaissa/config";

export type JobGate = { ok: true } | { ok: false; response: Response };

/** Always JSON, never cached, and never carrying anything secret. */
export function jobJson(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

/** Constant time, and over digests so the real secret's length does not leak either. */
function secretsMatch(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

/**
 * 503 when there is nothing to run or no secret to check against, 401 when the
 * bearer token is missing or wrong. The secret is never echoed, and the reply
 * says the same thing whether the header was absent or simply wrong.
 */
export function authorizeJob(request: Request): JobGate {
  if (!isKaissaEnabled()) {
    return {
      ok: false,
      response: jobJson(
        {
          ok: false,
          error: "kaissa_disabled",
          message:
            "Kaissa is not configured. Set KAISSA_STOREFRONT_URL and KAISSA_STOREFRONT_KEY to run the Kaissa jobs.",
        },
        503,
      ),
    };
  }

  const secret = shopSettings().jobsSecret;
  if (!secret) {
    return {
      ok: false,
      response: jobJson(
        {
          ok: false,
          error: "jobs_secret_unset",
          message: "KAISSA_JOBS_SECRET is not set, so the Kaissa job endpoints are switched off.",
        },
        503,
      ),
    };
  }

  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  // The comparison runs even with no header, so a missing token and a wrong
  // one cost the same.
  const presented = match ? match[1].trim() : "";
  if (!secretsMatch(presented, secret) || presented === "") {
    return {
      ok: false,
      response: jobJson(
        { ok: false, error: "unauthorized", message: "Send Authorization: Bearer <KAISSA_JOBS_SECRET>." },
        401,
      ),
    };
  }

  return { ok: true };
}

/** One shape for every job reply, so the worker can log counts without special cases. */
export async function runJob(
  request: Request,
  name: string,
  work: () => Promise<Record<string, unknown>>,
): Promise<Response> {
  const gate = authorizeJob(request);
  if (!gate.ok) return gate.response;

  const startedAt = Date.now();
  try {
    const result = await work();
    return jobJson({ ok: true, job: name, ms: Date.now() - startedAt, ...result });
  } catch (error) {
    // The message may carry a Kaissa requestId, which is safe; the client never
    // logs the key, and nothing here reads it.
    console.error(`[kaissa] job ${name} failed`, error);
    return jobJson(
      {
        ok: false,
        job: name,
        error: "job_failed",
        message: error instanceof Error ? error.message.slice(0, 300) : "The job failed.",
      },
      500,
    );
  }
}
