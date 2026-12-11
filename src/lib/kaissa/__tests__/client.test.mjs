/**
 * Kaissa client and live availability tests.
 *
 *   node --test src/lib/kaissa/__tests__/client.test.mjs
 *
 * Fixtures are built from the section 4 wire types in
 * docs/KAISSA_STOREFRONT_INTEGRATION.md. fetch is injected, so no network is
 * touched, and backoff waits are recorded instead of slept.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import "./setup.mjs";

const {
  KaissaError,
  kaissa,
  kaissaHealth,
  fetchCatalogPage,
  fetchCatalogProduct,
  fetchAvailabilityRows,
  postOrder,
  fetchOrder,
  logKaissaFailure,
  setKaissaFetchForTests,
  setKaissaSleepForTests,
} = await import("../client.ts");
const { availabilityForDisplay, availabilityFresh, resetAvailabilityCacheForTests, setAvailabilityClockForTests } =
  await import("../availability.ts");
const { availabilityBadge, maxOrderQty } = await import("../badge.ts");
const barrel = await import("../index.ts");

const BASE = "https://kaissa.test/functions/v1/storefront-api";
const KEY = "sk_live_Q7x2-never-log-this-key";
const REQUEST_ID = "5f0c6a52-9d7e-4c8e-9a51-3f2f1d7e0a11";
const BACKORDER_TEXT = "Usually 2–3 business days";

/* ────────────────────────────────────────────────────────────────────────────
   Fixtures (section 4 shapes)
   ──────────────────────────────────────────────────────────────────────────*/

function envelope(fields = {}) {
  return { success: true, requestId: REQUEST_ID, api_version: "1.0.0", deprecated_after: null, ...fields };
}

function product(overrides = {}) {
  return {
    id: "8f14e45f-ceea-467a-9b36-0d6a1b1f2c01",
    sku: "NRTH-ICE-1956515-91H",
    custom_sku: "NI-195-65-15",
    name: "Northline Ice 195/65R15 91H",
    brand: "Northline",
    category: "tires",
    subcategory: "winter",
    price: 226.46,
    currency: "CAD",
    attributes: { tire_size: "195/65R15", season: "winter", load_index: "91", speed_rating: "H", rim_diameter: 15 },
    tire_size: "195/65R15",
    season: "winter",
    load_index: "91",
    speed_rating: "H",
    unit_of_measure: "each",
    stocked: true,
    image_url: null,
    available: 12,
    in_stock: true,
    backorderable: false,
    orderable: true,
    updated_at: "2026-09-01T12:00:00Z",
    ...overrides,
  };
}

const TIRE = product();

const BACKORDER_TIRE = product({
  id: "8f14e45f-ceea-467a-9b36-0d6a1b1f2c02",
  sku: "NRTH-GRIP-2256517-102H",
  custom_sku: null,
  name: "Northline Grip 225/65R17 102H",
  price: 249.99,
  attributes: { tire_size: "225/65R17", season: "all_weather", load_index: "102", speed_rating: "H" },
  tire_size: "225/65R17",
  season: "all_weather",
  load_index: "102",
  available: 0,
  in_stock: false,
  backorderable: true,
  orderable: true,
});

const SERVICE = product({
  id: "8f14e45f-ceea-467a-9b36-0d6a1b1f2c03",
  sku: "SVC-MOUNT-BALANCE",
  custom_sku: "LAB-MB",
  name: "Mount and balance",
  brand: null,
  category: "service",
  subcategory: null,
  price: 30,
  attributes: {},
  tire_size: null,
  season: null,
  load_index: null,
  speed_rating: null,
  stocked: false,
  available: null,
  in_stock: true,
  backorderable: false,
  orderable: true,
});

function knownRow(p, price = null) {
  return {
    sku: p.sku,
    known: true,
    product_id: p.id,
    price,
    stocked: p.stocked,
    available: p.available,
    in_stock: p.in_stock,
    backorderable: p.backorderable,
    orderable: p.orderable,
  };
}

function unknownRow(sku) {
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

function catalogPage(data, page = {}) {
  return envelope({
    channel: "web",
    data,
    page: { limit: 25, count: data.length, has_more: false, next_cursor: null, ...page },
  });
}

function order(overrides = {}) {
  return {
    id: "c9a4e3f0-3b7d-4c55-8f0e-2b6f2d9a7e10",
    external_order_id: "web-10421",
    order_number: "OC-WEB-web-10421",
    status: "received",
    currency: "CAD",
    subtotal: 905.84,
    shipping_total: 0,
    tax_total: 117.76,
    grand_total: 1023.6,
    channel_reported_total: 1023.6,
    customer_name: "Sarah Brown",
    customer_email: "sarah@example.ca",
    placed_at: "2026-09-10T14:05:00Z",
    accepted_at: null,
    fulfilled_at: null,
    cancelled_at: null,
    returned_at: null,
    created_at: "2026-09-10T14:05:01Z",
    updated_at: "2026-09-10T14:05:01Z",
    online_order_lines: [
      {
        channel_sku: TIRE.sku,
        description: "",
        quantity: 4,
        unit_price: 226.46,
        line_total: 905.84,
        product_catalog_id: TIRE.id,
      },
    ],
    ...overrides,
  };
}

/** Section 7 worked example: four tires at 226.46, Ontario, no shipping. */
const ORDER_BODY = {
  external_order_id: "web-10421",
  placed_at: "2026-09-10T14:05:00Z",
  customer: { name: "Sarah Brown", email: "sarah@example.ca" },
  lines: [{ sku: TIRE.sku, quantity: 4, unit_price: 226.46 }],
  shipping_total: 0,
  tax_total: 117.76,
  channel_total: 1023.6,
};

function errorBody(code, { userMessage, details } = {}) {
  return {
    success: false,
    error: {
      success: false,
      class: `${code.split("_")[0]}_`,
      code,
      message: `for your logs: ${code}`,
      userMessage: userMessage ?? `Shopper-safe message for ${code}`,
      requestId: REQUEST_ID,
      timestamp: "2026-09-11T10:00:00Z",
      ...(details ? { details } : {}),
    },
  };
}

/* ────────────────────────────────────────────────────────────────────────────
   Fake Kaissa
   ──────────────────────────────────────────────────────────────────────────*/

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "x-request-id": REQUEST_ID,
      "x-api-version": "1.0.0",
      ...headers,
    },
  });
}

const reply = (status, body, headers) => () => json(status, body, headers);

const networkDown = () => {
  throw new TypeError("fetch failed");
};

function echoAvailability(rowFor) {
  return (request) => {
    const data = request.body.skus.map(rowFor);
    return json(200, envelope({ channel: "web", data, unknown_skus: data.filter((r) => !r.known).map((r) => r.sku) }));
  };
}

let calls = [];
let sleeps = [];

/** Responders answer in order; the last one keeps answering. */
function serve(...responders) {
  const queue = [...responders];
  setKaissaFetchForTests(async (input, init = {}) => {
    const request = {
      url: new URL(String(input)),
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: typeof init.body === "string" ? JSON.parse(init.body) : null,
      init,
    };
    calls.push(request);
    const next = queue.length > 1 ? queue.shift() : queue[0];
    assert.ok(next, "fake Kaissa has nothing queued");
    return next(request);
  });
}

async function failure(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  assert.fail("expected the call to fail");
}

function likeFromProduct(p) {
  return {
    orderable: p.orderable,
    stocked: p.stocked,
    inStock: p.in_stock,
    available: p.available,
    backorderable: p.backorderable,
  };
}

beforeEach(() => {
  process.env.KAISSA_STOREFRONT_URL = `${BASE}/`;
  process.env.KAISSA_STOREFRONT_KEY = KEY;
  calls = [];
  sleeps = [];
  setKaissaSleepForTests(async (ms) => {
    sleeps.push(ms);
  });
  resetAvailabilityCacheForTests();
  setAvailabilityClockForTests(null);
});

afterEach(() => {
  setKaissaFetchForTests(null);
  setKaissaSleepForTests(null);
  setAvailabilityClockForTests(null);
  mock.restoreAll();
});

/* ────────────────────────────────────────────────────────────────────────────
   Connection
   ──────────────────────────────────────────────────────────────────────────*/

describe("connection", () => {
  it("refuses to call Kaissa when the URL or the key is unset, without retrying", async () => {
    serve(reply(200, catalogPage([TIRE])));
    for (const unset of ["KAISSA_STOREFRONT_URL", "KAISSA_STOREFRONT_KEY"]) {
      process.env.KAISSA_STOREFRONT_URL = BASE;
      process.env.KAISSA_STOREFRONT_KEY = KEY;
      delete process.env[unset];
      const err = await failure(kaissa("/catalog", {}, 5));
      assert.ok(err instanceof KaissaError);
      assert.equal(err.code, "NOT_CONFIGURED");
      assert.equal(err.status, 0);
    }
    assert.equal(calls.length, 0);
    assert.deepEqual(sleeps, []);
  });

  it("sends the key only as a Bearer header, Accept always, Content-Type only with a body", async () => {
    serve(
      reply(200, catalogPage([TIRE])),
      echoAvailability((sku) => ({ ...knownRow(TIRE), sku })),
    );
    await fetchCatalogPage({ limit: 3 });
    await fetchAvailabilityRows([TIRE.sku]);

    const [get, post] = calls;
    assert.equal(get.url.href, `${BASE}/catalog?limit=3`);
    assert.equal(get.method, "GET");
    assert.equal(get.headers.get("authorization"), `Bearer ${KEY}`);
    assert.equal(get.headers.get("accept"), "application/json");
    assert.equal(get.headers.has("content-type"), false);
    assert.equal(get.init.cache, "no-store");
    assert.equal(get.init.redirect, "manual");
    assert.ok(get.init.signal instanceof AbortSignal);

    assert.equal(post.url.href, `${BASE}/availability`);
    assert.equal(post.method, "POST");
    assert.equal(post.headers.get("authorization"), `Bearer ${KEY}`);
    assert.equal(post.headers.get("content-type"), "application/json");
    assert.deepEqual(post.body, { skus: [TIRE.sku] });
  });

  it("checks health without sending the key", async () => {
    serve(reply(200, envelope({ ok: true })));
    assert.deepEqual(await kaissaHealth(), { ok: true, apiVersion: "1.0.0", requestId: REQUEST_ID, errorCode: null });
    assert.equal(calls[0].url.href, `${BASE}/health`);
    assert.equal(calls[0].headers.has("authorization"), false);
  });

  it("reports a health failure as a code instead of throwing", async () => {
    serve(reply(503, errorBody("SRV_CONFIG")));
    assert.deepEqual(await kaissaHealth(), {
      ok: false,
      apiVersion: null,
      requestId: REQUEST_ID,
      errorCode: "SRV_CONFIG",
    });

    serve(reply(200, envelope({ ok: true, api_version: "2.0.0" })));
    assert.deepEqual(await kaissaHealth(), {
      ok: false,
      apiVersion: "2.0.0",
      requestId: REQUEST_ID,
      errorCode: "API_MAJOR_MISMATCH",
    });

    delete process.env.KAISSA_STOREFRONT_KEY;
    assert.deepEqual(await kaissaHealth(), { ok: false, apiVersion: null, requestId: null, errorCode: "NOT_CONFIGURED" });
    assert.equal(calls.length, 2);
  });

  it("refuses any path that is not one of the six storefront routes", async () => {
    serve(reply(200, envelope({ ok: true })));
    const refused = [
      ["/diagnostics", {}],
      ["/", {}],
      ["/orders", {}],
      ["/catalog", { method: "POST" }],
      ["/availability", {}],
      ["/catalog/..", {}],
      ["/catalog/a/b", {}],
      ["/orders/web-1/cancel", { method: "POST" }],
      ["https://elsewhere.test/catalog", {}],
      ["//elsewhere.test/catalog", {}],
      ["/catalog#fragment", {}],
    ];
    for (const [path, init] of refused) {
      await assert.rejects(kaissa(path, init), TypeError, `${init.method ?? "GET"} ${path} should be refused`);
    }
    assert.equal(calls.length, 0);
  });

  it("exposes the client from the server-only barrel, without the connection or the test seams", () => {
    assert.equal(barrel.KaissaError, KaissaError);
    assert.equal(typeof barrel.fetchCatalogPage, "function");
    assert.equal(typeof barrel.availabilityFresh, "function");
    assert.equal(typeof barrel.availabilityBadge, "function");
    assert.equal(barrel.KAISSA_LIMITS.availabilitySkusMax, 200);
    assert.equal("kaissaConnection" in barrel, false);
    assert.equal("setKaissaFetchForTests" in barrel, false);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Catalogue
   ──────────────────────────────────────────────────────────────────────────*/

describe("catalogue", () => {
  it("pages with page.has_more and page.next_cursor, sending filters and never in_stock", async () => {
    const second = product({ id: "8f14e45f-ceea-467a-9b36-0d6a1b1f2c04", sku: "NRTH-ICE-2256517-102T" });
    const third = product({ id: "8f14e45f-ceea-467a-9b36-0d6a1b1f2c05", sku: "NRTH-TRAIL-2256517-102T" });
    serve(
      reply(200, catalogPage([TIRE, second], { limit: 100, has_more: true, next_cursor: "eyJuIjoiQiJ9" })),
      reply(200, catalogPage([third], { limit: 100 })),
    );

    const seen = [];
    let cursor = null;
    do {
      const page = await fetchCatalogPage(
        // in_stock is not part of the query type; a caller that forces it must still not send it.
        { limit: 250, cursor, tire_size: "225/65R17", season: "winter", q: "", in_stock: "true" },
        5,
      );
      seen.push(...page.data.map((p) => p.sku));
      cursor = page.page.has_more ? page.page.next_cursor : null;
    } while (cursor);

    assert.deepEqual(seen, [TIRE.sku, second.sku, third.sku]);
    assert.equal(calls.length, 2);
    const [first, next] = calls.map((c) => c.url.searchParams);
    assert.equal(first.get("limit"), "100");
    assert.equal(first.get("tire_size"), "225/65R17");
    assert.equal(first.get("season"), "winter");
    assert.equal(first.has("cursor"), false);
    assert.equal(first.has("q"), false);
    assert.equal(first.has("in_stock"), false);
    assert.equal(next.get("cursor"), "eyJuIjoiQiJ9");
    assert.equal(next.has("in_stock"), false);
    assert.ok(calls[0].url.search.includes("tire_size=225%2F65R17"));
  });

  it("refuses a page that says has_more without a cursor, rather than looping forever", async () => {
    serve(reply(200, catalogPage([TIRE], { has_more: true, next_cursor: null })));
    const err = await failure(fetchCatalogPage({}, 3));
    assert.ok(err instanceof KaissaError);
    assert.equal(err.code, "UNKNOWN");
    assert.equal(err.retryable, false);
    assert.equal(calls.length, 1);
  });

  it("loads one product by SKU, URL-encoded with encodeURIComponent", async () => {
    const sku = "NRTH/ICE 195#15?x";
    serve(reply(200, envelope({ channel: "web", product: product({ sku }) })));
    const one = await fetchCatalogProduct(sku);
    assert.equal(one.product.sku, sku);
    assert.equal(calls[0].url.href, `${BASE}/catalog/${encodeURIComponent(sku)}`);
  });

  it("keeps a backorderable tire with nothing on the shelf orderable, with the backorder badge", async () => {
    serve(
      reply(200, envelope({ channel: "web", product: BACKORDER_TIRE })),
      echoAvailability(() => knownRow(BACKORDER_TIRE, 249.99)),
    );
    const { product: p } = await fetchCatalogProduct(BACKORDER_TIRE.sku);
    assert.equal(p.orderable, true);
    assert.equal(p.available, 0);
    assert.equal(p.in_stock, false);
    assert.equal(availabilityBadge(likeFromProduct(p), BACKORDER_TEXT), BACKORDER_TEXT);
    assert.equal(maxOrderQty(likeFromProduct(p)), null);

    const live = (await availabilityFresh([BACKORDER_TIRE.sku])).get(BACKORDER_TIRE.sku);
    assert.deepEqual(live, {
      sku: BACKORDER_TIRE.sku,
      known: true,
      orderable: true,
      stocked: true,
      available: 0,
      inStock: false,
      backorderable: true,
      webPriceCents: 24999,
    });
  });

  it("handles a service with stocked false and available null: orderable, no badge, no cap", async () => {
    serve(reply(200, envelope({ channel: "web", product: SERVICE })), echoAvailability(() => knownRow(SERVICE, null)));
    const { product: p } = await fetchCatalogProduct(SERVICE.sku);
    assert.equal(p.stocked, false);
    assert.equal(p.available, null);
    assert.equal(p.orderable, true);
    assert.equal(availabilityBadge(likeFromProduct(p), BACKORDER_TEXT), null);
    assert.equal(maxOrderQty(likeFromProduct(p)), null);

    const live = (await availabilityFresh([SERVICE.sku])).get(SERVICE.sku);
    assert.deepEqual(live, {
      sku: SERVICE.sku,
      known: true,
      orderable: true,
      stocked: false,
      available: null,
      inStock: true,
      backorderable: false,
      webPriceCents: null,
    });
  });

  it("treats 404 NF_SKU as no product, but still throws for a wrong route", async () => {
    const knownRoutes = ["GET /health", "GET /catalog", "GET /catalog/:sku", "POST /availability", "POST /orders"];
    serve(reply(404, errorBody("NF_SKU")), reply(404, errorBody("NF_ROUTE", { details: { known_routes: knownRoutes } })));
    assert.equal(await fetchCatalogProduct("GONE-1"), null);
    const err = await failure(fetchCatalogProduct("GONE-2"));
    assert.equal(err.code, "NF_ROUTE");
    assert.deepEqual(err.details, { known_routes: knownRoutes });
    assert.equal(await fetchCatalogProduct(".."), null);
    assert.equal(await fetchCatalogProduct("  "), null);
    assert.equal(calls.length, 2);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Availability rows
   ──────────────────────────────────────────────────────────────────────────*/

describe("availability rows", () => {
  it("keeps unknown SKUs as known:false rows, deduped into one request", async () => {
    serve(
      reply(
        200,
        envelope({ channel: "web", data: [knownRow(TIRE, 226.46), unknownRow("GONE-1")], unknown_skus: ["GONE-1", "GONE-2"] }),
      ),
    );
    const rows = await fetchAvailabilityRows([TIRE.sku, "GONE-1", TIRE.sku, "", "   ", "GONE-2", "GONE-1"]);

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].body, { skus: [TIRE.sku, "GONE-1", "GONE-2"] });
    assert.deepEqual(rows.get(TIRE.sku), knownRow(TIRE, 226.46));
    assert.deepEqual(rows.get("GONE-1"), unknownRow("GONE-1"));
    // Listed in unknown_skus with no row of its own: still kept, as known:false.
    assert.deepEqual(rows.get("GONE-2"), unknownRow("GONE-2"));
  });

  it("splits 450 SKUs into three requests of at most 200", async () => {
    const skus = Array.from({ length: 450 }, (_, i) => `NRTH-${String(i).padStart(4, "0")}-91H`);
    serve(echoAvailability((sku) => ({ ...knownRow(TIRE), sku })));
    const rows = await fetchAvailabilityRows([...skus, ...skus.slice(0, 50)]);

    assert.deepEqual(
      calls.map((c) => c.body.skus.length),
      [200, 200, 50],
    );
    assert.deepEqual(
      calls.flatMap((c) => c.body.skus),
      skus,
    );
    assert.equal(rows.size, 450);
  });

  it("makes no request for an empty list", async () => {
    serve(networkDown);
    assert.equal((await fetchAvailabilityRows([])).size, 0);
    assert.equal((await availabilityFresh(["", "  "])).size, 0);
    assert.deepEqual(await availabilityForDisplay([]), { rows: new Map(), reachable: true });
    assert.equal(calls.length, 0);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Orders
   ──────────────────────────────────────────────────────────────────────────*/

describe("orders", () => {
  it("201: a new order, with the HTTP status and the exact body sent", async () => {
    const exceptions = [
      {
        kind: "price_mismatch",
        severity: "warning",
        detail: "Line price 226.46 differs from web price 229.99",
        context: { sku: TIRE.sku },
        status: "open",
        created_at: "2026-09-10T14:05:01Z",
      },
    ];
    serve(reply(201, envelope({ channel: "web", idempotent_replay: false, order: order(), exceptions })));
    const { httpStatus, response } = await postOrder(ORDER_BODY);

    assert.equal(httpStatus, 201);
    assert.equal(response.idempotent_replay, false);
    assert.equal(response.order.order_number, "OC-WEB-web-10421");
    assert.deepEqual(response.exceptions, exceptions);
    assert.equal(calls[0].url.href, `${BASE}/orders`);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].headers.get("content-type"), "application/json");
    assert.equal(calls[0].init.body, JSON.stringify(ORDER_BODY));
  });

  it("200: an idempotent replay of the same external_order_id and body", async () => {
    serve(
      reply(201, envelope({ channel: "web", idempotent_replay: false, order: order(), exceptions: [] })),
      reply(200, envelope({ channel: "web", idempotent_replay: true, order: order({ status: "accepted" }), exceptions: [] })),
    );
    const first = await postOrder(ORDER_BODY);
    const again = await postOrder(ORDER_BODY);

    assert.equal(first.httpStatus, 201);
    assert.equal(again.httpStatus, 200);
    assert.equal(again.response.idempotent_replay, true);
    assert.equal(again.response.order.status, "accepted");
    assert.equal(calls[1].init.body, calls[0].init.body);
  });

  it("200 replay under a key without orders:read: a summary and no exceptions", async () => {
    const summary = {
      id: "c9a4e3f0-3b7d-4c55-8f0e-2b6f2d9a7e10",
      external_order_id: "web-10421",
      order_number: "OC-WEB-web-10421",
      status: "received",
    };
    serve(reply(200, envelope({ channel: "web", idempotent_replay: true, order: summary })));
    const { httpStatus, response } = await postOrder(ORDER_BODY);
    assert.equal(httpStatus, 200);
    assert.equal(response.idempotent_replay, true);
    assert.deepEqual(response.order, summary);
    assert.deepEqual(response.exceptions, []);
  });

  it("resends the same body when a 2xx order reply cannot be read, because the order may exist", async () => {
    serve(
      () => new Response("<html>gateway</html>", { status: 201, headers: { "content-type": "text/html" } }),
      reply(200, envelope({ channel: "web", idempotent_replay: true, order: order(), exceptions: [] })),
    );
    const { httpStatus, response } = await postOrder(ORDER_BODY);
    assert.equal(httpStatus, 200);
    assert.equal(response.idempotent_replay, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].init.body, calls[0].init.body);
    assert.deepEqual(sleeps, [400]);

    serve(() => new Response("", { status: 201 }));
    const err = await failure(postOrder(ORDER_BODY, 1));
    assert.equal(err.status, 0);
    assert.equal(err.retryable, true);
    assert.equal(err.details.httpStatus, 201);
  });

  it("refuses an order body Kaissa would silently zero or truncate, without sending it", async () => {
    serve(reply(201, envelope({ channel: "web", idempotent_replay: false, order: order(), exceptions: [] })));
    const line = ORDER_BODY.lines[0];
    const invalid = [
      { ...ORDER_BODY, external_order_id: `web-${"9".repeat(21)}` },
      { ...ORDER_BODY, external_order_id: "" },
      { ...ORDER_BODY, placed_at: "yesterday" },
      { ...ORDER_BODY, tax_total: -1 },
      { ...ORDER_BODY, tax_total: undefined },
      { ...ORDER_BODY, channel_total: "1023.60" },
      { ...ORDER_BODY, shipping_total: Number.NaN },
      { ...ORDER_BODY, lines: [] },
      { ...ORDER_BODY, lines: Array.from({ length: 101 }, () => line) },
      { ...ORDER_BODY, lines: [{ sku: line.sku, quantity: 4 }] },
      { ...ORDER_BODY, lines: [{ ...line, unit_price: 226.465 }] },
      { ...ORDER_BODY, lines: [{ ...line, quantity: 0 }] },
      { ...ORDER_BODY, lines: [{ ...line, quantity: 1.5 }] },
      { ...ORDER_BODY, lines: [{ ...line, sku: " " }] },
    ];
    for (const body of invalid) {
      const err = await failure(postOrder(body, 3));
      assert.ok(err instanceof KaissaError);
      assert.equal(err.status, 400);
      assert.equal(err.code, "INVALID_ORDER_BODY");
      assert.equal(err.retryable, false);
      assert.equal(err.requestId, null);
      assert.ok(err.details.problems.length > 0);
    }
    assert.equal(calls.length, 0);

    const edge = { ...ORDER_BODY, external_order_id: `web-${"1".repeat(20)}`, lines: [{ ...line, unit_price: 0 }] };
    assert.equal((await postOrder(edge)).httpStatus, 201);
    assert.equal(calls.length, 1);
  });

  it("reads an order back by external_order_id, and 404 NF_ORDER is null", async () => {
    serve(
      reply(200, envelope({ channel: "web", order: order({ status: "fulfilled" }), exceptions: [] })),
      reply(404, errorBody("NF_ORDER")),
    );
    const id = "web-10421/é";
    const found = await fetchOrder(id);
    assert.equal(calls[0].url.href, `${BASE}/orders/${encodeURIComponent(id)}`);
    assert.equal(calls[0].method, "GET");
    assert.equal(found.order.status, "fulfilled");
    assert.deepEqual(found.exceptions, []);
    assert.equal(await fetchOrder("web-99999"), null);
  });

  it("never retries 422 VAL_ORDER_UNFULFILLABLE, and keeps details.lines for the cart", async () => {
    const lines = [
      { sku: TIRE.sku, reason: "insufficient_stock", requested: 4, available: 2 },
      { sku: "GONE-1", reason: "unknown_sku" },
    ];
    serve(reply(422, errorBody("VAL_ORDER_UNFULFILLABLE", { userMessage: "Some items are no longer available.", details: { lines } })));
    const err = await failure(postOrder(ORDER_BODY, 5));
    assert.equal(err.status, 422);
    assert.equal(err.userMessage, "Some items are no longer available.");
    assert.deepEqual(err.details.lines, lines);
    assert.equal(calls.length, 1);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Errors (section 5)
   ──────────────────────────────────────────────────────────────────────────*/

describe("errors", () => {
  const SECTION_5 = [
    ["AUTH_002", 401, false],
    ["RATE_001", 429, true],
    ["NF_ROUTE", 404, false, { known_routes: ["GET /health", "GET /catalog"] }],
    ["NF_SKU", 404, false],
    ["NF_ORDER", 404, false],
    ["VAL_LIMIT", 400, false],
    ["VAL_CURSOR", 400, false],
    ["VAL_UPDATED_SINCE", 400, false],
    ["VAL_SKU", 400, false],
    ["VAL_SKUS", 400, false],
    ["VAL_SKUS_MAX", 400, false],
    ["VAL_JSON", 400, false],
    ["VAL_SIZE", 413, false],
    ["VAL_EXTERNAL_ORDER_ID", 400, false],
    ["VAL_ORDER_LINES", 400, false, { lines: [{ index: 0, sku: "NRTH-ICE-1956515-91H", reason: "quantity" }] }],
    ["VAL_ORDER_UNFULFILLABLE", 422, false, { lines: [{ sku: "GONE-1", reason: "unknown_sku" }] }],
    ["VAL_CHANNEL_INACTIVE", 409, false],
    ["SRV_CONFIG", 503, true],
    ["SRV_001", 500, true],
  ];

  for (const [code, status, retryable, details] of SECTION_5) {
    it(`${status} ${code} becomes a KaissaError with retryable ${retryable}`, async () => {
      const headers = status === 429 ? { "retry-after": "7" } : {};
      serve(reply(status, errorBody(code, { details }), headers));
      const err = await failure(kaissa("/catalog", {}, 3));

      assert.ok(err instanceof KaissaError);
      assert.equal(err.status, status);
      assert.equal(err.code, code);
      assert.equal(err.userMessage, `Shopper-safe message for ${code}`);
      assert.equal(err.requestId, REQUEST_ID);
      assert.deepEqual(err.details, details);
      assert.equal(err.retryable, retryable);
      assert.equal(err.message, `Kaissa ${code} (${status})`);
      assert.equal(calls.length, retryable ? 3 : 1);
      if (status === 429) {
        assert.equal(err.retryAfterSeconds, 7);
        assert.deepEqual(sleeps, [7000, 7000]);
      } else if (retryable) {
        assert.deepEqual(sleeps, [400, 800]);
      } else {
        assert.deepEqual(sleeps, []);
      }
    });
  }

  it("a network failure is status 0 NETWORK, retryable, and retried", async () => {
    serve(networkDown);
    const err = await failure(fetchCatalogPage({}, 2));
    assert.ok(err instanceof KaissaError);
    assert.equal(err.status, 0);
    assert.equal(err.code, "NETWORK");
    assert.equal(err.userMessage, "We could not reach the shop system.");
    assert.equal(err.requestId, null);
    assert.equal(err.retryable, true);
    assert.equal(calls.length, 2);
    assert.deepEqual(sleeps, [400]);
  });

  it("a timeout is a network failure too", async () => {
    serve(() => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    const err = await failure(fetchAvailabilityRows([TIRE.sku], 1));
    assert.equal(err.code, "NETWORK");
    assert.equal(err.status, 0);
    assert.equal(calls.length, 1);
  });

  it("recovers when the network is back on the next attempt", async () => {
    serve(networkDown, reply(200, catalogPage([TIRE])));
    const page = await fetchCatalogPage();
    assert.equal(page.data.length, 1);
    assert.equal(calls.length, 2);
  });

  it("backs off exponentially when there is no Retry-After", async () => {
    serve(reply(500, errorBody("SRV_001")));
    await failure(kaissa("/catalog", {}, 2));
    assert.deepEqual(sleeps, [400]);

    sleeps.length = 0;
    calls.length = 0;
    await failure(kaissa("/catalog", {}, 9));
    assert.deepEqual(sleeps, [400, 800, 1600, 3200, 6400, 12800, 25600, 51200]);
    assert.equal(calls.length, 9);
  });

  it("429 waits Retry-After seconds, then succeeds", async () => {
    serve(reply(429, errorBody("RATE_001"), { "retry-after": "3" }), reply(200, catalogPage([TIRE])));
    const page = await fetchCatalogPage({ limit: 10 }, 3);
    assert.equal(page.data.length, 1);
    assert.equal(calls.length, 2);
    assert.deepEqual(sleeps, [3000]);

    sleeps.length = 0;
    serve(reply(429, errorBody("RATE_001"), { "retry-after": "1" }), reply(200, catalogPage([TIRE])));
    await fetchCatalogPage();
    assert.deepEqual(sleeps, [1000]);
  });

  it("caps a long Retry-After at 2 s for a shopper and 60 s for a job", async () => {
    serve(reply(429, errorBody("RATE_001"), { "retry-after": "30" }));
    const shopper = await failure(fetchAvailabilityRows([TIRE.sku]));
    assert.equal(shopper.retryAfterSeconds, 30);
    assert.deepEqual(sleeps, [2000]);

    sleeps.length = 0;
    serve(reply(429, errorBody("RATE_001"), { "retry-after": "120" }));
    await failure(kaissa("/catalog", {}, 3));
    assert.deepEqual(sleeps, [60_000, 60_000]);
  });

  it("rejects api_version 2.0.0 as a hard error, without retrying", async () => {
    serve(reply(200, { ...catalogPage([TIRE]), api_version: "2.0.0" }));
    const err = await failure(fetchCatalogPage({}, 3));
    assert.equal(err.code, "API_MAJOR_MISMATCH");
    assert.equal(err.status, 200);
    assert.equal(err.retryable, false);
    assert.equal(err.details.api_version, "2.0.0");
    assert.equal(calls.length, 1);

    const noVersion = catalogPage([TIRE]);
    delete noVersion.api_version;
    serve(reply(200, noVersion));
    assert.equal((await failure(fetchCatalogPage({}, 1))).code, "API_MAJOR_MISMATCH");

    serve(reply(200, { ...catalogPage([TIRE]), api_version: "1.4.2" }));
    assert.equal((await fetchCatalogPage()).data.length, 1);
  });

  it("warns whenever deprecated_after is set, and not when it is null", async () => {
    const warn = mock.method(console, "warn", () => {});
    serve(
      reply(200, { ...catalogPage([TIRE]), deprecated_after: "2027-03-31T00:00:00Z" }),
      reply(200, catalogPage([TIRE])),
    );
    await fetchCatalogPage();
    assert.equal(warn.mock.callCount(), 1);
    const message = warn.mock.calls[0].arguments.join(" ");
    assert.ok(message.includes("2027-03-31"));
    assert.ok(message.includes("1.0.0"));
    await fetchCatalogPage();
    assert.equal(warn.mock.callCount(), 1);
  });

  it("treats success !== true as an error even on a 200", async () => {
    serve(reply(200, { success: false, requestId: REQUEST_ID, api_version: "1.0.0" }));
    const refused = await failure(kaissa("/catalog", {}, 3));
    assert.equal(refused.status, 200);
    assert.equal(refused.code, "UNKNOWN");
    assert.equal(refused.retryable, false);
    assert.equal(calls.length, 1);

    serve(() => new Response("not json", { status: 200 }));
    assert.equal((await failure(kaissa("/catalog", {}, 3))).code, "UNKNOWN");

    serve(() => new Response("<html>502 Bad Gateway</html>", { status: 502, headers: { "x-request-id": "edge-123" } }));
    const gateway = await failure(kaissa("/catalog", {}, 1));
    assert.equal(gateway.status, 502);
    assert.equal(gateway.code, "UNKNOWN");
    assert.equal(gateway.retryable, true);
    assert.equal(gateway.requestId, "edge-123");
    assert.equal(gateway.userMessage, "Something went wrong. Please try again.");
  });

  it("does not follow a redirect with the key", async () => {
    serve(() => new Response(null, { status: 307, headers: { location: "https://elsewhere.test/catalog" } }));
    const err = await failure(fetchCatalogPage({}, 3));
    assert.equal(err.status, 307);
    assert.equal(err.retryable, false);
    assert.equal(calls.length, 1);
  });

  it("ignores response fields it does not recognise", async () => {
    serve(
      reply(200, {
        ...catalogPage([{ ...TIRE, warranty_km: 80000 }], { total: 1 }),
        region: "ca-central",
      }),
    );
    const page = await fetchCatalogPage();
    assert.equal(page.data[0].sku, TIRE.sku);
  });

  it("logs code, status and requestId only, and never the key", async () => {
    const error = mock.method(console, "error", () => {});
    serve(reply(401, errorBody("AUTH_002", { userMessage: "Online ordering is unavailable." })));
    const err = await failure(fetchCatalogPage({}, 3));
    assert.equal(calls.length, 1);

    logKaissaFailure(err, "catalog sync");
    logKaissaFailure(new Error(`boom: Authorization: Bearer ${KEY} and again ${KEY}`), "checkout");
    logKaissaFailure("a string", "checkout");

    const lines = error.mock.calls.map((c) => c.arguments.map(String).join(" "));
    // Through the structured logger (src/lib/platform/log.ts): one event name
    // and the same four fields every time, so a log search can filter on code.
    assert.equal(
      lines[0],
      `[error] kaissa.request_failed where=catalog sync code=AUTH_002 status=401 requestId=${REQUEST_ID}`,
    );
    assert.equal(lines.length, 3);
    for (const line of lines) assert.equal(line.includes(KEY), false, line);
    const carried = JSON.stringify({ message: err.message, userMessage: err.userMessage, details: err.details, stack: err.stack });
    assert.equal(carried.includes(KEY), false);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Live availability
   ──────────────────────────────────────────────────────────────────────────*/

describe("live availability", () => {
  it("converts price to cents, keeps the catalogue price when price is null, and fills missing SKUs", async () => {
    serve(
      reply(
        200,
        envelope({
          channel: "web",
          data: [
            knownRow(TIRE, 226.46),
            knownRow(SERVICE, null),
            { ...knownRow(BACKORDER_TIRE), price: "199.99" },
            unknownRow("GONE-1"),
          ],
          unknown_skus: ["GONE-1"],
        }),
      ),
    );
    const wanted = [TIRE.sku, SERVICE.sku, BACKORDER_TIRE.sku, "GONE-1", "NEVER-RETURNED"];
    const rows = await availabilityFresh(wanted);

    assert.deepEqual([...rows.keys()], wanted);
    assert.deepEqual(rows.get(TIRE.sku), {
      sku: TIRE.sku,
      known: true,
      orderable: true,
      stocked: true,
      available: 12,
      inStock: true,
      backorderable: false,
      webPriceCents: 22646,
    });
    assert.equal(rows.get(SERVICE.sku).webPriceCents, null);
    assert.equal(rows.get(BACKORDER_TIRE.sku).webPriceCents, 19999);
    const unknown = {
      known: false,
      orderable: false,
      stocked: null,
      available: 0,
      inStock: false,
      backorderable: false,
      webPriceCents: null,
    };
    assert.deepEqual(rows.get("GONE-1"), { sku: "GONE-1", ...unknown });
    assert.deepEqual(rows.get("NEVER-RETURNED"), { sku: "NEVER-RETURNED", ...unknown });
  });

  it("caches display rows for 30 s per SKU; the fresh path never uses the cache", async () => {
    let now = 1_000_000;
    setAvailabilityClockForTests(() => now);
    serve(echoAvailability((sku) => ({ ...knownRow(TIRE, 226.46), sku })));

    const first = await availabilityForDisplay(["A"]);
    assert.equal(first.reachable, true);
    assert.equal(first.rows.get("A").webPriceCents, 22646);
    assert.equal(calls.length, 1);

    now += 29_000;
    await availabilityForDisplay(["A"]);
    assert.equal(calls.length, 1);

    const both = await availabilityForDisplay(["A", "B"]);
    assert.equal(both.rows.size, 2);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].body.skus, ["B"]);

    now += 1_001;
    await availabilityForDisplay(["A", "B"]);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[2].body.skus, ["A"]);

    await availabilityFresh(["A"]);
    await availabilityFresh(["A"]);
    assert.equal(calls.length, 5);
  });

  it("unreachable: display returns no rows and never throws, then pauses; fresh throws", async () => {
    const error = mock.method(console, "error", () => {});
    let now = 5_000_000;
    setAvailabilityClockForTests(() => now);
    serve(networkDown);

    assert.deepEqual(await availabilityForDisplay([TIRE.sku]), { rows: new Map(), reachable: false });
    assert.equal(calls.length, 2);

    const err = await failure(availabilityFresh([TIRE.sku]));
    assert.ok(err instanceof KaissaError);
    assert.equal(err.code, "NETWORK");
    assert.equal(calls.length, 4);

    serve(echoAvailability((sku) => ({ ...knownRow(TIRE), sku })));
    now += 5_000;
    assert.deepEqual(await availabilityForDisplay([TIRE.sku]), { rows: new Map(), reachable: false });
    assert.equal(calls.length, 4);

    now += 5_001;
    const back = await availabilityForDisplay([TIRE.sku]);
    assert.equal(back.reachable, true);
    assert.equal(calls.length, 5);

    assert.ok(error.mock.callCount() >= 1);
    for (const c of error.mock.calls) assert.equal(c.arguments.join(" ").includes(KEY), false);
  });

  it("a refused key does not pause display, since retrying later will not be slower", async () => {
    mock.method(console, "error", () => {});
    serve(reply(401, errorBody("AUTH_002")));
    assert.equal((await availabilityForDisplay([TIRE.sku])).reachable, false);
    assert.equal((await availabilityForDisplay([TIRE.sku])).reachable, false);
    assert.equal(calls.length, 2);
  });

  it("demo mode: display is unreachable without a request, and fresh refuses", async () => {
    delete process.env.KAISSA_STOREFRONT_URL;
    serve(echoAvailability((sku) => ({ ...knownRow(TIRE), sku })));
    assert.deepEqual(await availabilityForDisplay([TIRE.sku]), { rows: new Map(), reachable: false });
    const err = await failure(availabilityFresh([TIRE.sku]));
    assert.equal(err.code, "NOT_CONFIGURED");
    assert.equal(calls.length, 0);
  });
});
