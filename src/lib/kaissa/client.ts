import "server-only";

/**
 * Kaissa storefront API client: the section 6 reference client from
 * docs/KAISSA_STOREFRONT_INTEGRATION.md, typed against ./types.
 *
 * The connection is read from ./config on every call, never at import, so the
 * key lives in exactly one place and tests can change the environment.
 *
 * Differences from the reference, each deliberate:
 * - Only the six storefront routes can be called. There is no way to forward
 *   an arbitrary path, because the same key creates orders (hard rule 2).
 * - postOrder returns the HTTP status, so 201 (new) and 200 (replay) differ.
 * - A 2xx from POST /orders that cannot be read is retryable, not a failure:
 *   the order may exist, and resending the saved body returns the replay.
 * - An order body Kaissa would silently zero is refused before it is sent.
 * - Redirects are not followed, so the key is never replayed to another host.
 */

import { log } from "@/lib/platform/log";

import { kaissaConnection } from "./config";
import { kaissaAmount } from "./money";
import type {
  AvailabilityRow,
  CatalogOne,
  CatalogPage,
  CreateOrderRequest,
  OrderException,
  OrderLookup,
  OrderResponse,
} from "./types";
import { KAISSA_LIMITS } from "./types";

const TIMEOUT_MS = 10_000;
const DEFAULT_ATTEMPTS = 2;
const SHOPPER_WAIT_CAP_MS = 2_000;
const JOB_WAIT_CAP_MS = 60_000;
const BACKOFF_BASE_MS = 400;
/** Kaissa refuses an availability body over 32 KB. */
const AVAILABILITY_BODY_MAX_BYTES = 30_000;
/** Kaissa refuses an order body over 256 KB. */
const ORDER_BODY_MAX_BYTES = 256_000;

const MESSAGE_GENERIC = "Something went wrong. Please try again.";
const MESSAGE_NETWORK = "We could not reach the shop system.";
const MESSAGE_NOT_CONFIGURED = "The shop system is not configured.";
const MESSAGE_CHANGED = "The shop system changed.";
const MESSAGE_UNREADABLE = "The shop system sent a reply we could not read.";

export class KaissaError extends Error {
  /** HTTP status. 0 means no usable response. */
  readonly status: number;
  readonly code: string;
  /** Safe to show a shopper. */
  readonly userMessage: string;
  readonly requestId: string | null;
  readonly details?: Record<string, unknown>;
  readonly retryAfterSeconds: number;

  constructor(
    status: number,
    code: string,
    userMessage: string,
    requestId: string | null,
    details?: Record<string, unknown>,
    retryAfterSeconds = 0,
  ) {
    super(`Kaissa ${code} (${status})`);
    this.name = "KaissaError";
    this.status = status;
    this.code = code;
    this.userMessage = userMessage;
    this.requestId = requestId;
    this.details = details;
    this.retryAfterSeconds = retryAfterSeconds;
  }

  get retryable(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

/* ────────────────────────────────────────────────────────────────────────────
   Test seams
   ──────────────────────────────────────────────────────────────────────────*/

let fetchOverride: typeof fetch | null = null;
let sleepOverride: ((ms: number) => Promise<void>) | null = null;

export function setKaissaFetchForTests(fn: typeof fetch | null): void {
  fetchOverride = fn;
}

/** Lets tests assert backoff and Retry-After waits without waiting them. */
export function setKaissaSleepForTests(fn: ((ms: number) => Promise<void>) | null): void {
  sleepOverride = fn;
}

function sleep(ms: number): Promise<void> {
  if (sleepOverride) return sleepOverride(ms);
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ────────────────────────────────────────────────────────────────────────────
   Small, strict readers for untrusted response text
   ──────────────────────────────────────────────────────────────────────────*/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Control characters out, so a Kaissa string can never forge a log line. */
function oneLine(value: string, max: number): string {
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    out += code < 32 || code === 127 ? " " : ch;
  }
  return out.trim().slice(0, max);
}

function safeCode(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value : null;
}

function safeRequestId(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value) ? value : null;
}

function safeUserMessage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = oneLine(value, 500);
  return text !== "" ? text : null;
}

function parseJson(text: string): unknown {
  if (text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseRetryAfter(header: string | null): number {
  if (header == null || header.trim() === "") return 0;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds)) return Math.max(0, seconds);
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - Date.now()) / 1000)) : 0;
}

/* ────────────────────────────────────────────────────────────────────────────
   Core
   ──────────────────────────────────────────────────────────────────────────*/

const ROUTES: ReadonlyArray<{ method: "GET" | "POST"; path: RegExp }> = [
  { method: "GET", path: /^\/health$/ },
  { method: "GET", path: /^\/catalog(?:\?[^#]*)?$/ },
  { method: "GET", path: /^\/catalog\/(?!\.{1,2}$)[^/?#]+$/ },
  { method: "POST", path: /^\/availability$/ },
  { method: "POST", path: /^\/orders$/ },
  { method: "GET", path: /^\/orders\/(?!\.{1,2}$)[^/?#]+$/ },
];

function assertStorefrontRoute(path: string, method: string): void {
  if (!ROUTES.some((route) => route.method === method && route.path.test(path))) {
    throw new TypeError(`Not a Kaissa storefront route: ${method} ${oneLine(path.split("?")[0], 80)}`);
  }
}

type CallOptions = {
  /** /health needs no key, so it is not sent one. */
  auth: boolean;
  /** POST /orders: a 2xx that cannot be read may still have created the order. */
  unreadableSuccessRetryable?: boolean;
  /** Route-specific shape check on a successful envelope. */
  validate?: (body: Record<string, unknown>) => boolean;
};

type Reply = { status: number; body: Record<string, unknown> };

async function once(path: string, init: RequestInit, options: CallOptions): Promise<Reply> {
  const method = (init.method ?? "GET").toUpperCase();
  assertStorefrontRoute(path, method);

  const connection = kaissaConnection();
  if (!connection) throw new KaissaError(0, "NOT_CONFIGURED", MESSAGE_NOT_CONFIGURED, null);

  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  if (init.body) {
    if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  } else {
    headers.delete("Content-Type");
  }
  if (options.auth) headers.set("Authorization", `Bearer ${connection.key}`);
  else headers.delete("Authorization");

  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let res: Response;
  try {
    res = await (fetchOverride ?? fetch)(`${connection.url}${path}`, {
      ...init,
      method,
      headers,
      cache: "no-store",
      redirect: "manual",
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    });
  } catch {
    throw new KaissaError(0, "NETWORK", MESSAGE_NETWORK, null);
  }

  const headerRequestId = safeRequestId(res.headers.get("x-request-id"));
  let text: string;
  try {
    text = await res.text();
  } catch {
    // The timeout also covers reading the body; a half-read reply is no reply.
    throw new KaissaError(0, "NETWORK", MESSAGE_NETWORK, headerRequestId);
  }

  const body = parseJson(text);
  const succeeded = res.status >= 200 && res.status < 300;
  const unusable = (code: string, userMessage: string, requestId: string | null, details: Record<string, unknown>) =>
    new KaissaError(
      succeeded && options.unreadableSuccessRetryable ? 0 : res.status,
      code,
      userMessage,
      requestId,
      { httpStatus: res.status, ...details },
    );

  if (!succeeded || !isRecord(body) || body.success !== true) {
    const error = isRecord(body) && isRecord(body.error) ? body.error : null;
    const code = safeCode(error?.code) ?? "UNKNOWN";
    const userMessage = safeUserMessage(error?.userMessage) ?? MESSAGE_GENERIC;
    const requestId = safeRequestId(error?.requestId) ?? headerRequestId;
    if (succeeded) throw unusable(code, userMessage, requestId, {});
    const details = error ? error.details : undefined;
    throw new KaissaError(
      res.status,
      code,
      userMessage,
      requestId,
      isRecord(details) ? details : undefined,
      parseRetryAfter(res.headers.get("retry-after")),
    );
  }

  const requestId = safeRequestId(body.requestId) ?? headerRequestId;
  const version = typeof body.api_version === "string" ? body.api_version : "";
  if (version.split(".")[0] !== "1") {
    throw unusable("API_MAJOR_MISMATCH", MESSAGE_CHANGED, requestId, {
      api_version: version !== "" ? oneLine(version, 32) : null,
    });
  }
  if (body.deprecated_after != null) {
    log.warn("kaissa.api_deprecated", {
      apiVersion: oneLine(version, 32),
      deprecatedAfter: oneLine(String(body.deprecated_after), 64),
    });
  }
  if (options.validate && !options.validate(body)) {
    throw unusable("UNKNOWN", MESSAGE_UNREADABLE, requestId, {});
  }
  return { status: res.status, body };
}

function normaliseAttempts(attempts: number | undefined): number {
  if (typeof attempts !== "number" || !Number.isFinite(attempts)) return DEFAULT_ATTEMPTS;
  return Math.max(1, Math.floor(attempts));
}

/**
 * The longest a call with this many attempts can take: every attempt timing
 * out, with the longest wait between each. For a caller that must finish
 * before a hard limit (the catalogue sync) to pick how many attempts it can
 * afford.
 */
export function worstCaseCallMs(attempts: number): number {
  const max = normaliseAttempts(attempts);
  const waitCapMs = max > 2 ? JOB_WAIT_CAP_MS : SHOPPER_WAIT_CAP_MS;
  return max * TIMEOUT_MS + (max - 1) * waitCapMs;
}

/** Short waits for requests a shopper is waiting on; jobs pass more attempts and get long waits. */
async function call(path: string, init: RequestInit, attempts: number | undefined, options: CallOptions): Promise<Reply> {
  const max = normaliseAttempts(attempts);
  const waitCapMs = max > 2 ? JOB_WAIT_CAP_MS : SHOPPER_WAIT_CAP_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      return await once(path, init, options);
    } catch (err) {
      // Configuration does not fix itself between attempts.
      if (!(err instanceof KaissaError) || !err.retryable || err.code === "NOT_CONFIGURED" || attempt >= max - 1) {
        throw err;
      }
      const waitMs = err.retryAfterSeconds > 0 ? err.retryAfterSeconds * 1000 : BACKOFF_BASE_MS * 2 ** attempt;
      await sleep(Math.min(waitMs, waitCapMs));
    }
  }
}

/**
 * The reference client's entry point. `path` must be one of the six storefront
 * routes; anything else throws before a request is made.
 */
export async function kaissa<T>(path: string, init: RequestInit = {}, attempts = DEFAULT_ATTEMPTS): Promise<T> {
  const { body } = await call(path, init, attempts, { auth: true });
  return body as T;
}

/* ────────────────────────────────────────────────────────────────────────────
   Routes
   ──────────────────────────────────────────────────────────────────────────*/

/** Proves the function is up. It does not prove the key works. Never throws. */
export async function kaissaHealth(): Promise<{
  ok: boolean;
  apiVersion: string | null;
  requestId: string | null;
  errorCode: string | null;
}> {
  try {
    const { body } = await call("/health", { method: "GET" }, 1, {
      auth: false,
      validate: (b) => b.ok === true,
    });
    return {
      ok: true,
      apiVersion: typeof body.api_version === "string" ? oneLine(body.api_version, 32) : null,
      requestId: safeRequestId(body.requestId),
      errorCode: null,
    };
  } catch (err) {
    if (err instanceof KaissaError) {
      const version = err.details?.api_version;
      return {
        ok: false,
        apiVersion: typeof version === "string" ? version : null,
        requestId: err.requestId,
        errorCode: err.code,
      };
    }
    return { ok: false, apiVersion: null, requestId: null, errorCode: "UNKNOWN" };
  }
}

export type CatalogQuery = {
  limit?: number;
  cursor?: string | null;
  q?: string;
  category?: string;
  brand?: string;
  tire_size?: string;
  season?: string;
  load_index?: string;
  speed_rating?: string;
  updated_since?: string;
};

/** in_stock is deliberately absent: `true` hides order-in tires and services. */
const CATALOG_FILTERS = [
  "q",
  "category",
  "brand",
  "tire_size",
  "season",
  "load_index",
  "speed_rating",
  "updated_since",
] as const;

function isCatalogPage(body: Record<string, unknown>): boolean {
  const page = body.page;
  if (!Array.isArray(body.data) || !isRecord(page) || typeof page.has_more !== "boolean") return false;
  // has_more without a cursor would restart the listing from the top, forever.
  return !page.has_more || (typeof page.next_cursor === "string" && page.next_cursor !== "");
}

export async function fetchCatalogPage(query: CatalogQuery = {}, attempts = DEFAULT_ATTEMPTS): Promise<CatalogPage> {
  const params = new URLSearchParams();
  if (typeof query.limit === "number" && Number.isFinite(query.limit)) {
    params.set("limit", String(Math.min(KAISSA_LIMITS.catalogPageMax, Math.max(1, Math.trunc(query.limit)))));
  }
  if (typeof query.cursor === "string" && query.cursor !== "") params.set("cursor", query.cursor);
  for (const name of CATALOG_FILTERS) {
    const value = query[name];
    if (typeof value === "string" && value.trim() !== "") params.set(name, value.trim());
  }
  const search = params.toString();
  const { body } = await call(search ? `/catalog?${search}` : "/catalog", { method: "GET" }, attempts, {
    auth: true,
    validate: isCatalogPage,
  });
  const data = (body.data as unknown[]).filter(isRecord);
  return { ...(body as unknown as CatalogPage), data: data as unknown as CatalogPage["data"] };
}

/** A value that can stand as one URL path segment once encoded. */
function isPathSegment(value: unknown): value is string {
  // WHATWG URL parsing collapses "." and ".." segments even when encoded.
  return typeof value === "string" && value.trim() !== "" && value !== "." && value !== "..";
}

/**
 * Kaissa matches the website SKU first, then the shop's internal code, so the
 * product's own `sku` is what to order against, not the one asked for.
 */
export async function fetchCatalogProduct(sku: string, attempts = DEFAULT_ATTEMPTS): Promise<CatalogOne | null> {
  if (!isPathSegment(sku)) return null;
  try {
    const { body } = await call(`/catalog/${encodeURIComponent(sku)}`, { method: "GET" }, attempts, {
      auth: true,
      validate: (b) => isRecord(b.product),
    });
    return body as unknown as CatalogOne;
  } catch (err) {
    if (err instanceof KaissaError && err.status === 404 && err.code === "NF_SKU") return null;
    throw err;
  }
}

/** Order-preserving, exact-match dedupe that drops empty SKUs. */
export function distinctSkus(skus: readonly unknown[]): string[] {
  const seen = new Set<string>();
  for (const sku of skus) {
    if (typeof sku === "string" && sku.trim() !== "") seen.add(sku);
  }
  return [...seen];
}

const encoder = new TextEncoder();

function availabilityBatches(skus: string[]): string[][] {
  const envelopeBytes = encoder.encode('{"skus":[]}').length;
  const batches: string[][] = [];
  let batch: string[] = [];
  let bytes = envelopeBytes;
  for (const sku of skus) {
    const skuBytes = encoder.encode(JSON.stringify(sku)).length + 1;
    const full = batch.length >= KAISSA_LIMITS.availabilitySkusMax || bytes + skuBytes > AVAILABILITY_BODY_MAX_BYTES;
    if (batch.length > 0 && full) {
      batches.push(batch);
      batch = [];
      bytes = envelopeBytes;
    }
    batch.push(sku);
    bytes += skuBytes;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

function unknownRow(sku: string): AvailabilityRow {
  return {
    sku,
    known: false,
    product_id: null,
    stocked: null,
    available: 0,
    in_stock: false,
    backorderable: false,
    orderable: false,
  };
}

/**
 * Live availability, never cached. One request per batch of at most 200 SKUs.
 * Unknown SKUs stay in the map as `known: false` rows.
 */
export async function fetchAvailabilityRows(
  skus: string[],
  attempts = DEFAULT_ATTEMPTS,
): Promise<Map<string, AvailabilityRow>> {
  const rows = new Map<string, AvailabilityRow>();
  for (const batch of availabilityBatches(distinctSkus(skus))) {
    const { body } = await call("/availability", { method: "POST", body: JSON.stringify({ skus: batch }) }, attempts, {
      auth: true,
      validate: (b) => Array.isArray(b.data),
    });
    for (const row of body.data as unknown[]) {
      if (isRecord(row) && typeof row.sku === "string" && !rows.has(row.sku)) {
        rows.set(row.sku, row as unknown as AvailabilityRow);
      }
    }
    if (Array.isArray(body.unknown_skus)) {
      for (const sku of body.unknown_skus) {
        if (typeof sku === "string" && !rows.has(sku)) rows.set(sku, unknownRow(sku));
      }
    }
  }
  return rows;
}

function isAmount(value: unknown): boolean {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return false;
  try {
    return kaissaAmount(Math.round(value * 100)) === value;
  } catch {
    return false;
  }
}

/** Kaissa accepts all of these silently as 0 or "now", which records the shop's money wrongly. */
function orderBodyProblems(body: CreateOrderRequest, json: string): string[] {
  const raw: unknown = body;
  if (!isRecord(raw)) return ["body is not an object"];
  const problems: string[] = [];

  const id = raw.external_order_id;
  if (typeof id !== "string" || id.trim() === "" || id.length > KAISSA_LIMITS.externalOrderIdMax) {
    problems.push(`external_order_id must be 1 to ${KAISSA_LIMITS.externalOrderIdMax} characters`);
  }
  if (raw.placed_at !== undefined && (typeof raw.placed_at !== "string" || !Number.isFinite(Date.parse(raw.placed_at)))) {
    problems.push("placed_at must be an ISO 8601 timestamp");
  }
  if (raw.customer !== undefined) {
    const customer = raw.customer;
    if (!isRecord(customer)) {
      problems.push("customer must be an object");
    } else {
      if (customer.name !== undefined && typeof customer.name !== "string") problems.push("customer.name must be text");
      if (customer.email !== undefined && typeof customer.email !== "string") problems.push("customer.email must be text");
    }
  }

  const lines = raw.lines;
  if (!Array.isArray(lines) || lines.length === 0 || lines.length > KAISSA_LIMITS.orderLinesMax) {
    problems.push(`lines must hold 1 to ${KAISSA_LIMITS.orderLinesMax} lines`);
  } else {
    lines.forEach((line: unknown, index) => {
      if (!isRecord(line)) {
        problems.push(`lines[${index}] is not an object`);
        return;
      }
      if (typeof line.sku !== "string" || line.sku.trim() === "") problems.push(`lines[${index}].sku is empty`);
      if (!Number.isSafeInteger(line.quantity) || (line.quantity as number) <= 0) {
        problems.push(`lines[${index}].quantity must be a positive integer`);
      }
      if (!isAmount(line.unit_price)) {
        problems.push(`lines[${index}].unit_price must be a non-negative amount with at most two decimals`);
      }
      if (line.description !== undefined && typeof line.description !== "string") {
        problems.push(`lines[${index}].description must be text`);
      }
    });
  }

  for (const field of ["shipping_total", "tax_total", "channel_total"] as const) {
    if (!isAmount(raw[field])) problems.push(`${field} must be a non-negative amount with at most two decimals`);
  }
  if (encoder.encode(json).length > ORDER_BODY_MAX_BYTES) problems.push("body is larger than 256 KB");
  return problems;
}

function isOrderReply(body: Record<string, unknown>): boolean {
  const order = body.order;
  return (
    isRecord(order) &&
    typeof order.order_number === "string" &&
    order.order_number !== "" &&
    typeof order.status === "string"
  );
}

function exceptionsFrom(value: unknown): OrderException[] {
  return Array.isArray(value) ? (value.filter(isRecord) as unknown as OrderException[]) : [];
}

/**
 * Sends `body` exactly as given. The caller saves it, and its
 * external_order_id, before the first call and resends the same body on every
 * retry. `httpStatus` is 201 for a new order and 200 for an idempotent replay.
 *
 * An invalid body throws KaissaError 400 INVALID_ORDER_BODY without a request.
 */
export async function postOrder(
  body: CreateOrderRequest,
  attempts = DEFAULT_ATTEMPTS,
): Promise<{ httpStatus: number; response: OrderResponse }> {
  const json = JSON.stringify(body);
  const problems = orderBodyProblems(body, json);
  if (problems.length > 0) {
    throw new KaissaError(400, "INVALID_ORDER_BODY", MESSAGE_GENERIC, null, { problems });
  }

  const { status, body: reply } = await call("/orders", { method: "POST", body: json }, attempts, {
    auth: true,
    unreadableSuccessRetryable: true,
    validate: isOrderReply,
  });
  return {
    httpStatus: status,
    response: {
      ...(reply as unknown as OrderResponse),
      idempotent_replay: typeof reply.idempotent_replay === "boolean" ? reply.idempotent_replay : status === 200,
      // A replay under a key without orders:read carries no exceptions at all.
      exceptions: exceptionsFrom(reply.exceptions),
    },
  };
}

/** Null on 404 NF_ORDER: if a POST for this ID never succeeded, send that POST again. */
export async function fetchOrder(externalOrderId: string, attempts = DEFAULT_ATTEMPTS): Promise<OrderLookup | null> {
  if (!isPathSegment(externalOrderId)) return null;
  try {
    const { body } = await call(`/orders/${encodeURIComponent(externalOrderId)}`, { method: "GET" }, attempts, {
      auth: true,
      validate: isOrderReply,
    });
    return { ...(body as unknown as OrderLookup), exceptions: exceptionsFrom(body.exceptions) };
  } catch (err) {
    if (err instanceof KaissaError && err.status === 404 && err.code === "NF_ORDER") return null;
    throw err;
  }
}

/* ────────────────────────────────────────────────────────────────────────────
   Logging
   ──────────────────────────────────────────────────────────────────────────*/

function redactSecrets(text: string): string {
  let out = text.replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
  const key = kaissaConnection()?.key;
  if (key) out = out.split(key).join("[redacted]");
  return out;
}

/**
 * Code, status and requestId only. Never the key, a header or a request body.
 * Through the structured logger, so production lines are JSON with the same
 * fields every time and a log search can filter on `code`.
 */
export function logKaissaFailure(err: unknown, context: string): void {
  const where = oneLine(String(context), 80) || "request";
  if (err instanceof KaissaError) {
    log.error("kaissa.request_failed", undefined, {
      where,
      code: err.code,
      status: err.status,
      requestId: err.requestId ?? "none",
    });
    return;
  }
  const name = err instanceof Error ? oneLine(err.name, 40) : typeof err;
  // Redact before truncating, so a key cut in half by the limit is still removed.
  const message = err instanceof Error ? oneLine(redactSecrets(err.message), 200) : "";
  log.error("kaissa.request_failed", undefined, { where, errorName: name, errorMessage: message || undefined });
}
