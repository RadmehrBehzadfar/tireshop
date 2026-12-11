/**
 * The storefront key's shared budget (P-052), against a real (in-memory)
 * Postgres: the counters live in rate_limits so they hold across every
 * instance of the site.
 *
 *   node --test src/lib/kaissa/__tests__/availability-budget.test.mjs
 *
 * Kaissa allows one key 120 requests a minute for the whole site. What is
 * being guarded: anonymous page renders and add-to-cart cannot spend the part
 * of that minute checkout needs, a single caller or cart cannot spend the
 * site's share, and identical reads in flight together cost one request.
 */

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

import "../../../test/setup.mjs";
import { setupTestDatabase } from "../../../test/index.mjs";

process.env.KAISSA_STOREFRONT_URL = "http://127.0.0.1:54321/functions/v1/storefront-api";
process.env.KAISSA_STOREFRONT_KEY = "test-key-all-scopes";

setupTestDatabase();

const { KaissaError, setKaissaFetchForTests, setKaissaSleepForTests } = await import("@/lib/kaissa/client");
const { availabilityForDisplay, availabilityFresh, resetAvailabilityCacheForTests } = await import(
  "@/lib/kaissa/availability"
);

let calls = 0;
/** When set, each request waits on it: to hold reads in flight together. */
let hold = null;

function row(sku) {
  return {
    sku,
    known: true,
    product_id: `kid-${sku}`,
    price: 226.46,
    stocked: true,
    available: 8,
    in_stock: true,
    backorderable: false,
    orderable: true,
  };
}

before(() => {
  setKaissaSleepForTests(async () => {});
  setKaissaFetchForTests(async (_url, init) => {
    calls += 1;
    if (hold) await hold;
    const skus = JSON.parse(String(init.body)).skus;
    return new Response(
      JSON.stringify({
        success: true,
        requestId: "req-a",
        api_version: "1.0.0",
        deprecated_after: null,
        channel: "web",
        data: skus.map(row),
        unknown_skus: [],
      }),
      { status: 200, headers: { "content-type": "application/json", "x-request-id": "req-a" } },
    );
  });
});

after(() => {
  setKaissaFetchForTests(null);
  setKaissaSleepForTests(null);
});

beforeEach(() => {
  calls = 0;
  hold = null;
  resetAvailabilityCacheForTests();
});

async function refusal(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail("expected the read to be refused");
}

test("add to cart: one caller gets 20 reads a minute, then a retryable 'busy' that costs Kaissa nothing", async () => {
  for (let n = 0; n < 20; n += 1) {
    await availabilityFresh(["A-1"], { purpose: "cart", caller: { ip: "203.0.113.5", cartId: 1000 + n } });
  }
  assert.equal(calls, 20);
  const error = await refusal(
    availabilityFresh(["A-1"], { purpose: "cart", caller: { ip: "203.0.113.5", cartId: 5000 } }),
  );
  assert.ok(error instanceof KaissaError);
  assert.equal(error.status, 429);
  assert.equal(error.code, "RATE_LOCAL");
  assert.equal(error.retryable, true);
  assert.equal(calls, 20, "a refused read is never sent");
});

test("add to cart: one cart gets 20 reads a minute, whatever address it comes from", async () => {
  for (let n = 0; n < 20; n += 1) {
    await availabilityFresh(["A-1"], { purpose: "cart", caller: { ip: `198.51.100.${n}`, cartId: 7 } });
  }
  const error = await refusal(availabilityFresh(["A-1"], { purpose: "cart", caller: { ip: "198.51.100.99", cartId: 7 } }));
  assert.equal(error.code, "RATE_LOCAL");
});

test("add to cart: the whole site gets a quarter of the key's minute", async () => {
  // 120 a minute x 25% = 30, spread over callers that are each well inside their own limit.
  for (let n = 0; n < 30; n += 1) {
    await availabilityFresh(["A-1"], { purpose: "cart", caller: { ip: `192.0.2.${n}`, cartId: n } });
  }
  const error = await refusal(availabilityFresh(["A-1"], { purpose: "cart", caller: { ip: "192.0.2.200", cartId: 200 } }));
  assert.equal(error.code, "RATE_LOCAL");
  assert.equal(calls, 30);
});

test("checkout is never throttled here: it is what the budget is kept for", async () => {
  for (let n = 0; n < 30; n += 1) {
    await availabilityFresh(["A-1"], { purpose: "cart", caller: { ip: `192.0.2.${n}`, cartId: n } });
  }
  await refusal(availabilityFresh(["A-1"], { purpose: "cart", caller: { ip: "192.0.2.201", cartId: 201 } }));
  const rows = await availabilityFresh(["A-1"], { purpose: "checkout", caller: { ip: "192.0.2.201", cartId: 201 } });
  assert.equal(rows.get("A-1").orderable, true);
  // A caller that has not opted in to the cart budget counts as checkout.
  assert.equal((await availabilityFresh(["A-1"])).get("A-1").orderable, true);
});

test("page renders: over their share of the key, pages say 'being confirmed' without asking Kaissa", async () => {
  // 120 x 30% = 36 renders a minute that reach Kaissa; each asks for a different SKU so none is cached.
  for (let n = 0; n < 36; n += 1) {
    const { reachable } = await availabilityForDisplay([`D-${n}`]);
    assert.equal(reachable, true, `render ${n}`);
  }
  assert.equal(calls, 36);
  const over = await availabilityForDisplay(["D-over"]);
  assert.equal(over.reachable, false);
  assert.equal(over.rows.size, 0);
  assert.equal(calls, 36);
  // What is already cached is still shown: the cap only stops new requests.
  const cached = await availabilityForDisplay(["D-1"]);
  assert.equal(cached.reachable, true);
  assert.equal(calls, 36);
});

test("identical reads in flight together cost one request", async () => {
  let release;
  hold = new Promise((resolve) => {
    release = resolve;
  });
  const reads = [
    availabilityFresh(["A-1", "B-1"]),
    availabilityFresh(["B-1", "A-1"]),
    availabilityFresh(["A-1", "B-1"], { purpose: "checkout" }),
  ];
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  const results = await Promise.all(reads);
  assert.equal(calls, 1);
  for (const rows of results) assert.equal(rows.get("B-1").available, 8);

  // Once settled, the next read asks again: single-flight is not a cache.
  hold = null;
  await availabilityFresh(["A-1", "B-1"]);
  assert.equal(calls, 2);
});
