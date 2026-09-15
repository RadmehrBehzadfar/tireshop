/**
 * Fahrenheit Tire — the HTTP plumbing behind /api/pos/v1.
 *
 * Authentication, the single error envelope, body reading, cursor
 * pagination and webhook signature verification. Every route handler in
 * `src/app/api/pos/v1/**` is built out of these so that "how do we say no" is
 * decided once rather than six times.
 *
 * **This surface is off by default.** The shop's POS is Kaissa, which is a
 * pull API: Kaissa never calls this website, and nothing in the Kaissa
 * integration uses these routes. They stay in the repository for a future POS
 * that does push, and they answer 404 — not 401, not 503 — until POS_API_KEY
 * is explicitly set to a value of the operator's own. Webhooks additionally
 * need POS_WEBHOOK_SECRET. A closed API should not advertise that it exists.
 *
 * Security posture, stated plainly:
 *   - Bearer keys are compared with `crypto.timingSafeEqual` over SHA-256
 *     digests, so neither the value nor the length of the real key leaks
 *     through response timing.
 *   - Webhook signatures are HMAC-SHA256 over `timestamp + "." + rawBody`,
 *     also compared timing-safely, inside a five-minute window. Signing the
 *     timestamp is what makes the window meaningful: an attacker cannot move
 *     a captured body forward in time without invalidating the signature.
 *   - The two values this repository once published as development defaults
 *     open nothing, in any NODE_ENV. Setting one is the same as setting
 *     nothing, and it is reported as a fault.
 */

import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import { z, type ZodType } from "zod";

import {
  DEFAULT_POS_SCOPES,
  POS_SCOPES,
  type PosErrorBody,
  type PosErrorCode,
  type PosScope,
} from "./types";

/* ────────────────────────────────────────────────────────────────────────────
   The retired development defaults

   These two strings were printed in this repository's README and .env.example.
   They are therefore public, and they are treated as if the variable were
   unset — in every environment, not only production. They are module-private
   on purpose: nothing should be able to import a credential that opens a door.
   ──────────────────────────────────────────────────────────────────────────*/

const RETIRED_POS_API_KEY = "dev-pos-key-change-me";
const RETIRED_POS_WEBHOOK_SECRET = "dev-webhook-secret-change-me";

/** A configured secret, or null when it is missing, blank or the published default. */
function realSecret(name: "POS_API_KEY" | "POS_WEBHOOK_SECRET", retired: string): string | null {
  const value = (process.env[name] ?? "").trim();
  if (value === "" || value === retired) return null;
  return value;
}

/** Signed payloads older than this are refused. Five minutes, like everyone else's. */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

/** 1 MiB. An order batch of 50 is roughly 60 KB, so this is generous. */
export const MAX_BODY_BYTES = 1_048_576;

/* ────────────────────────────────────────────────────────────────────────────
   Responses
   ──────────────────────────────────────────────────────────────────────────*/

export function newRequestId(): string {
  return randomUUID();
}

const STATUS_FOR_CODE: Record<PosErrorCode, number> = {
  unauthorized: 401,
  forbidden_scope: 403,
  pos_not_configured: 503,
  invalid_request: 400,
  invalid_signature: 401,
  not_found: 404,
  conflict: 409,
  totals_mismatch: 422,
  idempotency_key_required: 400,
  idempotency_key_reuse: 409,
  request_in_progress: 409,
  unsupported_media_type: 415,
  payload_too_large: 413,
  internal_error: 500,
};

function baseHeaders(requestId: string): Record<string, string> {
  return {
    "content-type": "application/json; charset=utf-8",
    "x-request-id": requestId,
    // Integration payloads carry customer names and order money. Nothing in
    // this API is ever a cacheable public resource.
    "cache-control": "no-store",
  };
}

export function posJson(
  body: unknown,
  options: { requestId: string; status?: number; headers?: Record<string, string> },
): Response {
  return new Response(JSON.stringify(body), {
    status: options.status ?? 200,
    headers: { ...baseHeaders(options.requestId), ...options.headers },
  });
}

export function posError(
  code: PosErrorCode,
  message: string,
  options: {
    requestId: string;
    details?: { path: string; message: string }[];
    status?: number;
    headers?: Record<string, string>;
  },
): Response {
  const body: PosErrorBody = {
    error: {
      code,
      message,
      ...(options.details && options.details.length > 0 ? { details: options.details } : {}),
      requestId: options.requestId,
    },
  };
  const status = options.status ?? STATUS_FOR_CODE[code];
  const headers = { ...baseHeaders(options.requestId), ...options.headers };
  if (code === "unauthorized") headers["www-authenticate"] = 'Bearer realm="fahrenheit-pos"';
  return new Response(JSON.stringify(body), { status, headers });
}

/**
 * What a route that is switched off answers: the same bare 404 Next gives for
 * a path that was never built. No request id, no `WWW-Authenticate`, no error
 * envelope — anything richer would confirm the route exists and invite someone
 * to start guessing keys against it.
 */
export function posNotFound(): Response {
  return new Response("Not Found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

/**
 * Handlers for the methods a route does not implement.
 *
 * Next answers an undeclared method with 405, and OPTIONS with 204 plus an
 * `Allow` header — both of which say "this route exists". While the surface is
 * closed they answer 404 like everything else; once it is open they behave
 * normally, because then the 405 is genuinely useful to whoever is integrating.
 *
 * `enabled` defaults to the API-key switch; the webhook route passes its own.
 */
export function posUnsupportedMethods(
  implemented: string[],
  enabled: () => boolean = inboundPosApiEnabled,
): { notAllowed: () => Response; options: () => Response } {
  const allowed = [...implemented];
  if (allowed.includes("GET") && !allowed.includes("HEAD")) allowed.push("HEAD");
  if (!allowed.includes("OPTIONS")) allowed.push("OPTIONS");
  const allow = allowed.join(", ");

  return {
    notAllowed: () =>
      enabled()
        ? new Response("Method Not Allowed", {
            status: 405,
            headers: {
              allow,
              "content-type": "text/plain; charset=utf-8",
              "cache-control": "no-store",
            },
          })
        : posNotFound(),
    options: () =>
      enabled()
        ? new Response(null, { status: 204, headers: { allow, "cache-control": "no-store" } })
        : posNotFound(),
  };
}

/* ────────────────────────────────────────────────────────────────────────────
   API keys
   ──────────────────────────────────────────────────────────────────────────*/

export interface PosKeyState {
  /** True only for a key the operator chose. The published default is not one. */
  configured: boolean;
  scopes: PosScope[];
  /** Non-null when something is set but wrong. Simply being off is not a fault. */
  problem: string | null;
}

function parseScopes(raw: string | undefined): PosScope[] {
  if (!raw || raw.trim() === "") return [...DEFAULT_POS_SCOPES];
  if (raw.trim() === "*") return [...POS_SCOPES];
  const known = new Set<string>(POS_SCOPES);
  return raw
    .split(",")
    .map((scope) => scope.trim())
    .filter((scope) => known.has(scope)) as PosScope[];
}

/** What the key configuration currently is. Rendered on /admin/integrations. */
export function posKeyState(): PosKeyState {
  const scopes = parseScopes(process.env.POS_API_KEY_SCOPES);
  const key = realSecret("POS_API_KEY", RETIRED_POS_API_KEY);

  if (key !== null) return { configured: true, scopes, problem: null };

  // Set to the published default: worth saying out loud, because whoever set
  // it believes the API is open and it is not. The value is never repeated.
  if ((process.env.POS_API_KEY ?? "").trim() === RETIRED_POS_API_KEY) {
    return {
      configured: false,
      scopes,
      problem:
        "POS_API_KEY is this repository's old development default, which is published and opens nothing. Set a key of your own or remove the variable.",
    };
  }

  // Unset is the intended state. The inbound API is not part of the Kaissa
  // integration, so being off is not a fault to report.
  return { configured: false, scopes, problem: null };
}

/** True when /api/pos/v1 answers at all. */
export function inboundPosApiEnabled(): boolean {
  return realSecret("POS_API_KEY", RETIRED_POS_API_KEY) !== null;
}

/** Webhooks need the API switched on *and* a signing secret of their own. */
export function inboundPosWebhooksEnabled(): boolean {
  return (
    inboundPosApiEnabled() &&
    realSecret("POS_WEBHOOK_SECRET", RETIRED_POS_WEBHOOK_SECRET) !== null
  );
}

/** Constant-time comparison that also hides the length of the real key. */
function secretsMatch(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

export interface PosAuth {
  scopes: PosScope[];
  has(scope: PosScope): boolean;
}

export type AuthOutcome = { ok: true; auth: PosAuth } | { ok: false; response: Response };

/**
 * Authenticate a request and check its scopes.
 *
 * With no key set the route is not open, and the answer is the bare 404 of a
 * path that does not exist. Only once a key is configured does this behave
 * like an API: 401 for a wrong key, 403 for a missing scope. Beyond that it
 * always reads the Authorization header and always runs the comparison, so a
 * request without a header and a request with a wrong key cost the same.
 */
export function authenticate(
  request: Request,
  requiredScopes: PosScope[],
  requestId: string,
): AuthOutcome {
  const expected = realSecret("POS_API_KEY", RETIRED_POS_API_KEY);
  if (expected === null) return { ok: false, response: posNotFound() };

  const state = posKeyState();
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const presented = match ? match[1].trim() : "";

  if (!secretsMatch(presented, expected) || presented === "") {
    return {
      ok: false,
      response: posError(
        "unauthorized",
        "Send a valid API key as `Authorization: Bearer <POS_API_KEY>`.",
        { requestId },
      ),
    };
  }

  const scopes = state.scopes;
  const missing = requiredScopes.filter((scope) => !scopes.includes(scope));
  if (missing.length > 0) {
    return {
      ok: false,
      response: posError(
        "forbidden_scope",
        `This key is missing the ${missing.join(", ")} scope${missing.length > 1 ? "s" : ""}. Grant it in POS_API_KEY_SCOPES.`,
        { requestId },
      ),
    };
  }

  return {
    ok: true,
    auth: {
      scopes,
      has: (scope) => scopes.includes(scope),
    },
  };
}

/* ────────────────────────────────────────────────────────────────────────────
   Bodies
   ──────────────────────────────────────────────────────────────────────────*/

export type RawBodyOutcome = { ok: true; raw: string } | { ok: false; response: Response };

/**
 * Read the body as text. The raw string — not the parsed object — is what
 * gets hashed for idempotency and signed for webhooks, so it has to be kept
 * byte-for-byte rather than re-serialised.
 */
export async function readRawBody(
  request: Request,
  requestId: string,
  options: { maxBytes?: number; requireJson?: boolean } = {},
): Promise<RawBodyOutcome> {
  const maxBytes = options.maxBytes ?? MAX_BODY_BYTES;

  if (options.requireJson !== false) {
    const contentType = request.headers.get("content-type") ?? "";
    if (contentType !== "" && !contentType.toLowerCase().includes("application/json")) {
      return {
        ok: false,
        response: posError("unsupported_media_type", "Send `Content-Type: application/json`.", {
          requestId,
        }),
      };
    }
  }

  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    return {
      ok: false,
      response: posError("payload_too_large", `Body exceeds ${maxBytes} bytes.`, { requestId }),
    };
  }

  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return {
      ok: false,
      response: posError("invalid_request", "Could not read the request body.", { requestId }),
    };
  }

  if (Buffer.byteLength(raw, "utf8") > maxBytes) {
    return {
      ok: false,
      response: posError("payload_too_large", `Body exceeds ${maxBytes} bytes.`, { requestId }),
    };
  }

  return { ok: true, raw };
}

/** Flatten a zod error into the `details` array of the error envelope. */
export function zodDetails(error: z.ZodError): { path: string; message: string }[] {
  return error.issues.map((issue) => ({
    path: issue.path.length > 0 ? issue.path.join(".") : "(root)",
    message: issue.message,
  }));
}

export type ParseOutcome<T> = { ok: true; data: T } | { ok: false; response: Response };

/** Parse a raw JSON body against a schema, returning the standard 400 on failure. */
export function parseBody<T>(raw: string, schema: ZodType<T>, requestId: string): ParseOutcome<T> {
  let json: unknown;
  try {
    json = raw.trim() === "" ? {} : JSON.parse(raw);
  } catch {
    return {
      ok: false,
      response: posError("invalid_request", "Body is not valid JSON.", { requestId }),
    };
  }

  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    return {
      ok: false,
      response: posError("invalid_request", "The request body failed validation.", {
        requestId,
        details: zodDetails(parsed.error),
      }),
    };
  }

  return { ok: true, data: parsed.data };
}

/* ────────────────────────────────────────────────────────────────────────────
   Cursor pagination

   Keyset, not offset: `(updated_at, id)` strictly greater than the cursor.
   Offset pagination over a table that is being written to during the walk
   skips and repeats rows, which for an incremental POS pull means silently
   missing a price change.
   ──────────────────────────────────────────────────────────────────────────*/

export interface PosCursor {
  /** `updated_at` in unix ms of the last row on the previous page. */
  u: number;
  /** Its id, breaking ties within the same millisecond. */
  i: number;
}

const CursorSchema = z.object({
  u: z.number().int().min(0),
  i: z.number().int().min(0),
});

export function encodeCursor(cursor: PosCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeCursor(value: string): PosCursor | null {
  try {
    const parsed = CursorSchema.safeParse(
      JSON.parse(Buffer.from(value, "base64url").toString("utf8")),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 200;

const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
  cursor: z.string().min(1).max(512).optional(),
  /** ISO-8601 or unix ms. Records changed strictly after this are returned. */
  updatedSince: z
    .union([z.iso.datetime({ offset: true }), z.coerce.number().int().min(0)])
    .optional(),
});

export interface ListQuery {
  limit: number;
  cursor: PosCursor | null;
  updatedSince: number | null;
}

export type ListQueryOutcome = { ok: true; query: ListQuery } | { ok: false; response: Response };

export function parseListQuery(url: URL, requestId: string): ListQueryOutcome {
  const raw: Record<string, string> = {};
  for (const key of ["limit", "cursor", "updatedSince"]) {
    const value = url.searchParams.get(key);
    if (value !== null && value !== "") raw[key] = value;
  }

  const parsed = ListQuerySchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      response: posError("invalid_request", "Invalid pagination parameters.", {
        requestId,
        details: zodDetails(parsed.error),
      }),
    };
  }

  let cursor: PosCursor | null = null;
  if (parsed.data.cursor) {
    cursor = decodeCursor(parsed.data.cursor);
    if (cursor === null) {
      return {
        ok: false,
        response: posError(
          "invalid_request",
          "`cursor` is not a cursor this API issued. Pass back the `page.nextCursor` value verbatim.",
          { requestId },
        ),
      };
    }
  }

  const since = parsed.data.updatedSince;
  return {
    ok: true,
    query: {
      limit: parsed.data.limit,
      cursor,
      updatedSince: since == null ? null : typeof since === "number" ? since : Date.parse(since),
    },
  };
}

/* ────────────────────────────────────────────────────────────────────────────
   Webhook signatures
   ──────────────────────────────────────────────────────────────────────────*/

export interface WebhookSecretState {
  configured: boolean;
  problem: string | null;
}

export function webhookSecretState(): WebhookSecretState {
  if (realSecret("POS_WEBHOOK_SECRET", RETIRED_POS_WEBHOOK_SECRET) !== null) {
    return { configured: true, problem: null };
  }
  if ((process.env.POS_WEBHOOK_SECRET ?? "").trim() === RETIRED_POS_WEBHOOK_SECRET) {
    return {
      configured: false,
      problem:
        "POS_WEBHOOK_SECRET is this repository's old development default, which is published and verifies nothing. Set a secret of your own or remove the variable.",
    };
  }
  return { configured: false, problem: null };
}

/**
 * Pull the hex digest out of the signature header.
 *
 * Two forms are accepted, because POS vendors are split between them:
 *   X-Pos-Signature: sha256=<hex>
 *   X-Pos-Signature: t=<unix>,v1=<hex>
 * In the second form the `t` is used as the timestamp when no separate
 * timestamp header was sent.
 */
export function parseSignatureHeader(header: string): { signature: string | null; timestamp: string | null } {
  const trimmed = header.trim();
  if (trimmed === "") return { signature: null, timestamp: null };

  if (trimmed.includes("=") && trimmed.includes(",")) {
    let signature: string | null = null;
    let timestamp: string | null = null;
    for (const part of trimmed.split(",")) {
      const [key, ...rest] = part.split("=");
      const value = rest.join("=").trim();
      if (key.trim() === "v1") signature = value;
      if (key.trim() === "t") timestamp = value;
    }
    return { signature, timestamp };
  }

  const withoutPrefix = trimmed.replace(/^sha256=/i, "");
  return { signature: withoutPrefix, timestamp: null };
}

export type SignatureFailure =
  | "not_configured"
  | "missing_signature"
  | "missing_timestamp"
  | "bad_timestamp"
  | "stale_timestamp"
  | "mismatch";

export type SignatureOutcome =
  | { ok: true; timestampMs: number }
  | { ok: false; reason: SignatureFailure; message: string };

/**
 * Verify `HMAC-SHA256(secret, "<timestamp>.<rawBody>")`.
 *
 * The timestamp is inside the signed string, so an intercepted body cannot be
 * replayed after the window closes — moving the timestamp forward breaks the
 * signature. The route additionally records the delivery id, so a replay
 * *inside* the window is rejected too.
 */
export function verifyWebhookSignature(input: {
  raw: string;
  signatureHeader: string | null;
  timestampHeader: string | null;
  nowMs: number;
  toleranceSeconds?: number;
}): SignatureOutcome {
  // No secret means no verification, in every environment. There is no
  // fallback secret to fall back to.
  const secret = realSecret("POS_WEBHOOK_SECRET", RETIRED_POS_WEBHOOK_SECRET);
  if (secret === null) {
    return {
      ok: false,
      reason: "not_configured",
      message:
        webhookSecretState().problem ??
        "POS_WEBHOOK_SECRET is unset. Inbound webhooks are refused until it is set.",
    };
  }

  const parsedHeader = parseSignatureHeader(input.signatureHeader ?? "");
  const signature = parsedHeader.signature;
  if (!signature) {
    return {
      ok: false,
      reason: "missing_signature",
      message: "Missing `X-Pos-Signature`. Send `sha256=<hex>` or `t=<unix>,v1=<hex>`.",
    };
  }

  const timestampRaw = input.timestampHeader?.trim() || parsedHeader.timestamp;
  if (!timestampRaw) {
    return {
      ok: false,
      reason: "missing_timestamp",
      message: "Missing `X-Pos-Timestamp` (unix seconds).",
    };
  }

  const timestampNumber = Number(timestampRaw);
  if (!Number.isFinite(timestampNumber) || timestampNumber <= 0) {
    return { ok: false, reason: "bad_timestamp", message: "`X-Pos-Timestamp` is not a number." };
  }

  // Accept seconds or milliseconds: anything past 1e11 cannot be seconds
  // without being the year 5138.
  const timestampMs = timestampNumber > 1e11 ? timestampNumber : timestampNumber * 1000;
  const tolerance = (input.toleranceSeconds ?? WEBHOOK_TOLERANCE_SECONDS) * 1000;
  if (Math.abs(input.nowMs - timestampMs) > tolerance) {
    return {
      ok: false,
      reason: "stale_timestamp",
      message: `Timestamp is outside the ${(tolerance / 1000) | 0}s tolerance window.`,
    };
  }

  const expected = createHmac("sha256", secret)
    .update(`${timestampRaw}.${input.raw}`, "utf8")
    .digest("hex");

  // Digest the two hex strings before comparing so a wrong-length signature
  // cannot be distinguished from a wrong-value one.
  if (!secretsMatch(signature.toLowerCase(), expected)) {
    return { ok: false, reason: "mismatch", message: "Signature does not match the request body." };
  }

  return { ok: true, timestampMs };
}

/** Build a signature the same way a POS would. Used by the docs and tests. */
export function signWebhookPayload(raw: string, timestampSeconds: number, secret: string): string {
  return createHmac("sha256", secret).update(`${timestampSeconds}.${raw}`, "utf8").digest("hex");
}

/** SHA-256 of a request body, for idempotency-key reuse detection. */
export function hashBody(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}
