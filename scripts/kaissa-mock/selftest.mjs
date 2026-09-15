#!/usr/bin/env node
/**
 * Selftest for the STAND-IN Kaissa storefront API (kaissa-mock). Not Kaissa.
 *
 * Starts server.mjs as a child process on a free port, exercises every
 * behaviour with raw fetch, prints PASS/FAIL per check and a total, exits
 * non-zero on any failure, and always stops the child.
 *
 *   node scripts/kaissa-mock/selftest.mjs      (npm run kaissa:mock:selftest)
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PREFIX = "/functions/v1/storefront-api";
const KEY = Object.freeze({ all: "mock-key-all-scopes", read: "mock-key-read-only", noRead: "mock-key-no-orders-read" });
const FX = Object.freeze({
  backorderable: "BRL-CF-2356018",
  unorderable: "KSL-VEC-2454518",
  onlyTwo: "HLD-KVA-2555520",
  service: "SVC-MOUNT-BALANCE",
  nullSkuCustom: "ACC-VCAP-4",
  noWebPrice: "TRC-A3-2256517",
  belowTill: "TRC-W1-2256517",
  collision: "ZTK-SNL-1856515",
  collisionTarget: "TRC-W1-1856515",
  fee: "FEE-ON-TIRE-RECYCLE",
});
const SEED_TIRES = JSON.parse(readFileSync(path.resolve(HERE, "..", "..", "src", "db", "seed-data", "tires.json"), "utf8"));
const seedPrice = (sku) => SEED_TIRES.find((t) => t.sku === sku).priceCents;

let ORIGIN = "";
let BASE = "";
let passed = 0;
const failures = [];

function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`PASS  ${name}`);
    return true;
  }
  failures.push(name);
  const shown = detail === undefined ? "" : ` :: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`;
  console.log(`FAIL  ${name}${shown.slice(0, 600)}`);
  return false;
}

const isUuid = (value) => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const isIso = (value) => typeof value === "string" && !Number.isNaN(Date.parse(value));
const cents = (dollars) => Math.round(dollars * 100);

let ipSerial = 0;
const freshIp = () => {
  ipSerial += 1;
  return `10.${Math.floor(ipSerial / 250) % 250}.${ipSerial % 250}.7`;
};

async function call(method, route, { key = KEY.all, body, rawBody, headers = {}, ip, timeoutMs = 5000 } = {}) {
  const init = { method, headers: { ...headers }, signal: AbortSignal.timeout(timeoutMs) };
  if (key) init.headers.Authorization = `Bearer ${key}`;
  if (ip) init.headers["X-Forwarded-For"] = ip;
  if (rawBody !== undefined || body !== undefined) {
    init.body = rawBody !== undefined ? rawBody : JSON.stringify(body);
    init.headers["Content-Type"] = "application/json";
  }
  const res = await fetch(`${BASE}${route}`, init);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, text };
}

/** Resolves to the error thrown by fetch, or null if a response came back. */
async function callFails(method, route, options) {
  try {
    await call(method, route, options);
    return null;
  } catch (err) {
    return err;
  }
}

async function control(method, route, body) {
  const res = await fetch(`${ORIGIN}/__mock${route}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  return { status: res.status, json: await res.json() };
}

async function must(method, route, body) {
  const result = await control(method, route, body);
  if (result.status !== 200) throw new Error(`control ${method} ${route} -> ${result.status} ${JSON.stringify(result.json)}`);
  return result.json;
}

const reset = () => must("POST", "/reset");

function expectError(name, r, status, code) {
  const error = r.json?.error;
  return check(`${name} -> ${status} ${code}`, r.status === status && r.json?.success === false && error?.code === code, {
    status: r.status,
    body: r.text.slice(0, 400),
  });
}

function expectHeaders(name, r, { rateLimited }) {
  const h = r.headers;
  check(
    `${name}: X-Request-Id, X-Api-Version 1.0.0, application/json, no-store`,
    isUuid(h.get("x-request-id")) &&
      h.get("x-api-version") === "1.0.0" &&
      h.get("content-type") === "application/json" &&
      h.get("cache-control") === "no-store",
    Object.fromEntries(h),
  );
  if (rateLimited) {
    check(`${name}: X-RateLimit-Limit and X-RateLimit-Window-Seconds present`, h.has("x-ratelimit-limit") && h.get("x-ratelimit-window-seconds") === "60", Object.fromEntries(h));
  } else {
    check(`${name}: no X-RateLimit-* before a key verifies`, !h.has("x-ratelimit-limit") && !h.has("x-ratelimit-window-seconds"), Object.fromEntries(h));
  }
}

/* ── groups ───────────────────────────────────────────────────────────────── */

async function healthAndRouting() {
  await reset();
  for (const route of ["", "/", "/health"]) {
    const r = await call("GET", route, { key: null });
    check(`GET ${route || "(base)"} without a key -> 200 ok`, r.status === 200 && r.json?.success === true && r.json.ok === true, r.text);
    check(
      `GET ${route || "(base)"} envelope: requestId matches header, api_version 1.0.0, deprecated_after null`,
      isUuid(r.json?.requestId) && r.json.requestId === r.headers.get("x-request-id") && r.json.api_version === "1.0.0" && r.json.deprecated_after === null,
      r.json,
    );
    if (route === "/health") expectHeaders("GET /health", r, { rateLimited: false });
  }

  const diag = await call("GET", "/diagnostics", { key: null });
  check("GET /diagnostics from a server -> origin null with a CORS message", diag.status === 200 && diag.json?.origin === null && /CORS/.test(diag.json?.message ?? ""), diag.json);
  const diagOrigin = await call("GET", "/diagnostics", { key: null, headers: { Origin: "https://example.test" } });
  check("GET /diagnostics with Origin echoes it", diagOrigin.json?.origin === "https://example.test", diagOrigin.json);

  const opts = await call("OPTIONS", "/catalog", { key: null });
  check("OPTIONS -> 204", opts.status === 204, opts.status);

  for (const [method, route, key] of [
    ["GET", "/nope", KEY.all],
    ["GET", "/nope", null],
    ["POST", "/catalog", KEY.all],
    ["GET", "/availability", KEY.all],
    ["GET", "/catalog/a/b", KEY.all],
  ]) {
    const r = await call(method, route, { key });
    if (expectError(`${method} ${route} ${key ? "with" : "without"} key`, r, 404, "NF_ROUTE")) {
      const known = r.json.error.details?.known_routes;
      check(`${method} ${route}: details.known_routes lists the routes`, Array.isArray(known) && known.includes("POST /orders") && known.includes("GET /catalog/:sku"), known);
    }
  }

  const nf = await call("GET", "/nope");
  const e = nf.json?.error ?? {};
  check(
    "error body: success false inside error, class is the code prefix, message, userMessage, requestId = header, ISO timestamp",
    nf.json?.success === false &&
      e.success === false &&
      e.class === "NF_" &&
      typeof e.message === "string" &&
      typeof e.userMessage === "string" &&
      e.requestId === nf.headers.get("x-request-id") &&
      isIso(e.timestamp),
    nf.json,
  );
  expectHeaders("404 NF_ROUTE", nf, { rateLimited: false });

  const gateway = await fetch(`${ORIGIN}/functions/v1/not-storefront/catalog`);
  const gatewayBody = await gateway.json();
  check("path outside the base -> gateway 404 without a Kaissa envelope", gateway.status === 404 && gatewayBody.success === undefined, gatewayBody);
}

async function authentication() {
  await reset();
  const missing = await call("GET", "/catalog?limit=1", { key: null });
  expectError("GET /catalog without a key", missing, 401, "AUTH_002");
  expectHeaders("401 AUTH_002", missing, { rateLimited: false });
  expectError("GET /catalog with an unknown key", await call("GET", "/catalog?limit=1", { key: "not-a-key" }), 401, "AUTH_002");
  expectError(
    "GET /catalog with a malformed Authorization header",
    await call("GET", "/catalog?limit=1", { key: null, headers: { Authorization: "Token mock-key-all-scopes" } }),
    401,
    "AUTH_002",
  );
  expectError("POST /orders with the read-only key", await call("POST", "/orders", { key: KEY.read, body: {} }), 401, "AUTH_002");
  expectError("GET /orders/:id with the key lacking orders:read", await call("GET", "/orders/web-1", { key: KEY.noRead }), 401, "AUTH_002");
  const readOnlyAvailability = await call("POST", "/availability", { key: KEY.read, body: { skus: [FX.onlyTwo] } });
  check("POST /availability with the read-only key -> 200", readOnlyAvailability.status === 200, readOnlyAvailability.text);

  const ok = await call("GET", "/catalog?limit=3");
  check("GET /catalog?limit=3 with the key -> 200 with 3 products", ok.status === 200 && ok.json?.data?.length === 3, ok.text.slice(0, 300));
  expectHeaders("GET /catalog", ok, { rateLimited: true });
  check("default per-key limit from env is 120", ok.headers.get("x-ratelimit-limit") === "120", ok.headers.get("x-ratelimit-limit"));

  await must("POST", "/channel", { active: false });
  expectError("channel switched off: a good key stops verifying", await call("GET", "/catalog?limit=1"), 401, "AUTH_002");
  await must("POST", "/channel", { active: true });
  check("channel back on -> 200", (await call("GET", "/catalog?limit=1")).status === 200);
}

async function rateLimits() {
  await reset();
  const ip = freshIp();
  let statuses = [];
  for (let i = 0; i < 120; i += 1) statuses.push((await call("GET", "/catalog?limit=1", { ip })).status);
  check("default: 120 requests per key in a window -> all 200", statuses.every((s) => s === 200), statuses.filter((s) => s !== 200));
  const over = await call("GET", "/catalog?limit=1", { ip });
  expectError("default: request 121 on the key", over, 429, "RATE_001");
  const retryAfter = Number(over.headers.get("retry-after"));
  check("429 carries Retry-After in seconds (1-60)", Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60, over.headers.get("retry-after"));
  expectHeaders("429 per key", over, { rateLimited: true });
  check("another key on the same IP is not throttled by this key", (await call("GET", "/catalog?limit=1", { key: KEY.read, ip })).status === 200);
  await must("POST", "/clock", { advanceSeconds: 60 });
  check("next fixed window: the key works again", (await call("GET", "/catalog?limit=1", { ip })).status === 200);

  await reset();
  const shared = freshIp();
  statuses = [];
  for (const key of [KEY.all, KEY.read, KEY.noRead]) {
    for (let i = 0; i < 100; i += 1) statuses.push((await call("GET", "/catalog?limit=1", { key, ip: shared })).status);
  }
  check("default: 300 requests from one IP across three keys -> all 200", statuses.every((s) => s === 200), statuses.filter((s) => s !== 200).length);
  const ipOver = await call("GET", "/catalog?limit=1", { key: KEY.all, ip: shared });
  expectError("default: request 301 from the IP", ipOver, 429, "RATE_001");
  check("per-IP 429 has Retry-After and X-RateLimit-*", ipOver.headers.has("retry-after") && ipOver.headers.has("x-ratelimit-limit"), Object.fromEntries(ipOver.headers));
  check("a different IP is unaffected", (await call("GET", "/catalog?limit=1", { ip: freshIp() })).status === 200);
  check("/health does not count against a throttled IP", (await call("GET", "/health", { key: null, ip: shared })).status === 200);

  await reset();
  const bad = freshIp();
  statuses = [];
  for (let i = 0; i < 20; i += 1) statuses.push((await call("GET", "/catalog?limit=1", { key: `wrong-${i}`, ip: bad })).status);
  check("default: 20 rejected keys from one IP -> 401 each", statuses.every((s) => s === 401), statuses);
  const blocked = await call("GET", "/catalog?limit=1", { key: "wrong-21", ip: bad });
  expectError("rejected key 21 from the IP", blocked, 429, "RATE_001");
  check("rejected-keys 429 has Retry-After", blocked.headers.has("retry-after"), Object.fromEntries(blocked.headers));
  expectHeaders("rejected-keys 429", blocked, { rateLimited: false });
  expectError("a good key from the blocked IP in the same window", await call("GET", "/catalog?limit=1", { ip: bad }), 429, "RATE_001");
  check("a good key from another IP -> 200", (await call("GET", "/catalog?limit=1", { ip: freshIp() })).status === 200);
  const scoped = freshIp();
  for (let i = 0; i < 19; i += 1) await call("GET", "/catalog?limit=1", { key: `wrong-${i}`, ip: scoped });
  expectError("a key missing the route's scope", await call("POST", "/orders", { key: KEY.read, body: {}, ip: scoped }), 401, "AUTH_002");
  expectError("that scope failure counted as rejected key 20: the next request from the IP", await call("GET", "/catalog?limit=1", { ip: scoped }), 429, "RATE_001");
  await must("POST", "/clock", { advanceSeconds: 60 });
  check("next window: the good key from that IP works", (await call("GET", "/catalog?limit=1", { ip: bad })).status === 200);

  await must("POST", "/limits", { perKey: 2 });
  const limited = [];
  for (let i = 0; i < 3; i += 1) limited.push(await call("GET", "/catalog?limit=1", { ip: freshIp() }));
  check("POST /__mock/limits perKey 2: third request -> 429 with X-RateLimit-Limit 2", limited[2].status === 429 && limited[2].headers.get("x-ratelimit-limit") === "2", limited.map((r) => r.status));
}

const PRODUCT_KEYS = ["id", "sku", "custom_sku", "name", "brand", "category", "subcategory", "price", "currency", "attributes",
  "tire_size", "season", "load_index", "speed_rating", "unit_of_measure", "stocked", "image_url", "available", "in_stock",
  "backorderable", "orderable", "updated_at"];
const ALLOWED_ATTRIBUTES = ["tire_size", "season", "load_index", "speed_rating", "tire_class", "rim_diameter", "model"];
const ORDER_KEYS = ["id", "external_order_id", "order_number", "status", "currency", "subtotal", "shipping_total", "tax_total",
  "grand_total", "channel_reported_total", "customer_name", "customer_email", "placed_at", "accepted_at", "fulfilled_at",
  "cancelled_at", "returned_at", "created_at", "updated_at", "online_order_lines"];
const LINE_KEYS = ["channel_sku", "description", "quantity", "unit_price", "line_total", "product_catalog_id"];
const sameKeys = (value, keys) => Boolean(value) && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());

/** A correctly calculated body, section 7: cents, tax rounded once on the order total. */
function orderBody(externalId, lines, extra = {}) {
  const subtotal = lines.reduce((sum, line) => sum + cents(line.unit_price) * line.quantity, 0);
  const tax = Math.round((subtotal * 1300) / 10_000);
  return {
    external_order_id: externalId,
    placed_at: "2026-09-10T14:05:00Z",
    customer: { name: "Sarah Brown", email: "sarah@example.ca" },
    lines,
    shipping_total: 0,
    tax_total: tax / 100,
    channel_total: (subtotal + tax) / 100,
    ...extra,
  };
}

async function listAll(query) {
  const rows = [];
  let cursor = null;
  let last = null;
  for (let pages = 0; pages < 20; pages += 1) {
    const r = await call("GET", `/catalog?limit=100${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    if (r.status !== 200) throw new Error(`paging failed: ${r.status} ${r.text.slice(0, 200)}`);
    rows.push(...r.json.data);
    last = r.json.page;
    cursor = last.next_cursor;
    if (!last.has_more) break;
  }
  return { rows, last };
}

async function catalogue() {
  await reset();
  const listed = (await must("GET", "/state")).state.listings.filter((l) => l.listed);

  const first = await call("GET", "/catalog");
  const page = first.json?.page;
  check(
    "GET /catalog: default limit 25, count, has_more, page.next_cursor",
    first.status === 200 && page?.limit === 25 && page.count === 25 && first.json.data.length === 25 && page.has_more === true && typeof page.next_cursor === "string",
    page,
  );
  check("GET /catalog: channel in the envelope", first.json?.channel === "WEB", first.json?.channel);
  const sample = first.json?.data?.[0];
  check("product has exactly the section 4 fields", sameKeys(sample, PRODUCT_KEYS) && isUuid(sample.id) && sample.currency === "CAD" && isIso(sample.updated_at), sample);

  const clamped = await call("GET", "/catalog?limit=500");
  check("limit=500 is silently clamped to 100", clamped.status === 200 && clamped.json.page.limit === 100 && clamped.json.data.length === 100, clamped.json?.page);
  for (const bad of ["0", "-1", "abc", "2.5"]) expectError(`limit=${bad}`, await call("GET", `/catalog?limit=${bad}`), 400, "VAL_LIMIT");
  expectError("cursor=garbage", await call("GET", "/catalog?cursor=garbage"), 400, "VAL_CURSOR");

  const { rows: all, last } = await listAll("");
  check("paging returns every listed product exactly once", all.length === listed.length && new Set(all.map((p) => p.id)).size === all.length, { got: all.length, listed: listed.length });
  check("last page: has_more false, next_cursor null", last?.has_more === false && last.next_cursor === null, last);
  check("sorted by name, then id", all.every((p, i) => i === 0 || all[i - 1].name < p.name || (all[i - 1].name === p.name && all[i - 1].id < p.id)));
  check("fees are never listed", !all.some((p) => p.sku === FX.fee || p.category === "Fees"));
  const nullSku = all.find((p) => p.custom_sku === FX.nullSkuCustom);
  check("a product with sku null is still listed", nullSku !== undefined && nullSku.sku === null, nullSku);
  check("attributes only carry the allowed keys", all.every((p) => Object.keys(p.attributes).every((k) => ALLOWED_ATTRIBUTES.includes(k))));
  check("prices are JSON numbers", all.every((p) => p.price === null || typeof p.price === "number"));

  const bySku = new Map(all.filter((p) => p.sku).map((p) => [p.sku, p]));
  const bo = bySku.get(FX.backorderable);
  check(`${FX.backorderable}: backorderable, available 0, in_stock false, orderable true`, bo?.stocked === true && bo.backorderable === true && bo.available === 0 && bo.in_stock === false && bo.orderable === true, bo);
  const un = bySku.get(FX.unorderable);
  check(`${FX.unorderable}: stocked, not backorderable, available 0, orderable false, still listed`, un?.stocked === true && un.backorderable === false && un.available === 0 && un.in_stock === false && un.orderable === false, un);
  const two = bySku.get(FX.onlyTwo);
  check(`${FX.onlyTwo}: available 2, in_stock true, orderable true`, two?.available === 2 && two.in_stock === true && two.orderable === true, two);
  const svc = bySku.get(FX.service);
  check(`${FX.service}: stocked false, available null, in_stock true, orderable true`, svc?.stocked === false && svc.available === null && svc.in_stock === true && svc.orderable === true && svc.backorderable === false, svc);
  const noWeb = bySku.get(FX.noWebPrice);
  check(`${FX.noWebPrice}: catalogue price is the till price, $10 over the demo price`, noWeb !== undefined && cents(noWeb.price) === seedPrice(FX.noWebPrice) + 1000, noWeb?.price);
  const below = bySku.get(FX.belowTill);
  check(`${FX.belowTill}: catalogue price is the web price, not the higher till price`, below !== undefined && cents(below.price) === seedPrice(FX.belowTill), below?.price);
  const plain = bySku.get("TRC-W1-1956515");
  check("a regular tire: price = seed priceCents, available = seed stock", plain !== undefined && cents(plain.price) === 13495 && plain.available === 32, plain);

  if (check(`${FX.belowTill} has an image_url; no other listing does`, typeof below?.image_url === "string" && all.filter((p) => p.image_url !== null).length === 1)) {
    const image = await fetch(below.image_url);
    const bytes = Buffer.from(await image.arrayBuffer());
    check("image_url serves a PNG without a key", image.status === 200 && image.headers.get("content-type") === "image/png" && bytes.subarray(1, 4).toString("ascii") === "PNG", image.status);
  }

  const q = await call("GET", "/catalog?limit=100&q=TORCH");
  check("q: case-insensitive substring on name or brand", q.json?.data.length > 0 && q.json.data.every((p) => `${p.name} ${p.brand}`.toLowerCase().includes("torch")), q.json?.data.length);
  const qName = await call("GET", "/catalog?limit=100&q=coldfront");
  check("q matches inside the name", qName.json?.data.length > 0 && qName.json.data.every((p) => p.name.includes("Coldfront")), qName.json?.data.length);
  const brand = await call("GET", "/catalog?limit=100&brand=torch");
  check("brand: case-insensitive exact match", brand.json?.data.length > 0 && brand.json.data.every((p) => p.brand === "Torch"));
  check("brand is exact, not a substring", (await call("GET", "/catalog?brand=torc")).json?.data.length === 0);
  const size = await call("GET", `/catalog?limit=100&tire_size=${encodeURIComponent("225/65r17")}`);
  check("tire_size: case-insensitive exact match", size.json?.data.length > 0 && size.json.data.every((p) => p.tire_size === "225/65R17"), size.json?.data.length);
  const season = await call("GET", "/catalog?limit=100&season=WINTER");
  check("season filter", season.json?.data.length > 0 && season.json.data.every((p) => p.season === "winter"));
  const index = await call("GET", "/catalog?limit=100&load_index=102&speed_rating=h");
  check("load_index and speed_rating filters combine", index.json?.data.length > 0 && index.json.data.every((p) => p.load_index === "102" && p.speed_rating === "H"));
  const services = await call("GET", "/catalog?limit=100&category=services");
  check("category filter", services.json?.data.some((p) => p.sku === FX.service) && services.json.data.every((p) => p.category === "Services"));

  const { rows: inStock } = await listAll("&in_stock=true");
  check(
    "in_stock=true hides backorderable listings and services",
    inStock.length > 0 && inStock.every((p) => p.stocked && !p.backorderable && p.available > 0) && !inStock.some((p) => p.sku === FX.backorderable || p.sku === FX.service),
    inStock.length,
  );

  expectError("updated_since=not-a-date", await call("GET", "/catalog?updated_since=not-a-date"), 400, "VAL_UPDATED_SINCE");
  check("updated_since in the future returns nothing", (await call("GET", "/catalog?updated_since=2100-01-01T00:00:00Z")).json?.data.length === 0);
  const latest = Math.max(...all.map((p) => Date.parse(p.updated_at)));
  let clockNow = Date.parse((await must("GET", "/state")).state.clock.now);
  if (clockNow <= latest) {
    await must("POST", "/clock", { advanceSeconds: Math.ceil((latest - clockNow) / 1000) + 5 });
    clockNow = Date.parse((await must("GET", "/state")).state.clock.now);
  }
  const since = encodeURIComponent(new Date(clockNow - 1).toISOString());
  await must("POST", "/price", { sku: FX.onlyTwo, webPrice: 379.95 });
  await must("POST", "/stock", { sku: FX.onlyTwo, available: 9 });
  await must("POST", "/listing", { sku: FX.onlyTwo, backorderable: true });
  const unseen = await call("GET", `/catalog?updated_since=${since}`);
  check("updated_since does not see web price, stock or backorderable changes", unseen.json?.data.length === 0, unseen.json?.data.map((p) => p.sku));
  await must("POST", "/product", { sku: FX.onlyTwo, name: "Halden Kvartal AW <b>255/55R20</b>" });
  const seen = await call("GET", `/catalog?updated_since=${since}`);
  check("updated_since sees a change to the product record (name kept verbatim)", seen.json?.data.length === 1 && seen.json.data[0].sku === FX.onlyTwo && seen.json.data[0].name.includes("<b>"), seen.json?.data);
  await must("POST", "/listing", { sku: FX.onlyTwo, active: false });
  check("an inactive listing is not listed", !(await call("GET", "/catalog?limit=100&q=kvartal")).json.data.some((p) => p.sku === FX.onlyTwo));
}

async function catalogueOne() {
  await reset();
  const one = await call("GET", `/catalog/${encodeURIComponent(FX.belowTill)}`);
  check("GET /catalog/:sku -> 200 { channel, product }", one.status === 200 && one.json?.channel === "WEB" && one.json.product?.sku === FX.belowTill && sameKeys(one.json.product, PRODUCT_KEYS), one.text.slice(0, 200));
  const collision = await call("GET", `/catalog/${FX.collisionTarget}`);
  check("the website SKU wins over another product's custom_sku", collision.json?.product?.sku === FX.collisionTarget, collision.json?.product?.sku);
  const custom = (await call("GET", `/catalog/${FX.unorderable}`)).json?.product?.custom_sku;
  const byCustom = await call("GET", `/catalog/${encodeURIComponent(custom ?? "missing")}`);
  check("falls back to custom_sku", byCustom.json?.product?.sku === FX.unorderable, { custom, got: byCustom.json?.product?.sku });
  const nullSku = await call("GET", `/catalog/${FX.nullSkuCustom}`);
  check("the sku-null product is reachable by its custom_sku", nullSku.status === 200 && nullSku.json.product.sku === null, nullSku.text.slice(0, 200));
  expectError("GET /catalog/<fee>", await call("GET", `/catalog/${FX.fee}`), 404, "NF_SKU");
  expectError("GET /catalog/<unknown>", await call("GET", "/catalog/NOPE-123"), 404, "NF_SKU");
  expectError("GET /catalog/%20", await call("GET", "/catalog/%20"), 400, "VAL_SKU");
  await must("POST", "/listing", { sku: FX.belowTill, active: false });
  expectError("GET /catalog/<inactive listing>", await call("GET", `/catalog/${FX.belowTill}`), 404, "NF_SKU");
}

async function availability() {
  await reset();
  const sent = [FX.backorderable, "NOPE-1", FX.onlyTwo, FX.backorderable, FX.service, FX.noWebPrice, FX.fee, FX.unorderable];
  const r = await call("POST", "/availability", { body: { skus: sent } });
  const rows = r.json?.data ?? [];
  check("POST /availability -> 200 { channel, data, unknown_skus }", r.status === 200 && r.json.channel === "WEB" && Array.isArray(r.json.unknown_skus), r.text.slice(0, 300));
  expectHeaders("POST /availability", r, { rateLimited: true });
  check(
    "duplicates removed, order kept",
    JSON.stringify(rows.map((row) => row.sku)) === JSON.stringify([FX.backorderable, "NOPE-1", FX.onlyTwo, FX.service, FX.noWebPrice, FX.fee, FX.unorderable]),
    rows.map((row) => row.sku),
  );
  check("unknown_skus lists the unknown SKU and the fee", JSON.stringify(r.json?.unknown_skus) === JSON.stringify(["NOPE-1", FX.fee]), r.json?.unknown_skus);
  check(
    "unknown row is exactly { sku, known:false, product_id:null, stocked:null, available:0, in_stock:false, backorderable:false, orderable:false }",
    JSON.stringify(rows[1]) === JSON.stringify({ sku: "NOPE-1", known: false, product_id: null, stocked: null, available: 0, in_stock: false, backorderable: false, orderable: false }),
    rows[1],
  );
  const [bo, , two, svc, noWeb, , un] = rows;
  check(
    "known row has exactly the section 4 fields",
    bo?.known === true && isUuid(bo.product_id) && sameKeys(bo, ["sku", "known", "product_id", "price", "stocked", "available", "in_stock", "backorderable", "orderable"]),
    bo,
  );
  check("backorderable row: available 0, in_stock false, orderable true", bo?.available === 0 && bo.in_stock === false && bo.backorderable === true && bo.orderable === true, bo);
  check("only-2 row: available 2, price = the web price", two?.available === 2 && cents(two.price) === seedPrice(FX.onlyTwo), two);
  check("service row: stocked false, available null, in_stock true, orderable true", svc?.stocked === false && svc.available === null && svc.in_stock === true && svc.orderable === true, svc);
  check("no-web-price row: price null although the catalogue shows the till price", noWeb?.known === true && noWeb.price === null, noWeb);
  check("unorderable row: known, available 0, orderable false", un?.known === true && un.orderable === false && un.available === 0, un);

  expectError("skus []", await call("POST", "/availability", { body: { skus: [] } }), 400, "VAL_SKUS");
  expectError("skus missing", await call("POST", "/availability", { body: {} }), 400, "VAL_SKUS");
  expectError("skus with an empty string", await call("POST", "/availability", { body: { skus: [""] } }), 400, "VAL_SKUS");
  const many = Array.from({ length: 201 }, (_, i) => `SKU-${i}`);
  expectError("201 SKUs", await call("POST", "/availability", { body: { skus: many } }), 400, "VAL_SKUS_MAX");
  const max = await call("POST", "/availability", { body: { skus: many.slice(0, 200) } });
  check("200 SKUs -> 200 with 200 rows", max.status === 200 && max.json.data.length === 200 && max.json.unknown_skus.length === 200, max.status);
  expectError("availability body not JSON", await call("POST", "/availability", { rawBody: "{" }), 400, "VAL_JSON");
  expectError("availability body over 32 KB", await call("POST", "/availability", { body: { skus: [FX.onlyTwo], pad: "x".repeat(33 * 1024) } }), 413, "VAL_SIZE");
  const nearLimit = await call("POST", "/availability", { body: { skus: [FX.onlyTwo], pad: "x".repeat(31 * 1024) } });
  check("availability body just under 32 KB -> 200", nearLimit.status === 200, nearLimit.status);

  await must("POST", "/stock", { sku: FX.onlyTwo, available: 0 });
  const zero = (await call("POST", "/availability", { body: { skus: [FX.onlyTwo] } })).json?.data?.[0];
  check("stock set to 0 -> in_stock false, orderable false", zero?.available === 0 && zero.in_stock === false && zero.orderable === false, zero);
  await must("POST", "/price", { sku: FX.onlyTwo, webPrice: null });
  const priceless = (await call("POST", "/availability", { body: { skus: [FX.onlyTwo] } })).json?.data?.[0];
  check("web price cleared -> availability price null", priceless?.price === null, priceless);
}

async function orders() {
  await reset();
  const twoPrice = seedPrice(FX.onlyTwo) / 100;
  const body = orderBody(
    "web-selftest-1",
    [
      { sku: FX.onlyTwo, quantity: 2, unit_price: twoPrice },
      { sku: FX.service, quantity: 2, unit_price: 34.95, description: "Preferred time: Saturday 10:00" },
    ],
    { customer: { name: "  Sarah Brown  ", email: "sarah@example.ca", first_name: "Sarah", last_name: "Brown", phone: "905-555-0100" } },
  );
  const created = await call("POST", "/orders", { body });
  const order = created.json?.order;
  check("POST /orders -> 201, idempotent_replay false, status received", created.status === 201 && created.json.idempotent_replay === false && order?.status === "received" && created.json.channel === "WEB", created.text.slice(0, 400));
  expectHeaders("POST /orders 201", created, { rateLimited: true });
  const subtotal = seedPrice(FX.onlyTwo) * 2 + 3495 * 2;
  const tax = Math.round((subtotal * 1300) / 10_000);
  check(
    "totals: subtotal, shipping 0, tax, grand_total, channel_reported_total",
    order !== undefined && cents(order.subtotal) === subtotal && order.shipping_total === 0 && cents(order.tax_total) === tax && cents(order.grand_total) === subtotal + tax && cents(order.channel_reported_total) === subtotal + tax,
    order && [order.subtotal, order.tax_total, order.grand_total, order.channel_reported_total],
  );
  check("a correctly calculated order has no exceptions, so no total_mismatch", Array.isArray(created.json?.exceptions) && created.json.exceptions.length === 0, created.json?.exceptions);
  check("order_number is OC-WEB- + external_order_id", order?.order_number === "OC-WEB-web-selftest-1", order?.order_number);
  check("order has exactly the section 4 fields", sameKeys(order, ORDER_KEYS), Object.keys(order ?? {}));
  check(
    "customer name trimmed, email kept; first_name, last_name, phone dropped",
    order?.customer_name === "Sarah Brown" && order.customer_email === "sarah@example.ca" && !created.text.includes("905-555-0100") && !created.text.includes("first_name"),
    order && [order.customer_name, order.customer_email],
  );
  const [l1, l2] = order?.online_order_lines ?? [];
  check(
    "lines: channel_sku, quantity, unit_price, line_total, product_catalog_id",
    l1?.channel_sku === FX.onlyTwo && l1.quantity === 2 && l1.unit_price === twoPrice && cents(l1.line_total) === seedPrice(FX.onlyTwo) * 2 && isUuid(l1.product_catalog_id) && sameKeys(l1, LINE_KEYS),
    l1,
  );
  check("a line description is kept; a line without one gets the product name", l2?.description === "Preferred time: Saturday 10:00" && typeof l1?.description === "string" && l1.description.includes("Kvartal"), [l1?.description, l2?.description]);
  check(
    "placed_at kept; created_at ISO; accepted/fulfilled/cancelled/returned null",
    Date.parse(order?.placed_at) === Date.parse("2026-09-10T14:05:00Z") && isIso(order.created_at) && order.accepted_at === null && order.fulfilled_at === null && order.cancelled_at === null && order.returned_at === null,
    order?.placed_at,
  );

  const replay = await call("POST", "/orders", { body });
  check("identical body again -> 200, idempotent_replay true, same order", replay.status === 200 && replay.json?.idempotent_replay === true && replay.json.order?.id === order?.id && Array.isArray(replay.json.exceptions), replay.text.slice(0, 300));
  const replayJunk = await call("POST", "/orders", { body: { external_order_id: "web-selftest-1", lines: "junk" } });
  check("idempotency comes before shape checks: a malformed replay -> 200", replayJunk.status === 200 && replayJunk.json?.idempotent_replay === true, replayJunk.status);
  const reduced = await call("POST", "/orders", { key: KEY.noRead, body });
  check(
    "replay without orders:read: order has only id, external_order_id, order_number, status; no exceptions field",
    reduced.status === 200 && reduced.json?.idempotent_replay === true && JSON.stringify(Object.keys(reduced.json.order)) === JSON.stringify(["id", "external_order_id", "order_number", "status"]) && !("exceptions" in reduced.json),
    reduced.json,
  );
  check("one order in Kaissa, not two", (await must("GET", "/orders")).orders.length === 1);
  const heldRow = (await call("POST", "/availability", { body: { skus: [FX.onlyTwo] } })).json?.data?.[0];
  check("a received order holds no stock", heldRow?.available === 2, heldRow);

  const refused = await call("POST", "/orders", {
    body: orderBody("web-selftest-422", [
      { sku: FX.onlyTwo, quantity: 2, unit_price: twoPrice },
      { sku: "NOPE-9", quantity: 1, unit_price: 10 },
      { sku: FX.onlyTwo, quantity: 1, unit_price: twoPrice },
      { sku: FX.fee, quantity: 4, unit_price: 5.85 },
      { sku: FX.unorderable, quantity: 1, unit_price: 279.95 },
      { sku: FX.backorderable, quantity: 8, unit_price: 279.95 },
      { sku: FX.service, quantity: 50, unit_price: 34.95 },
    ]),
  });
  if (expectError("3 of an item with 2 available, quantities summed across lines", refused, 422, "VAL_ORDER_UNFULFILLABLE")) {
    const lines = refused.json.error.details?.lines;
    check(
      "details.lines: insufficient_stock with requested/available, unknown_sku for unknown and fee; backorderable and service not refused",
      JSON.stringify(lines) ===
        JSON.stringify([
          { sku: FX.onlyTwo, reason: "insufficient_stock", requested: 3, available: 2 },
          { sku: "NOPE-9", reason: "unknown_sku" },
          { sku: FX.fee, reason: "unknown_sku" },
          { sku: FX.unorderable, reason: "insufficient_stock", requested: 1, available: 0 },
        ]),
      lines,
    );
    check("422 carries a userMessage", typeof refused.json.error.userMessage === "string" && refused.json.error.userMessage.length > 0);
  }
  expectError("the refused order was not created", await call("GET", "/orders/web-selftest-422"), 404, "NF_ORDER");

  const bulk = await call("POST", "/orders", {
    key: KEY.noRead,
    body: orderBody("web-selftest-bo", [
      { sku: FX.backorderable, quantity: 8, unit_price: seedPrice(FX.backorderable) / 100 },
      { sku: FX.service, quantity: 50, unit_price: 34.95 },
    ]),
  });
  check("a backorderable tire at 0 and 50 of a service are never refused for stock -> 201", bulk.status === 201 && bulk.json.exceptions.length === 0, bulk.text.slice(0, 300));
  check("a new order with the key lacking orders:read still returns the full order", sameKeys(bulk.json?.order, ORDER_KEYS));

  const drift = await call("POST", "/orders", { body: orderBody("web-selftest-drift", [{ sku: FX.onlyTwo, quantity: 1, unit_price: twoPrice - 10 }]) });
  const driftEx = drift.json?.exceptions ?? [];
  check(
    "a drifted price is accepted (201) with one price_mismatch warning in the section 4 shape",
    drift.status === 201 && driftEx.length === 1 && driftEx[0].kind === "price_mismatch" && driftEx[0].severity === "warning" && sameKeys(driftEx[0], ["kind", "severity", "detail", "context", "status", "created_at"]) && isIso(driftEx[0].created_at),
    driftEx,
  );

  const noPrice = await call("POST", "/orders", { body: { external_order_id: "web-selftest-noprice", lines: [{ sku: FX.onlyTwo, quantity: 1 }, { sku: FX.noWebPrice, quantity: 1 }] } });
  const [np1, np2] = noPrice.json?.order?.online_order_lines ?? [];
  check("no unit_price: the web price is used, or 0 when none is set", noPrice.status === 201 && np1?.unit_price === twoPrice && np2?.unit_price === 0 && np2.line_total === 0 && noPrice.json.exceptions.length === 0, [np1, np2]);
  check("no channel_total: channel_reported_total null, no total_mismatch", noPrice.json?.order?.channel_reported_total === null);

  const base = orderBody("web-selftest-total-ok", [{ sku: FX.service, quantity: 4, unit_price: 34.95 }]);
  const okTotal = await call("POST", "/orders", { body: base });
  check("correct channel_total -> no total_mismatch", okTotal.status === 201 && okTotal.json.exceptions.length === 0, okTotal.json?.exceptions);
  const wrong = await call("POST", "/orders", { body: { ...base, external_order_id: "web-selftest-total-bad", channel_total: Math.round((base.channel_total + 0.01) * 100) / 100 } });
  check("channel_total a cent off -> 201 with a total_mismatch error", wrong.status === 201 && wrong.json.exceptions.some((x) => x.kind === "total_mismatch" && x.severity === "error"), wrong.json?.exceptions);
  const halfCent = await call("POST", "/orders", { body: { ...base, external_order_id: "web-selftest-total-half", channel_total: base.channel_total + 0.004 } });
  check("channel_total within half a cent -> no total_mismatch", halfCent.status === 201 && halfCent.json.exceptions.length === 0, halfCent.json?.exceptions);
  const junk = await call("POST", "/orders", { body: { ...base, external_order_id: "web-selftest-junk", shipping_total: "5", tax_total: -3, channel_total: "abc" } });
  const jt = junk.json?.order;
  check("negative or non-numeric shipping_total and tax_total silently become 0", junk.status === 201 && jt.shipping_total === 0 && jt.tax_total === 0 && jt.grand_total === jt.subtotal, jt && [jt.shipping_total, jt.tax_total]);
  check("non-numeric channel_total silently becomes 0 and records total_mismatch", jt?.channel_reported_total === 0 && junk.json.exceptions.some((x) => x.kind === "total_mismatch"), junk.json?.exceptions);

  const decimal = await call("POST", "/orders", { body: { external_order_id: "web-selftest-decimal", lines: [{ sku: FX.service, quantity: 3, unit_price: 10.005 }] } });
  check("line_total = round(unit_price x quantity, 2) in exact decimal: 10.005 x 3 = 30.02", decimal.json?.order?.online_order_lines?.[0]?.line_total === 30.02, decimal.json?.order?.online_order_lines?.[0]);

  await must("POST", "/stock", { sku: FX.onlyTwo, available: 0, afterPreflight: true });
  const race = await call("POST", "/orders", { body: orderBody("web-selftest-race", [{ sku: FX.onlyTwo, quantity: 2, unit_price: twoPrice }]) });
  check("a stock race after pre-flight -> 201 with an oversell error", race.status === 201 && race.json.exceptions.some((x) => x.kind === "oversell" && x.severity === "error"), race.json?.exceptions ?? race.text);
  await must("POST", "/stock", { sku: FX.onlyTwo, available: 2 });

  expectError("lines []", await call("POST", "/orders", { body: { external_order_id: "web-shape-1", lines: [] } }), 400, "VAL_ORDER_LINES");
  expectError("lines missing", await call("POST", "/orders", { body: { external_order_id: "web-shape-2" } }), 400, "VAL_ORDER_LINES");
  const hundredOne = Array.from({ length: 101 }, () => ({ sku: FX.service, quantity: 1, unit_price: 34.95 }));
  expectError("101 lines", await call("POST", "/orders", { body: { external_order_id: "web-shape-3", lines: hundredOne } }), 400, "VAL_ORDER_LINES");
  const hundred = await call("POST", "/orders", { body: { external_order_id: "web-shape-100", lines: hundredOne.slice(0, 100) } });
  check("100 lines -> 201", hundred.status === 201, hundred.text.slice(0, 200));
  const malformed = await call("POST", "/orders", {
    body: {
      external_order_id: "web-shape-4",
      lines: [
        { sku: FX.service, quantity: 1, unit_price: 34.95 },
        { sku: FX.service, quantity: 0 },
        { sku: "", quantity: 1 },
        { sku: FX.service, quantity: 1.5 },
        { sku: FX.service, quantity: "2" },
        { sku: FX.service, quantity: 1, unit_price: -1 },
        { sku: FX.service, quantity: 1, unit_price: "34.95" },
        "not a line",
      ],
    },
  });
  if (expectError("malformed lines", malformed, 400, "VAL_ORDER_LINES")) {
    const lines = malformed.json.error.details?.lines ?? [];
    check(
      "details.lines has { index, sku?, reason } for each bad line only",
      JSON.stringify(lines.map((x) => x.index)) === "[1,2,3,4,5,6,7]" && lines.every((x) => typeof x.reason === "string") && lines[0].sku === FX.service && !("sku" in lines[1]),
      lines,
    );
  }
  expectError(
    "shape checks run before pre-flight",
    await call("POST", "/orders", { body: { external_order_id: "web-shape-5", lines: [{ sku: "NOPE", quantity: 1 }, { sku: FX.service, quantity: -1 }] } }),
    400,
    "VAL_ORDER_LINES",
  );

  const oneLine = [{ sku: FX.service, quantity: 1, unit_price: 34.95 }];
  expectError("external_order_id missing", await call("POST", "/orders", { body: { lines: oneLine } }), 400, "VAL_EXTERNAL_ORDER_ID");
  expectError("external_order_id blank", await call("POST", "/orders", { body: { external_order_id: "  ", lines: oneLine } }), 400, "VAL_EXTERNAL_ORDER_ID");
  expectError("external_order_id of 121 characters", await call("POST", "/orders", { body: { external_order_id: "x".repeat(121), lines: oneLine } }), 400, "VAL_EXTERNAL_ORDER_ID");
  const longId = `web-${"9".repeat(116)}`;
  const long = await call("POST", "/orders", { body: { external_order_id: longId, lines: oneLine } });
  check("external_order_id of 120 characters -> 201; order_number keeps the first 24", long.status === 201 && long.json.order.order_number === `OC-WEB-${longId.slice(0, 24)}`, long.json?.order?.order_number);

  expectError("order body not JSON", await call("POST", "/orders", { rawBody: '{"external_order_id":' }), 400, "VAL_JSON");
  expectError("order body is a JSON array", await call("POST", "/orders", { rawBody: "[]" }), 400, "VAL_JSON");
  expectError("order body over 256 KB", await call("POST", "/orders", { body: { external_order_id: "web-size-1", lines: oneLine, pad: "x".repeat(257 * 1024) } }), 413, "VAL_SIZE");
  const under = await call("POST", "/orders", { body: { external_order_id: "web-size-2", lines: oneLine, pad: "x".repeat(200 * 1024) } });
  check("order body of 200 KB -> 201", under.status === 201, under.status);

  const trunc = await call("POST", "/orders", {
    body: {
      external_order_id: "web-trunc",
      placed_at: "yesterday-ish",
      customer: { name: "N".repeat(250), email: `${"e".repeat(400)}@example.ca` },
      lines: [{ sku: FX.service, quantity: 1, unit_price: 34.95, description: "D".repeat(350) }],
    },
  });
  const t = trunc.json?.order;
  check(
    "customer name cut to 200, email to 320, line description to 300",
    t?.customer_name?.length === 200 && t.customer_email.length === 320 && t.online_order_lines[0].description.length === 300,
    t && [t.customer_name?.length, t.customer_email?.length, t.online_order_lines?.[0]?.description?.length],
  );
  check("an unparseable placed_at silently becomes now", isIso(t?.placed_at) && Math.abs(Date.parse(t.placed_at) - Date.parse(t.created_at)) < 5000, t?.placed_at);

  await must("POST", "/channel", { active: false, midRequest: true });
  check("midRequest armed: keys still verify before the order", (await call("GET", "/catalog?limit=1")).status === 200);
  expectError("channel switched off mid-request", await call("POST", "/orders", { body: orderBody("web-selftest-paused", oneLine) }), 409, "VAL_CHANNEL_INACTIVE");
  expectError("afterwards the key stops verifying", await call("GET", "/catalog?limit=1"), 401, "AUTH_002");
  await must("POST", "/channel", { active: true });
  expectError("the paused order was not created", await call("GET", "/orders/web-selftest-paused"), 404, "NF_ORDER");
}

async function orderStatus() {
  await reset();
  const twoPrice = seedPrice(FX.onlyTwo) / 100;
  const place = (id, quantity) => call("POST", "/orders", { body: orderBody(id, [{ sku: FX.onlyTwo, quantity, unit_price: twoPrice }]) });
  const setStatus = (id, status) => control("POST", `/orders/${encodeURIComponent(id)}/status`, { status });
  const available = async () => (await call("POST", "/availability", { body: { skus: [FX.onlyTwo] } })).json.data[0];
  const lookup = async (id) => (await call("GET", `/orders/${encodeURIComponent(id)}`)).json?.order;

  await place("web-status-1", 2);
  const got = await call("GET", "/orders/web-status-1");
  check("GET /orders/:id -> 200 { channel, order, exceptions }", got.status === 200 && got.json.channel === "WEB" && got.json.order.external_order_id === "web-status-1" && Array.isArray(got.json.exceptions) && sameKeys(got.json.order, ORDER_KEYS), got.text.slice(0, 200));
  expectHeaders("GET /orders/:id", got, { rateLimited: true });
  expectError("GET /orders/<unknown>", await call("GET", "/orders/web-nope"), 404, "NF_ORDER");
  expectError("GET /orders/%20", await call("GET", "/orders/%20"), 400, "VAL_EXTERNAL_ORDER_ID");

  check("control refuses received -> fulfilled", (await setStatus("web-status-1", "fulfilled")).status === 409);
  check("received -> accepted", (await setStatus("web-status-1", "accepted")).status === 200);
  const heldRow = await available();
  check("accepted holds stock: available 2 -> 0, orderable false", heldRow.available === 0 && heldRow.orderable === false, heldRow);
  let order = await lookup("web-status-1");
  check("the order page reads accepted, with accepted_at", order?.status === "accepted" && isIso(order.accepted_at), order?.status);
  check("accepted -> fulfilled", (await setStatus("web-status-1", "fulfilled")).status === 200);
  const listing = (await must("GET", "/state")).state.listings.find((l) => l.sku === FX.onlyTwo);
  check("fulfilled consumes the stock: on hand 2 -> 0, nothing held", listing.onHand === 0 && listing.held === 0 && (await available()).available === 0, listing);
  order = await lookup("web-status-1");
  check("the order page reads fulfilled, with fulfilled_at", order?.status === "fulfilled" && isIso(order.fulfilled_at));
  check("fulfilled -> returned", (await setStatus("web-status-1", "returned")).status === 200);
  order = await lookup("web-status-1");
  check("the order page reads returned, with returned_at", order?.status === "returned" && isIso(order.returned_at));
  check("control refuses returned -> accepted", (await setStatus("web-status-1", "accepted")).status === 409);
  const replay = await place("web-status-1", 2);
  check("a replay after staff changes returns 200 with the current status", replay.status === 200 && replay.json.order.status === "returned", replay.status);

  await must("POST", "/stock", { sku: FX.onlyTwo, available: 4 });
  await place("web-status-2", 3);
  await setStatus("web-status-2", "accepted");
  check("an accepted order holds 3 of 4", (await available()).available === 1);
  const blocked = await place("web-status-blocked", 2);
  check("pre-flight counts the hold: 2 more with 1 available -> 422", blocked.status === 422 && blocked.json.error.details.lines[0].available === 1, blocked.text.slice(0, 300));
  check("accepted -> cancelled", (await setStatus("web-status-2", "cancelled")).status === 200);
  order = await lookup("web-status-2");
  check("cancelled releases the hold and reads cancelled, with cancelled_at", (await available()).available === 4 && order?.status === "cancelled" && isIso(order.cancelled_at), order?.status);
  await place("web-status-3", 1);
  check("received -> cancelled", (await setStatus("web-status-3", "cancelled")).status === 200);
  check("control refuses cancelled -> accepted", (await setStatus("web-status-3", "accepted")).status === 409);
  check("control refuses an unknown order", (await setStatus("web-missing", "accepted")).status === 404);
  const every = (await must("GET", "/orders")).orders;
  check("GET /__mock/orders lists every order with its exceptions", every.length === 3 && every.every((x) => Array.isArray(x.exceptions) && sameKeys(x, [...ORDER_KEYS, "exceptions"])), every.length);
}

async function outages() {
  await reset();
  const oneLine = [{ sku: FX.service, quantity: 1, unit_price: 34.95 }];

  await must("POST", "/outage", { mode: "down" });
  const downErr = await callFails("GET", "/health", { key: null });
  check("outage down: the socket is destroyed, fetch fails", downErr !== null, downErr?.message);
  check("control endpoints answer during an outage", (await control("GET", "/state")).status === 200);
  await must("POST", "/outage", { mode: "up" });
  check("outage up: /health answers again", (await call("GET", "/health", { key: null })).status === 200);

  await must("POST", "/outage", { mode: "down", route: "POST /orders" });
  check("route-scoped down: availability still answers", (await call("POST", "/availability", { body: { skus: [FX.service] } })).status === 200);
  check("route-scoped down: POST /orders fails at the network", (await callFails("POST", "/orders", { body: orderBody("web-outage-1", oneLine) })) !== null);
  check("route-scoped down: no order was written", (await must("GET", "/state")).state.orders === 0);
  await must("POST", "/outage", { mode: "up" });
  check("Kaissa back: the same order goes through", (await call("POST", "/orders", { body: orderBody("web-outage-1", oneLine) })).status === 201);

  await must("POST", "/outage", { mode: "hang", route: "GET /catalog" });
  const hangErr = await callFails("GET", "/catalog?limit=1", { timeoutMs: 400 });
  check("outage hang: the request times out", hangErr !== null && /abort|timeout/i.test(`${hangErr?.name} ${hangErr?.message}`), `${hangErr?.name}: ${hangErr?.message}`);
  await must("POST", "/outage", { mode: "up" });
  check("after hang: the catalogue answers", (await call("GET", "/catalog?limit=1")).status === 200);

  await must("POST", "/outage", { mode: "500" });
  const e500 = await call("GET", "/catalog?limit=1");
  expectError("outage 500", e500, 500, "SRV_001");
  expectHeaders("500 SRV_001", e500, { rateLimited: true });
  check("outage 500 leaves /health up", (await call("GET", "/health", { key: null })).status === 200);
  await must("POST", "/outage", { mode: "503" });
  const e503 = await call("GET", "/catalog?limit=1");
  expectError("outage 503", e503, 503, "SRV_CONFIG");
  expectHeaders("503 SRV_CONFIG", e503, { rateLimited: false });
  await must("POST", "/outage", { mode: "429", retryAfterSeconds: 7 });
  const e429 = await call("GET", "/catalog?limit=1");
  expectError("outage 429 (the rate limiter itself failing)", e429, 429, "RATE_001");
  check("outage 429 carries the configured Retry-After", e429.headers.get("retry-after") === "7", e429.headers.get("retry-after"));
  await must("POST", "/outage", { mode: "500", count: 1 });
  const firstTry = await call("GET", "/catalog?limit=1");
  const secondTry = await call("GET", "/catalog?limit=1");
  check("outage count 1: one failure, then up again", firstTry.status === 500 && secondTry.status === 200, [firstTry.status, secondTry.status]);

  const lostBody = orderBody("web-outage-lost", oneLine);
  await must("POST", "/outage", { mode: "lose-response", route: "POST /orders", count: 1 });
  check("lose-response: the order POST fails at the network", (await callFails("POST", "/orders", { body: lostBody })) !== null);
  check("lose-response: the order was written anyway", (await must("GET", "/orders")).orders.some((x) => x.external_order_id === "web-outage-lost"));
  const retried = await call("POST", "/orders", { body: lostBody });
  const count = (await must("GET", "/orders")).orders.filter((x) => x.external_order_id === "web-outage-lost").length;
  check("retrying with the same external_order_id -> 200 replay, still one order", retried.status === 200 && retried.json.idempotent_replay === true && count === 1, [retried.status, count]);
  check("an unknown outage mode is refused", (await control("POST", "/outage", { mode: "sideways" })).status === 400);
}

async function apiVersionAndControls() {
  await reset();
  await must("POST", "/api", { api_version: "2.0.0", deprecated_after: "2027-01-01" });
  const changed = await call("GET", "/health", { key: null });
  check("POST /__mock/api changes api_version, deprecated_after and X-Api-Version", changed.json?.api_version === "2.0.0" && changed.json.deprecated_after === "2027-01-01" && changed.headers.get("x-api-version") === "2.0.0", changed.json);
  await reset();
  const restored = await call("GET", "/health", { key: null });
  check("reset restores api_version 1.0.0 and deprecated_after null", restored.json?.api_version === "1.0.0" && restored.json.deprecated_after === null);
  const unknown = await control("GET", "/nope");
  check("an unknown control route -> 404 listing the control routes", unknown.status === 404 && Array.isArray(unknown.json.routes), unknown.json);
  check("control responses label the stand-in", (await must("GET", "/state")).standIn === "kaissa-mock");
  check("control refuses stock on a service", (await control("POST", "/stock", { sku: FX.service, available: 3 })).status === 400);
}

const GROUPS = [healthAndRouting, authentication, rateLimits, catalogue, catalogueOne, availability, orders, orderStatus, outages, apiVersionAndControls];

async function main() {
  const child = spawn(process.execPath, [path.join(HERE, "server.mjs")], {
    env: {
      ...process.env,
      KAISSA_MOCK_PORT: "0",
      KAISSA_MOCK_QUIET: "1",
      KAISSA_MOCK_RATE_PER_MIN: "",
      KAISSA_MOCK_IP_RATE_PER_MIN: "",
      KAISSA_MOCK_REJECTED_PER_MIN: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    const base = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`the stand-in did not start in 15 s:\n${output}`)), 15_000);
      child.stdout.on("data", (chunk) => {
        output += chunk;
        const match = /Listening on (http:\/\/127\.0\.0\.1:\d+)\/functions\/v1\/storefront-api/.exec(output);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      exited.then((code) => {
        clearTimeout(timer);
        reject(new Error(`the stand-in exited early with code ${code}:\n${output}`));
      });
    });
    ORIGIN = base;
    BASE = `${base}${PREFIX}`;
    check("banner labels it a stand-in, not Kaissa", /STAND-IN/.test(output) && /NOT Kaissa/.test(output), output.split("\n")[0]);
    check("banner prints all three fixed keys", ["mock-key-all-scopes", "mock-key-read-only", "mock-key-no-orders-read"].every((k) => output.includes(k)));

    for (const group of GROUPS) {
      console.log(`\n-- ${group.name}`);
      try {
        await group();
      } catch (err) {
        check(`${group.name} ran to the end`, false, err?.stack ?? String(err));
      }
    }
  } catch (err) {
    check("the stand-in started", false, err?.message ?? String(err));
  } finally {
    child.kill();
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
  }

  const total = passed + failures.length;
  console.log(`\n${passed}/${total} checks passed${failures.length ? `, ${failures.length} failed` : ""}.`);
  if (failures.length) {
    for (const name of failures) console.log(`  FAILED: ${name}`);
    process.exitCode = 1;
  }
}

await main();
