#!/usr/bin/env node
/**
 * STAND-IN KAISSA STOREFRONT API ("kaissa-mock"). THIS IS NOT KAISSA.
 *
 * A local, dependency-free imitation of Kaissa's storefront API 1.0.0, for
 * developing and acceptance-checking the website when the real Kaissa stack is
 * not available. It follows docs/KAISSA_STOREFRONT_INTEGRATION.md sections 3,
 * 4, 5 and 12: envelope, error bodies, headers, status codes, limits, quirks.
 * Where that document is silent, the choice made here is listed in README.md
 * beside this file under "Stand-in choices". If real Kaissa ever disagrees with
 * this file, Kaissa is right.
 *
 *   node scripts/kaissa-mock/server.mjs        (npm run kaissa:mock)
 *
 * Env: KAISSA_MOCK_PORT             default 54321; 0 picks a free port
 *      KAISSA_MOCK_RATE_PER_MIN     per-key limit, default 120
 *      KAISSA_MOCK_IP_RATE_PER_MIN  per-IP limit, default 300
 *      KAISSA_MOCK_REJECTED_PER_MIN rejected keys per IP, default 20
 *      KAISSA_MOCK_QUIET=1          no per-request log lines
 */

import http from "node:http";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { buildCatalog, CHANNEL_CODE, FIXTURES } from "./catalog.mjs";

export const PREFIX = "/functions/v1/storefront-api";
export const STAND_IN = "kaissa-mock";
const API_VERSION = "1.0.0";
const WINDOW_MS = 60_000;

const LIMITS = Object.freeze({
  catalogDefault: 25,
  catalogMax: 100,
  skusMax: 200,
  linesMax: 100,
  externalIdMax: 120,
  nameMax: 200,
  emailMax: 320,
  descriptionMax: 300,
  orderBodyBytes: 256 * 1024,
  availabilityBodyBytes: 32 * 1024,
  controlBodyBytes: 1024 * 1024,
  // Past this the stand-in stops draining an oversized body and drops the socket.
  drainBytes: 8 * 1024 * 1024,
});

/** Fixed keys. Printed at start. Never use these anywhere but a local stand-in. */
export const MOCK_KEYS = Object.freeze({
  "mock-key-all-scopes": Object.freeze(["catalog:read", "inventory:read", "orders:write", "orders:read"]),
  "mock-key-read-only": Object.freeze(["catalog:read", "inventory:read"]),
  "mock-key-no-orders-read": Object.freeze(["catalog:read", "inventory:read", "orders:write"]),
});

export const KNOWN_ROUTES = Object.freeze([
  "GET /",
  "GET /health",
  "GET /diagnostics",
  "GET /catalog",
  "GET /catalog/:sku",
  "POST /availability",
  "POST /orders",
  "GET /orders/:external_order_id",
]);

const SCOPE_FOR_ROUTE = Object.freeze({
  "GET /catalog": "catalog:read",
  "GET /catalog/:sku": "catalog:read",
  "POST /availability": "inventory:read",
  "POST /orders": "orders:write",
  "GET /orders/:external_order_id": "orders:read",
});

const OUTAGE_MODES = Object.freeze(["up", "down", "hang", "500", "503", "429", "lose-response"]);

const USER_MESSAGES = Object.freeze({
  AUTH_002: "The shop system could not verify this website.",
  RATE_001: "The shop system is busy. Please try again in a moment.",
  NF_ROUTE: "That could not be found.",
  NF_SKU: "That product is not available online.",
  NF_ORDER: "We could not find that order.",
  VAL_LIMIT: "Something went wrong loading products. Please try again.",
  VAL_CURSOR: "Something went wrong loading products. Please try again.",
  VAL_UPDATED_SINCE: "Something went wrong loading products. Please try again.",
  VAL_SKU: "That product could not be found.",
  VAL_SKUS: "Something went wrong checking availability. Please try again.",
  VAL_SKUS_MAX: "Something went wrong checking availability. Please try again.",
  VAL_JSON: "Something went wrong. Please try again.",
  VAL_SIZE: "Something went wrong. Please try again.",
  VAL_EXTERNAL_ORDER_ID: "Something went wrong placing your order. Please try again.",
  VAL_ORDER_LINES: "Something went wrong placing your order. Please try again.",
  VAL_ORDER_UNFULFILLABLE: "Some items in your cart are no longer available in the quantity you chose.",
  VAL_CHANNEL_INACTIVE: "Online ordering is paused right now. Please try again later.",
  SRV_CONFIG: "The shop system is not available right now. Please try again later.",
  SRV_001: "Something went wrong on our side. Please try again.",
});

/* ── errors ───────────────────────────────────────────────────────────────── */

class ApiError extends Error {
  constructor(status, code, message, details, headers = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.headers = headers;
  }
}

function fail(status, code, message, details, headers) {
  throw new ApiError(status, code, message, details, headers);
}

/* ── money ────────────────────────────────────────────────────────────────── */

const DECIMAL = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i;

/**
 * round(value × multiplier, scale) with exact decimal arithmetic, half away
 * from zero, the way Postgres numeric rounds. Works on String(value), which is
 * the text a JSON number reaches the database as, so 10.005 stays 10.005.
 */
function scaledDecimal(value, multiplier = 1n, scale = 2) {
  const match = DECIMAL.exec(String(value));
  if (!match) throw new Error(`not a finite decimal: ${value}`);
  const [, sign, whole, fraction = "", exponent = "0"] = match;
  let digits = BigInt(whole + fraction) * multiplier;
  const shift = Number(exponent) - fraction.length + scale;
  if (shift >= 0) {
    digits *= 10n ** BigInt(shift);
  } else {
    const divisor = 10n ** BigInt(-shift);
    const quotient = digits / divisor;
    digits = (digits % divisor) * 2n >= divisor ? quotient + 1n : quotient;
  }
  return sign === "-" ? -digits : digits;
}

const centsOf = (value) => Number(scaledDecimal(value));
const microsOf = (value) => scaledDecimal(value, 1n, 6);
/** Integer cents to a JSON number of CAD dollars. */
const dollars = (cents) => (cents === null || cents === undefined ? null : cents / 100);
const isAmount = (value) => typeof value === "number" && Number.isFinite(value);

/** Kaissa silently turns a negative or non-numeric total into 0. */
const totalOrZero = (value) => (isAmount(value) && value >= 0 ? value : 0);

/* ── clock ────────────────────────────────────────────────────────────────── */

const clockMs = (state) => Date.now() + state.clockOffsetMs;
const isoNow = (state) => new Date(clockMs(state)).toISOString();

/* ── state ────────────────────────────────────────────────────────────────── */

function createState(config) {
  return {
    catalog: buildCatalog({ imageOrigin: config.origin }),
    /** external_order_id -> order. Map order is creation order. */
    orders: new Map(),
    channelActive: true,
    /** Set by POST /__mock/channel {active:false, midRequest:true}. */
    channelOffAtNextOrder: false,
    outage: { mode: "up", route: null, remaining: null, retryAfterSeconds: 2 },
    limits: {
      perKey: config.ratePerMin,
      perIp: config.ipRatePerMin,
      rejectedPerIp: config.rejectedPerMin,
    },
    /** "key:<key>" | "ip:<ip>" | "rejected:<ip>" -> { start, count } */
    windows: new Map(),
    /** Stock changes applied between the next POST /orders pre-flight and its ingest. */
    raceChanges: [],
    /** Stock changes applied at the start of the next POST /orders, before its pre-flight. */
    preflightRaceChanges: [],
    apiVersion: API_VERSION,
    deprecatedAfter: null,
    clockOffsetMs: 0,
    hung: new Set(),
  };
}

const isListed = (record) => record.active && !record.isFee;

function listingBySku(state, sku) {
  return state.catalog.find((record) => record.sku === sku && isListed(record)) ?? null;
}

/** Accepted orders hold stock; received orders hold nothing. */
function heldBySku(state) {
  const held = new Map();
  for (const order of state.orders.values()) {
    if (order.status !== "accepted") continue;
    for (const line of order.lines) {
      held.set(line.channel_sku, (held.get(line.channel_sku) ?? 0) + line.quantity);
    }
  }
  return held;
}

function stockOf(record, held) {
  if (!record.stocked) return { available: null, in_stock: true, orderable: true };
  const holding = record.sku ? (held.get(record.sku) ?? 0) : 0;
  const available = Math.max(0, record.onHand - holding);
  return { available, in_stock: available > 0, orderable: record.backorderable || available > 0 };
}

function productJson(record, held) {
  const stock = stockOf(record, held);
  return {
    id: record.id,
    sku: record.sku,
    custom_sku: record.custom_sku,
    name: record.name,
    brand: record.brand,
    category: record.category,
    subcategory: record.subcategory,
    price: dollars(record.webPriceCents ?? record.tillPriceCents),
    currency: "CAD",
    attributes: { ...record.attributes },
    tire_size: record.tire_size,
    season: record.season,
    load_index: record.load_index,
    speed_rating: record.speed_rating,
    unit_of_measure: record.unit_of_measure || "each",
    stocked: record.stocked,
    image_url: record.image_url,
    available: stock.available,
    in_stock: stock.in_stock,
    backorderable: record.backorderable,
    orderable: stock.orderable,
    updated_at: record.updated_at,
  };
}

function orderJson(order) {
  return {
    id: order.id,
    external_order_id: order.external_order_id,
    order_number: order.order_number,
    status: order.status,
    currency: order.currency,
    subtotal: dollars(order.subtotalCents),
    shipping_total: dollars(order.shippingCents),
    tax_total: dollars(order.taxCents),
    grand_total: dollars(order.grandTotalCents),
    channel_reported_total: dollars(order.channelReportedCents),
    customer_name: order.customer_name,
    customer_email: order.customer_email,
    placed_at: order.placed_at,
    accepted_at: order.accepted_at,
    fulfilled_at: order.fulfilled_at,
    cancelled_at: order.cancelled_at,
    returned_at: order.returned_at,
    created_at: order.created_at,
    updated_at: order.updated_at,
    online_order_lines: order.lines.map((line) => ({
      channel_sku: line.channel_sku,
      description: line.description,
      quantity: line.quantity,
      unit_price: dollars(line.unitPriceCents),
      line_total: dollars(line.lineTotalCents),
      product_catalog_id: line.product_catalog_id,
    })),
  };
}

const exceptionsJson = (order) => order.exceptions.map((exception) => ({ ...exception, context: { ...exception.context } }));

/* ── fixed 60-second rate windows ─────────────────────────────────────────── */

function rateWindow(state, bucket) {
  const now = clockMs(state);
  const start = Math.floor(now / WINDOW_MS) * WINDOW_MS;
  let window = state.windows.get(bucket);
  if (!window || window.start !== start) {
    window = { start, count: 0 };
    state.windows.set(bucket, window);
  }
  return { window, retryAfterSeconds: Math.max(1, Math.ceil((start + WINDOW_MS - now) / 1000)) };
}

/* ── request plumbing ─────────────────────────────────────────────────────── */

/** Thrown when the client went away mid-body; nothing is written back. */
class Aborted extends Error {}

function readBody(req, maxBytes) {
  return new Promise((resolve) => {
    const declared = Number(req.headers["content-length"]);
    let tooLarge = Number.isFinite(declared) && declared > maxBytes;
    let size = 0;
    let settled = false;
    const chunks = [];
    const settle = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) tooLarge = true;
      if (!tooLarge) chunks.push(chunk);
      if (size > LIMITS.drainBytes) {
        req.destroy();
        settle({ aborted: true });
      }
    });
    req.on("end", () => settle(tooLarge ? { tooLarge: true } : { text: Buffer.concat(chunks).toString("utf8") }));
    req.on("error", () => settle({ aborted: true }));
    req.on("close", () => settle({ aborted: true }));
  });
}

/** Size is checked before JSON, JSON before any field. */
async function jsonBody(req, maxBytes) {
  const body = await readBody(req, maxBytes);
  if (body.aborted) throw new Aborted();
  if (body.tooLarge) fail(413, "VAL_SIZE", `Request body is larger than ${maxBytes} bytes.`);
  let parsed;
  try {
    parsed = JSON.parse(body.text);
  } catch {
    fail(400, "VAL_JSON", "Request body is not valid JSON.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail(400, "VAL_JSON", "Request body must be a JSON object.");
  }
  return parsed;
}

function clientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  const first = typeof forwarded === "string" ? forwarded.split(",")[0].trim() : "";
  return first || req.socket.remoteAddress || "unknown";
}

function envelope(state, requestId, fields) {
  return { success: true, requestId, api_version: state.apiVersion, deprecated_after: state.deprecatedAfter, ...fields };
}

function errorBody(state, requestId, err) {
  const error = {
    success: false,
    class: err.code.slice(0, err.code.indexOf("_") + 1),
    code: err.code,
    message: err.message,
    userMessage: USER_MESSAGES[err.code] ?? USER_MESSAGES.SRV_001,
    requestId,
    timestamp: isoNow(state),
  };
  if (err.details !== undefined) error.details = err.details;
  return { success: false, error };
}

function writeJson(res, status, headers, body) {
  const payload = JSON.stringify(body);
  // setHeader, not writeHead(status, headers): the request log reads X-Request-Id back with getHeader.
  const all = { ...headers, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) };
  for (const [name, value] of Object.entries(all)) res.setHeader(name, value);
  res.writeHead(status);
  res.end(payload);
}

function matchRoute(method, segments) {
  if (segments.length > 2) return null;
  const [first, second] = segments;
  const route = (name, param = null) => (name.startsWith(`${method} `) ? { name, param } : null);
  if (segments.length === 0) return route("GET /");
  if (second === undefined) {
    if (first === "health") return route("GET /health");
    if (first === "diagnostics") return route("GET /diagnostics");
    if (first === "catalog") return route("GET /catalog");
    if (first === "availability") return route("POST /availability");
    if (first === "orders") return route("POST /orders");
    return null;
  }
  if (first === "catalog") return route("GET /catalog/:sku", second);
  if (first === "orders") return route("GET /orders/:external_order_id", second);
  return null;
}

function decodeParam(raw, code, message) {
  let value = "";
  try {
    value = decodeURIComponent(raw).trim();
  } catch {
    fail(400, code, message);
  }
  if (value === "") fail(400, code, message);
  return value;
}

/* ── authentication and rate limits ───────────────────────────────────────── */

/**
 * Rejected-key block (checked before verification), key verification with the
 * route's scope and an active channel, then the per-key and per-IP windows.
 * X-RateLimit-* headers are added only once a key has verified.
 */
function authenticate(state, req, route, headers) {
  const ip = clientIp(req);
  const rejected = rateWindow(state, `rejected:${ip}`);
  if (rejected.window.count >= state.limits.rejectedPerIp) {
    fail(429, "RATE_001", "Too many rejected keys from this IP.", undefined, {
      "Retry-After": String(rejected.retryAfterSeconds),
    });
  }

  const match = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? "");
  const key = match ? match[1] : null;
  const scopes = key !== null && Object.hasOwn(MOCK_KEYS, key) ? MOCK_KEYS[key] : null;
  if (!scopes || !scopes.includes(SCOPE_FOR_ROUTE[route.name]) || !state.channelActive) {
    rejected.window.count += 1;
    fail(401, "AUTH_002", "Storefront key is missing, malformed, unknown, lacks this route's scope, or its channel is off.");
  }

  headers["X-RateLimit-Limit"] = String(state.limits.perKey);
  headers["X-RateLimit-Window-Seconds"] = String(WINDOW_MS / 1000);

  const perKey = rateWindow(state, `key:${key}`);
  perKey.window.count += 1;
  if (perKey.window.count > state.limits.perKey) {
    fail(429, "RATE_001", "Rate limit exceeded for this key.", undefined, { "Retry-After": String(perKey.retryAfterSeconds) });
  }
  const perIp = rateWindow(state, `ip:${ip}`);
  perIp.window.count += 1;
  if (perIp.window.count > state.limits.perIp) {
    fail(429, "RATE_001", "Rate limit exceeded for this IP.", undefined, { "Retry-After": String(perIp.retryAfterSeconds) });
  }
  return { key, scopes };
}

/* ── storefront routes ────────────────────────────────────────────────────── */

function diagnostics(req) {
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : null;
  if (origin === null) {
    return { origin: null, message: "No Origin header: this is a server-to-server call, so CORS does not apply." };
  }
  return {
    origin,
    message: "STOREFRONT_ALLOWED_ORIGINS is not set, so browsers calling from this origin are refused. Server calls are unaffected.",
  };
}

const CATALOG_FILTERS = Object.freeze(["category", "brand", "tire_size", "season", "load_index", "speed_rating"]);

const byNameThenId = (a, b) => {
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
};

function encodeCursor(record) {
  return Buffer.from(JSON.stringify({ v: 1, n: record.name, i: record.id }), "utf8").toString("base64url");
}

function decodeCursor(raw) {
  let value = null;
  try {
    value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    value = null;
  }
  if (!value || value.v !== 1 || typeof value.n !== "string" || typeof value.i !== "string") {
    fail(400, "VAL_CURSOR", "cursor is not a cursor this API issued. Restart the listing without one.");
  }
  return { name: value.n, id: value.i };
}

function getCatalog(state, req, url) {
  const params = url.searchParams;

  let limit = LIMITS.catalogDefault;
  const rawLimit = (params.get("limit") ?? "").trim();
  if (rawLimit !== "") {
    if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1) fail(400, "VAL_LIMIT", "limit must be a whole number, 1 or more.");
    limit = Math.min(Number(rawLimit), LIMITS.catalogMax);
  }

  const rawCursor = params.get("cursor") ?? "";
  const after = rawCursor !== "" ? decodeCursor(rawCursor) : null;

  let since = null;
  const rawSince = (params.get("updated_since") ?? "").trim();
  if (rawSince !== "") {
    since = Date.parse(rawSince);
    if (Number.isNaN(since)) fail(400, "VAL_UPDATED_SINCE", "updated_since is not a parseable ISO 8601 timestamp.");
  }

  const q = (params.get("q") ?? "").trim().toLowerCase();
  const exact = CATALOG_FILTERS.map((field) => [field, (params.get(field) ?? "").trim().toLowerCase()]).filter(
    ([, value]) => value !== "",
  );
  // Quirk kept on purpose: in_stock=true hides backorderable listings and services.
  const inStockOnly = params.get("in_stock") === "true";
  const held = heldBySku(state);

  const matches = state.catalog
    .filter((record) => {
      if (!isListed(record)) return false;
      if (q && !record.name.toLowerCase().includes(q) && !(record.brand ?? "").toLowerCase().includes(q)) return false;
      for (const [field, value] of exact) {
        if (String(record[field] ?? "").toLowerCase() !== value) return false;
      }
      if (since !== null && Date.parse(record.updated_at) < since) return false;
      if (inStockOnly && (!record.stocked || record.backorderable || !(stockOf(record, held).available > 0))) return false;
      if (after && byNameThenId(record, after) <= 0) return false;
      return true;
    })
    .sort(byNameThenId);

  const page = matches.slice(0, limit);
  const hasMore = matches.length > limit;
  return {
    status: 200,
    body: {
      channel: CHANNEL_CODE,
      data: page.map((record) => productJson(record, held)),
      page: { limit, count: page.length, has_more: hasMore, next_cursor: hasMore ? encodeCursor(page[page.length - 1]) : null },
    },
  };
}

function getCatalogOne(state, req, url, route) {
  const sku = decodeParam(route.param, "VAL_SKU", "The SKU in the path is empty or not valid.");
  const listed = state.catalog.filter(isListed);
  const record = listed.find((r) => r.sku === sku) ?? listed.find((r) => r.custom_sku === sku);
  if (!record) fail(404, "NF_SKU", "No active listing for that SKU on this channel.");
  return { status: 200, body: { channel: CHANNEL_CODE, product: productJson(record, heldBySku(state)) } };
}

async function postAvailability(state, req) {
  const body = await jsonBody(req, LIMITS.availabilityBodyBytes);
  const skus = body.skus;
  if (!Array.isArray(skus) || skus.length === 0) fail(400, "VAL_SKUS", "skus must be a non-empty array of SKU strings.");
  if (skus.length > LIMITS.skusMax) fail(400, "VAL_SKUS_MAX", `At most ${LIMITS.skusMax} SKUs per call.`);
  if (!skus.every((sku) => typeof sku === "string" && sku.trim() !== "")) {
    fail(400, "VAL_SKUS", "Every SKU must be a non-empty string.");
  }

  const held = heldBySku(state);
  const unknown = [];
  const data = [...new Set(skus.map((sku) => sku.trim()))].map((sku) => {
    const record = listingBySku(state, sku);
    if (!record) {
      unknown.push(sku);
      return { sku, known: false, product_id: null, stocked: null, available: 0, in_stock: false, backorderable: false, orderable: false };
    }
    const stock = stockOf(record, held);
    return {
      sku,
      known: true,
      product_id: record.id,
      // Published web price only. The till price never appears here.
      price: dollars(record.webPriceCents),
      stocked: record.stocked,
      available: stock.available,
      in_stock: stock.in_stock,
      backorderable: record.backorderable,
      orderable: stock.orderable,
    };
  });
  return { status: 200, body: { channel: CHANNEL_CODE, data, unknown_skus: unknown } };
}

function applyStock(state, record, available) {
  const holding = record.sku ? (heldBySku(state).get(record.sku) ?? 0) : 0;
  record.onHand = available + holding;
}

const trimmedText = (value, max) => (typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, max) : null);

async function postOrders(state, req, url, route, auth) {
  const body = await jsonBody(req, LIMITS.orderBodyBytes);

  const externalId = typeof body.external_order_id === "string" ? body.external_order_id.trim() : "";
  if (externalId === "" || externalId.length > LIMITS.externalIdMax) {
    fail(400, "VAL_EXTERNAL_ORDER_ID", `external_order_id is required and must be at most ${LIMITS.externalIdMax} characters.`);
  }

  // 1. Idempotency comes first: ahead of shape checks, the channel and stock.
  const existing = state.orders.get(externalId);
  if (existing) {
    if (!auth.scopes.includes("orders:read")) {
      const { id, external_order_id, order_number, status } = existing;
      return {
        status: 200,
        body: { channel: CHANNEL_CODE, idempotent_replay: true, order: { id, external_order_id, order_number, status } },
      };
    }
    return {
      status: 200,
      body: { channel: CHANNEL_CODE, idempotent_replay: true, order: orderJson(existing), exceptions: exceptionsJson(existing) },
    };
  }

  // 2. Shape.
  const lines = body.lines;
  if (!Array.isArray(lines) || lines.length === 0) {
    fail(400, "VAL_ORDER_LINES", "An order needs at least one line.", { lines: [] });
  }
  if (lines.length > LIMITS.linesMax) {
    fail(400, "VAL_ORDER_LINES", `An order can have at most ${LIMITS.linesMax} lines.`, { lines: [] });
  }
  const malformed = [];
  lines.forEach((line, index) => {
    if (line === null || typeof line !== "object" || Array.isArray(line)) {
      malformed.push({ index, reason: "line_must_be_object" });
      return;
    }
    const sku = typeof line.sku === "string" ? line.sku.trim() : "";
    const push = (reason) => malformed.push(sku ? { index, sku, reason } : { index, reason });
    if (sku === "") push("sku_required");
    else if (!Number.isInteger(line.quantity) || line.quantity <= 0) push("quantity_must_be_positive_integer");
    else if (line.unit_price != null && !(isAmount(line.unit_price) && line.unit_price >= 0)) {
      push("unit_price_must_be_non_negative");
    }
  });
  if (malformed.length > 0) fail(400, "VAL_ORDER_LINES", "One or more order lines are malformed.", { lines: malformed });

  // Online selling switched off after this request's key verified.
  if (state.channelOffAtNextOrder) {
    state.channelOffAtNextOrder = false;
    state.channelActive = false;
  }
  if (!state.channelActive) fail(409, "VAL_CHANNEL_INACTIVE", "The web channel was switched off while this request was in flight.");

  // 3. Pre-flight: quantities summed per SKU; only stocked, non-backorderable listings are refused for stock.
  const normalized = lines.map((line) => ({
    sku: line.sku.trim(),
    quantity: line.quantity,
    unitPrice: line.unit_price ?? null,
    description: line.description,
  }));
  const requested = new Map();
  for (const line of normalized) requested.set(line.sku, (requested.get(line.sku) ?? 0) + line.quantity);

  // A till sale landing between the website's availability call and this pre-flight
  // (POST /__mock/stock with beforePreflight). This is what a real 422 race looks like.
  for (const change of state.preflightRaceChanges.splice(0)) applyStock(state, change.record, change.available);

  let held = heldBySku(state);
  const refused = [];
  for (const [sku, quantity] of requested) {
    const listing = listingBySku(state, sku);
    if (!listing) {
      refused.push({ sku, reason: "unknown_sku" });
    } else if (listing.stocked && !listing.backorderable) {
      const { available } = stockOf(listing, held);
      if (quantity > available) refused.push({ sku, reason: "insufficient_stock", requested: quantity, available });
    }
  }
  if (refused.length > 0) fail(422, "VAL_ORDER_UNFULFILLABLE", "One or more lines cannot be fulfilled.", { lines: refused });

  // A till sale landing between pre-flight and ingest (POST /__mock/stock with afterPreflight).
  for (const change of state.raceChanges.splice(0)) applyStock(state, change.record, change.available);
  held = heldBySku(state);

  // 4. Ingest: status received, nothing held. Drift is recorded, never refused.
  const now = isoNow(state);
  const exceptions = [];
  const raise = (kind, severity, detail, context) =>
    exceptions.push({ kind, severity, detail, context, status: "open", created_at: now });

  const orderLines = normalized.map((line, index) => {
    const listing = listingBySku(state, line.sku);
    const webPrice = dollars(listing.webPriceCents);
    // No unit_price: the published web price, or 0 when the shop never set one.
    const unitPrice = line.unitPrice ?? webPrice ?? 0;
    if (line.unitPrice !== null && webPrice !== null && microsOf(line.unitPrice) !== BigInt(listing.webPriceCents) * 10_000n) {
      raise(
        "price_mismatch",
        "warning",
        `Line ${index + 1} (${line.sku}) was sold at ${line.unitPrice}; the published web price is ${webPrice}.`,
        { line_index: index, sku: line.sku, unit_price: line.unitPrice, web_price: webPrice },
      );
    }
    return {
      channel_sku: line.sku,
      description: trimmedText(line.description, LIMITS.descriptionMax) ?? listing.name,
      quantity: line.quantity,
      unitPriceCents: centsOf(unitPrice),
      lineTotalCents: Number(scaledDecimal(unitPrice, BigInt(line.quantity))),
      product_catalog_id: listing.id,
    };
  });

  for (const [sku, quantity] of requested) {
    const listing = listingBySku(state, sku);
    if (!listing.stocked || listing.backorderable) continue;
    const { available } = stockOf(listing, held);
    if (quantity > available) {
      raise("oversell", "error", `${sku}: ${quantity} ordered but only ${available} available when the order was written.`, {
        sku,
        requested: quantity,
        available,
      });
    }
  }

  const subtotalCents = orderLines.reduce((sum, line) => sum + line.lineTotalCents, 0);
  const shippingCents = centsOf(totalOrZero(body.shipping_total));
  const taxCents = centsOf(totalOrZero(body.tax_total));
  const grandTotalCents = subtotalCents + shippingCents + taxCents;

  let channelReportedCents = null;
  if (body.channel_total != null) {
    const reported = totalOrZero(body.channel_total);
    channelReportedCents = centsOf(reported);
    const differenceMicros = microsOf(reported) - BigInt(grandTotalCents) * 10_000n;
    if (differenceMicros > 5_000n || differenceMicros < -5_000n) {
      raise(
        "total_mismatch",
        "error",
        `Channel total ${reported} differs from the calculated total ${dollars(grandTotalCents)}.`,
        { channel_total: reported, calculated_total: dollars(grandTotalCents), difference: Number(differenceMicros) / 1e6 },
      );
    }
  }

  const customer = body.customer !== null && typeof body.customer === "object" ? body.customer : {};
  const placedMs = typeof body.placed_at === "string" ? Date.parse(body.placed_at) : Number.NaN;

  const order = {
    id: randomUUID(),
    external_order_id: externalId,
    order_number: `OC-${CHANNEL_CODE}-${externalId.slice(0, 24)}`,
    status: "received",
    currency: "CAD",
    subtotalCents,
    shippingCents,
    taxCents,
    grandTotalCents,
    channelReportedCents,
    customer_name: trimmedText(customer.name, LIMITS.nameMax),
    customer_email: trimmedText(customer.email, LIMITS.emailMax),
    placed_at: Number.isNaN(placedMs) ? now : new Date(placedMs).toISOString(),
    accepted_at: null,
    fulfilled_at: null,
    cancelled_at: null,
    returned_at: null,
    created_at: now,
    updated_at: now,
    lines: orderLines,
    exceptions,
  };
  state.orders.set(externalId, order);
  return {
    status: 201,
    body: { channel: CHANNEL_CODE, idempotent_replay: false, order: orderJson(order), exceptions: exceptionsJson(order) },
  };
}

function getOrder(state, req, url, route) {
  const message = `external_order_id in the path is empty, not valid, or longer than ${LIMITS.externalIdMax} characters.`;
  const externalId = decodeParam(route.param, "VAL_EXTERNAL_ORDER_ID", message);
  if (externalId.length > LIMITS.externalIdMax) fail(400, "VAL_EXTERNAL_ORDER_ID", message);
  const order = state.orders.get(externalId);
  if (!order) fail(404, "NF_ORDER", "No order with that external_order_id on this channel.");
  return { status: 200, body: { channel: CHANNEL_CODE, order: orderJson(order), exceptions: exceptionsJson(order) } };
}

const ROUTE_HANDLERS = Object.freeze({
  "GET /catalog": getCatalog,
  "GET /catalog/:sku": getCatalogOne,
  "POST /availability": postAvailability,
  "POST /orders": postOrders,
  "GET /orders/:external_order_id": getOrder,
});

async function handleStorefront(mock, req, res, url) {
  const state = mock.state;
  const requestId = randomUUID();
  const headers = { "X-Request-Id": requestId, "X-Api-Version": state.apiVersion, "Cache-Control": "no-store" };
  const route = matchRoute(req.method, url.pathname.slice(PREFIX.length).split("/").filter(Boolean));

  if (req.method === "OPTIONS") {
    res.writeHead(204, headers);
    res.end();
    return;
  }

  const outage = state.outage;
  const outageHits = outage.mode !== "up" && (outage.route === null || outage.route === route?.name);
  const consumeOutage = () => {
    if (outage.remaining !== null && --outage.remaining <= 0) Object.assign(outage, { mode: "up", route: null, remaining: null });
  };

  if (outageHits && outage.mode === "down") {
    consumeOutage();
    req.socket.destroy();
    return;
  }
  if (outageHits && outage.mode === "hang") {
    consumeOutage();
    state.hung.add(req.socket);
    req.socket.once("close", () => state.hung.delete(req.socket));
    return;
  }

  let loseResponse = false;
  try {
    if (!route) {
      fail(404, "NF_ROUTE", `No route for ${req.method} ${url.pathname.slice(PREFIX.length) || "/"}.`, {
        known_routes: [...KNOWN_ROUTES],
      });
    }
    let result;
    if (route.name === "GET /" || route.name === "GET /health") {
      result = { status: 200, body: { ok: true } };
    } else if (route.name === "GET /diagnostics") {
      result = { status: 200, body: diagnostics(req) };
    } else {
      if (outageHits && outage.mode === "503") {
        consumeOutage();
        fail(503, "SRV_CONFIG", "Storefront API is misconfigured (stand-in outage 503).");
      }
      const auth = authenticate(state, req, route, headers);
      if (outageHits && outage.mode === "429") {
        const retryAfter = String(outage.retryAfterSeconds);
        consumeOutage();
        fail(429, "RATE_001", "Rate limiter unavailable (stand-in outage 429).", undefined, { "Retry-After": retryAfter });
      }
      if (outageHits && outage.mode === "500") {
        consumeOutage();
        fail(500, "SRV_001", "Internal error (stand-in outage 500).");
      }
      if (outageHits && outage.mode === "lose-response") {
        consumeOutage();
        loseResponse = true;
      }
      result = await ROUTE_HANDLERS[route.name](state, req, url, route, auth);
    }
    if (loseResponse) {
      req.socket.destroy();
      return;
    }
    writeJson(res, result.status, headers, envelope(state, requestId, result.body));
  } catch (err) {
    if (err instanceof Aborted) return;
    if (loseResponse) {
      req.socket.destroy();
      return;
    }
    if (!(err instanceof ApiError)) console.error(`[${STAND_IN}] unhandled error, requestId ${requestId}:`, err);
    const apiError = err instanceof ApiError ? err : new ApiError(500, "SRV_001", "Unhandled error in the stand-in.");
    res.standInCode = apiError.code;
    writeJson(res, apiError.status, { ...headers, ...apiError.headers }, errorBody(state, requestId, apiError));
  }
}

/* ── control endpoints: stand-in only, NOT part of Kaissa ─────────────────── */

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** Kaissa's staff-side transitions. The website can never make these. */
const TRANSITIONS = Object.freeze({
  received: ["accepted", "cancelled"],
  accepted: ["fulfilled", "cancelled"],
  fulfilled: ["returned"],
  cancelled: [],
  returned: [],
});

const CONTROL_ROUTES = Object.freeze([
  "POST /__mock/reset",
  "GET /__mock/state",
  "GET /__mock/orders",
  "POST /__mock/orders/:external_order_id/status",
  "POST /__mock/channel",
  "POST /__mock/stock",
  "POST /__mock/outage",
  "POST /__mock/price",
  "POST /__mock/listing",
  "POST /__mock/product",
  "POST /__mock/limits",
  "POST /__mock/clock",
  "POST /__mock/api",
]);

class ControlError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function refuse(status, message) {
  throw new ControlError(status, message);
}

async function controlBody(req) {
  const body = await readBody(req, LIMITS.controlBodyBytes);
  if (body.aborted) throw new Aborted();
  if (body.tooLarge) refuse(413, "Control body is too large.");
  if (body.text.trim() === "") return {};
  let parsed = null;
  try {
    parsed = JSON.parse(body.text);
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) refuse(400, "Control body must be a JSON object.");
  return parsed;
}

/** Any product, listed or not, by website SKU then custom_sku. */
function controlRecord(state, sku) {
  if (typeof sku !== "string" || sku.trim() === "") refuse(400, "sku is required.");
  const value = sku.trim();
  const record = state.catalog.find((r) => r.sku === value) ?? state.catalog.find((r) => r.custom_sku === value);
  if (!record) refuse(404, `No product with website SKU or custom_sku ${value}.`);
  return record;
}

const isTwoDecimalAmount = (value) => isAmount(value) && value >= 0 && microsOf(value) % 10_000n === 0n;

function listingSummary(record, held) {
  const stock = stockOf(record, held);
  return {
    sku: record.sku,
    custom_sku: record.custom_sku,
    name: record.name,
    listed: isListed(record),
    active: record.active,
    fee: record.isFee,
    stocked: record.stocked,
    onHand: record.onHand,
    held: record.sku ? (held.get(record.sku) ?? 0) : 0,
    available: stock.available,
    in_stock: stock.in_stock,
    backorderable: record.backorderable,
    orderable: stock.orderable,
    webPrice: dollars(record.webPriceCents),
    tillPrice: dollars(record.tillPriceCents),
    updated_at: record.updated_at,
  };
}

function stateSummary(state) {
  const held = heldBySku(state);
  return {
    channel: { code: CHANNEL_CODE, active: state.channelActive, switchOffAtNextOrder: state.channelOffAtNextOrder },
    outage: { ...state.outage },
    limits: { ...state.limits, windowSeconds: WINDOW_MS / 1000 },
    clock: { offsetSeconds: state.clockOffsetMs / 1000, now: isoNow(state) },
    api: { api_version: state.apiVersion, deprecated_after: state.deprecatedAfter },
    orders: state.orders.size,
    pendingRaceChanges: state.raceChanges.map((change) => ({
      sku: change.record.sku ?? change.record.custom_sku,
      available: change.available,
    })),
    pendingPreflightRaceChanges: state.preflightRaceChanges.map((change) => ({
      sku: change.record.sku ?? change.record.custom_sku,
      available: change.available,
    })),
    fixtures: FIXTURES,
    listings: state.catalog.map((record) => listingSummary(record, held)),
  };
}

function releaseHung(state) {
  for (const socket of state.hung) socket.destroy();
  state.hung.clear();
}

const fullOrder = (order) => ({ ...orderJson(order), exceptions: exceptionsJson(order) });

async function handleControl(mock, req, res, url) {
  const send = (status, body) =>
    writeJson(res, status, { "Cache-Control": "no-store", "X-Stand-In": STAND_IN }, { standIn: STAND_IN, ...body });
  try {
    if (!LOOPBACK.has(req.socket.remoteAddress ?? "")) refuse(403, "Stand-in control endpoints answer loopback callers only.");
    const state = mock.state;
    const parts = url.pathname.split("/").filter(Boolean).slice(1);
    const route = `${req.method} /${parts.join("/")}`;

    if (route === "POST /reset") {
      mock.reset();
      return send(200, { ok: true });
    }
    if (route === "GET /state") return send(200, { ok: true, state: stateSummary(state) });
    if (route === "GET /orders") return send(200, { ok: true, orders: [...state.orders.values()].map(fullOrder) });

    if (req.method === "POST" && parts.length === 3 && parts[0] === "orders" && parts[2] === "status") {
      const body = await controlBody(req);
      let externalId = "";
      try {
        externalId = decodeURIComponent(parts[1]);
      } catch {
        refuse(400, "external_order_id is not valid percent-encoding.");
      }
      const order = state.orders.get(externalId);
      if (!order) refuse(404, `No order ${externalId}.`);
      const next = body.status;
      if (!TRANSITIONS[order.status].includes(next)) {
        refuse(409, `Kaissa does not move an order from ${order.status} to ${String(next)}.`);
      }
      if (next === "fulfilled") {
        // The hold becomes a sale: the quantity leaves the shelf.
        for (const line of order.lines) {
          const listing = state.catalog.find((r) => r.sku === line.channel_sku);
          if (listing?.stocked) listing.onHand = Math.max(0, listing.onHand - line.quantity);
        }
      }
      const now = isoNow(state);
      order.status = next;
      order[`${next}_at`] = now;
      order.updated_at = now;
      return send(200, { ok: true, order: fullOrder(order) });
    }

    if (route === "POST /channel") {
      const body = await controlBody(req);
      if (typeof body.active !== "boolean") refuse(400, "active must be true or false.");
      if (body.midRequest === true) {
        if (body.active) refuse(400, "midRequest needs active: false.");
        state.channelActive = true;
        state.channelOffAtNextOrder = true;
      } else {
        state.channelActive = body.active;
        state.channelOffAtNextOrder = false;
      }
      return send(200, { ok: true, channel: stateSummary(state).channel });
    }

    if (route === "POST /stock") {
      const body = await controlBody(req);
      const record = controlRecord(state, body.sku);
      if (!record.stocked) refuse(400, `${record.sku ?? record.custom_sku} is not stocked, so it has no stock to set.`);
      if (!Number.isInteger(body.available) || body.available < 0) refuse(400, "available must be a whole number, 0 or more.");
      const pending = body.afterPreflight === true;
      const pendingBefore = body.beforePreflight === true;
      if (pending && pendingBefore) refuse(400, "Use afterPreflight or beforePreflight, not both.");
      if (pending) state.raceChanges.push({ record, available: body.available });
      else if (pendingBefore) state.preflightRaceChanges.push({ record, available: body.available });
      else applyStock(state, record, body.available);
      return send(200, { ok: true, pending, pendingBefore, listing: listingSummary(record, heldBySku(state)) });
    }

    if (route === "POST /outage") {
      const body = await controlBody(req);
      const mode = String(body.mode);
      if (!OUTAGE_MODES.includes(mode)) refuse(400, `mode must be one of: ${OUTAGE_MODES.join(", ")}.`);
      const routeName = body.route ?? null;
      if (routeName !== null && !KNOWN_ROUTES.includes(routeName)) refuse(400, `route must be one of: ${KNOWN_ROUTES.join(", ")}.`);
      if (body.count != null && !(Number.isInteger(body.count) && body.count > 0)) refuse(400, "count must be a whole number, 1 or more.");
      if (body.retryAfterSeconds != null && !(Number.isInteger(body.retryAfterSeconds) && body.retryAfterSeconds >= 0)) {
        refuse(400, "retryAfterSeconds must be a whole number, 0 or more.");
      }
      if (mode !== "hang") releaseHung(state);
      if (mode === "up") {
        Object.assign(state.outage, { mode: "up", route: null, remaining: null });
      } else {
        Object.assign(state.outage, {
          mode,
          route: routeName,
          remaining: body.count ?? null,
          retryAfterSeconds: body.retryAfterSeconds ?? 2,
        });
      }
      return send(200, { ok: true, outage: { ...state.outage } });
    }

    if (route === "POST /price") {
      const body = await controlBody(req);
      const record = controlRecord(state, body.sku);
      if (body.webPrice === null) record.webPriceCents = null;
      else if (isTwoDecimalAmount(body.webPrice)) record.webPriceCents = centsOf(body.webPrice);
      else refuse(400, "webPrice must be dollars with at most two decimals, or null.");
      return send(200, { ok: true, listing: listingSummary(record, heldBySku(state)) });
    }

    if (route === "POST /listing") {
      const body = await controlBody(req);
      const record = controlRecord(state, body.sku);
      if (body.active !== undefined) {
        if (typeof body.active !== "boolean") refuse(400, "active must be true or false.");
        record.active = body.active;
      }
      if (body.backorderable !== undefined) {
        if (typeof body.backorderable !== "boolean") refuse(400, "backorderable must be true or false.");
        if (body.backorderable && !record.stocked) refuse(400, "A product that is not stocked cannot be backorderable.");
        record.backorderable = body.backorderable;
      }
      return send(200, { ok: true, listing: listingSummary(record, heldBySku(state)) });
    }

    if (route === "POST /product") {
      const body = await controlBody(req);
      const record = controlRecord(state, body.sku);
      // Any text, markup included: hard rule 9 says the website renders it as text.
      if (body.name !== undefined) {
        if (typeof body.name !== "string" || body.name.trim() === "") refuse(400, "name must be a non-empty string.");
        record.name = body.name;
      }
      if (body.tillPrice !== undefined) {
        if (!isTwoDecimalAmount(body.tillPrice)) refuse(400, "tillPrice must be dollars with at most two decimals.");
        record.tillPriceCents = centsOf(body.tillPrice);
      }
      record.updated_at = isoNow(state);
      return send(200, { ok: true, listing: listingSummary(record, heldBySku(state)) });
    }

    if (route === "POST /limits") {
      const body = await controlBody(req);
      for (const field of ["perKey", "perIp", "rejectedPerIp"]) {
        if (body[field] === undefined) continue;
        if (!Number.isInteger(body[field]) || body[field] < 1) refuse(400, `${field} must be a whole number, 1 or more.`);
        state.limits[field] = body[field];
      }
      state.windows.clear();
      return send(200, { ok: true, limits: { ...state.limits } });
    }

    if (route === "POST /clock") {
      const body = await controlBody(req);
      if (!isAmount(body.advanceSeconds) || body.advanceSeconds < 0) refuse(400, "advanceSeconds must be a number, 0 or more.");
      state.clockOffsetMs += Math.round(body.advanceSeconds * 1000);
      return send(200, { ok: true, clock: stateSummary(state).clock });
    }

    if (route === "POST /api") {
      const body = await controlBody(req);
      if (body.api_version !== undefined) {
        if (typeof body.api_version !== "string" || !/^\d+\.\d+\.\d+$/.test(body.api_version)) {
          refuse(400, "api_version must look like 1.0.0.");
        }
        state.apiVersion = body.api_version;
      }
      if (body.deprecated_after !== undefined) {
        if (body.deprecated_after !== null && typeof body.deprecated_after !== "string") {
          refuse(400, "deprecated_after must be a string or null.");
        }
        state.deprecatedAfter = body.deprecated_after;
      }
      return send(200, { ok: true, api: stateSummary(state).api });
    }

    refuse(404, `No stand-in control route ${route}.`);
  } catch (err) {
    if (err instanceof Aborted) return;
    if (err instanceof ControlError) return send(err.status, { ok: false, error: err.message, routes: CONTROL_ROUTES });
    console.error(`[${STAND_IN}] unhandled control error:`, err);
    return send(500, { ok: false, error: "Unhandled error in a stand-in control route." });
  }
}

/* ── the one product image (Supabase-style public storage URL) ─────────────── */

const STORAGE_PREFIX = "/storage/v1/object/public/product-images/";
let pngCache = null;

/** A plain 64 x 64 swatch in Panel 2 (#1B2027). Built once with zlib: no image files, no dependencies. */
function productPng() {
  if (pngCache) return pngCache;
  const size = 64;
  const row = Buffer.alloc(1 + size * 3);
  for (let x = 0; x < size; x += 1) row.set([0x1b, 0x20, 0x27], 1 + x * 3);
  const chunk = (type, data) => {
    const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const out = Buffer.alloc(8 + typed.length);
    out.writeUInt32BE(data.length, 0);
    typed.copy(out, 4);
    out.writeUInt32BE(crc32(typed), 4 + typed.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolour RGB
  pngCache = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(new Array(size).fill(row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return pngCache;
}

function handleStorage(mock, req, res, url) {
  const record = mock.state.catalog.find((r) => r.image_url !== null && new URL(r.image_url).pathname === url.pathname);
  if (req.method !== "GET" || !record) {
    writeJson(res, 404, { "X-Stand-In": STAND_IN }, { statusCode: "404", error: "not_found", message: "Object not found" });
    return;
  }
  const png = productPng();
  res.writeHead(200, { "Content-Type": "image/png", "Content-Length": png.length, "Cache-Control": "public, max-age=3600" });
  res.end(png);
}

/* ── server ───────────────────────────────────────────────────────────────── */

function createHandler(mock) {
  return (req, res) => {
    const url = new URL(req.url ?? "/", "http://stand-in.invalid");
    if (!mock.quiet) {
      const started = Date.now();
      // Method, path, status, code and requestId only. Never the Authorization header.
      res.on("finish", () => {
        const code = res.standInCode ? ` ${res.standInCode}` : "";
        const requestId = res.getHeader("X-Request-Id") ?? "-";
        console.log(`[${STAND_IN}] ${req.method} ${url.pathname}${url.search} ${res.statusCode}${code} ${requestId} ${Date.now() - started}ms`);
      });
    }
    if (!mock.state) {
      writeJson(res, 503, { "X-Stand-In": STAND_IN }, { message: "Stand-in is still starting." });
      return;
    }
    let work;
    if (url.pathname === "/__mock" || url.pathname.startsWith("/__mock/")) work = handleControl(mock, req, res, url);
    else if (url.pathname.startsWith(STORAGE_PREFIX)) work = handleStorage(mock, req, res, url);
    else if (url.pathname === PREFIX || url.pathname.startsWith(`${PREFIX}/`)) work = handleStorefront(mock, req, res, url);
    // A wrong base URL: the gateway answers, not the function, so there is no Kaissa envelope.
    else work = writeJson(res, 404, { "X-Stand-In": STAND_IN }, { message: "no Route matched with those values" });
    Promise.resolve(work).catch((err) => {
      console.error(`[${STAND_IN}] request crashed:`, err);
      if (!res.headersSent) writeJson(res, 500, { "X-Stand-In": STAND_IN }, { message: "Stand-in crashed." });
    });
  };
}

function envInt(name, fallback, min = 0) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (Number.isInteger(value) && value >= min) return value;
  console.warn(`[${STAND_IN}] ignoring ${name}=${raw}: not a whole number, ${min} or more. Using ${fallback}.`);
  return fallback;
}

/**
 * Start the stand-in. Resolves once it is listening.
 * @param {{ host?: string, port?: number, ratePerMin?: number, ipRatePerMin?: number, rejectedPerMin?: number, quiet?: boolean }} [options]
 */
export async function startMockServer(options = {}) {
  const config = {
    host: options.host ?? "127.0.0.1",
    port: options.port ?? envInt("KAISSA_MOCK_PORT", 54321),
    ratePerMin: options.ratePerMin ?? envInt("KAISSA_MOCK_RATE_PER_MIN", 120, 1),
    ipRatePerMin: options.ipRatePerMin ?? envInt("KAISSA_MOCK_IP_RATE_PER_MIN", 300, 1),
    rejectedPerMin: options.rejectedPerMin ?? envInt("KAISSA_MOCK_REJECTED_PER_MIN", 20, 1),
    origin: null,
  };
  const mock = { state: null, quiet: options.quiet ?? process.env.KAISSA_MOCK_QUIET === "1", reset: () => {} };
  const server = http.createServer(createHandler(mock));
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address();
  config.origin = `http://${config.host}:${port}`;
  mock.reset = () => {
    if (mock.state) releaseHung(mock.state);
    mock.state = createState(config);
  };
  mock.reset();
  return {
    origin: config.origin,
    baseUrl: `${config.origin}${PREFIX}`,
    port,
    config,
    close: () =>
      new Promise((resolve) => {
        releaseHung(mock.state);
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function invokedDirectly() {
  if (!process.argv[1]) return false;
  const self = fileURLToPath(import.meta.url);
  const entry = path.resolve(process.argv[1]);
  return process.platform === "win32" ? self.toLowerCase() === entry.toLowerCase() : self === entry;
}

if (invokedDirectly()) {
  let running;
  try {
    running = await startMockServer();
  } catch (err) {
    console.error(`[${STAND_IN}] could not start: ${err.message}`);
    process.exit(1);
  }
  const { config } = running;
  const keyLines = Object.entries(MOCK_KEYS).map(([key, scopes]) => `    ${key.padEnd(26)} ${scopes.join(" ")}`);
  console.log(
    [
      `[${STAND_IN}] STAND-IN Kaissa storefront API. This is NOT Kaissa: local development and tests only.`,
      `[${STAND_IN}] Listening on ${running.baseUrl}`,
      `[${STAND_IN}] Keys (they exist only in this stand-in):`,
      ...keyLines,
      `[${STAND_IN}] Limits: ${config.ratePerMin}/min per key, ${config.ipRatePerMin}/min per IP, ${config.rejectedPerMin} rejected keys/min per IP, fixed 60 s windows`,
      `[${STAND_IN}] Controls: ${running.origin}/__mock/state (not part of Kaissa; see scripts/kaissa-mock/README.md)`,
    ].join("\n"),
  );
  const stop = () => running.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
