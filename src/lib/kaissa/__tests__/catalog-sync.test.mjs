/**
 * src/lib/kaissa/catalog-sync.ts — the code that takes products off sale.
 *
 *   node --test src/lib/kaissa/__tests__/catalog-sync.test.mjs
 *
 * Kaissa is an injected fetch; the database is the shared Postgres harness
 * (the real migrated schema in memory, emptied before every test).
 *
 * What is being guarded (P-070, P-071, P-084, P-024):
 *   - a product Kaissa stops listing is delisted, but ONLY after a pass that
 *     read the whole catalogue: a failed page, a cursor that never ends, the
 *     time budget or a refused start delists nothing and records `failed`;
 *   - VAL_CURSOR restarts the listing once, and only once;
 *   - two passes never run at once, and a pass only delists rows last written
 *     before it began;
 *   - a run killed mid-flight does not read `running` forever;
 *   - every change to products.stock has its inventory_movements entry;
 *   - website enrichment (curated brand, tread programme, blurb) survives.
 */

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";

import "../../../test/setup.mjs";
import { rowsOf, seedBrand, seedProduct, setupTestDatabase } from "../../../test/index.mjs";

process.env.KAISSA_STOREFRONT_URL = "http://127.0.0.1:54321/functions/v1/storefront-api";
process.env.KAISSA_STOREFRONT_KEY = "test-key-all-scopes";
process.env.SHOP_NOTIFY_EMAIL = "shop@example.test";

setupTestDatabase();

const { eq } = await import("drizzle-orm");
const { db, emailOutbox, inventoryMovements, kaissaListings, kaissaSyncRuns, products } = await import("@/db");
const { setKaissaFetchForTests, setKaissaSleepForTests } = await import("@/lib/kaissa/client");
const { syncCatalog, parseTireSize, SYNC_STALE_MS, pageAttempts } = await import("@/lib/kaissa/catalog-sync");

/* ── Kaissa, faked ───────────────────────────────────────────────────────── */

/** URLs the sync asked for, in order. */
let requested = [];
/** One responder per request, in order; the last one repeats. */
let replies = [];

function envelope(extra) {
  return { success: true, requestId: "req-sync", api_version: "1.0.0", deprecated_after: null, ...extra };
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-request-id": "req-sync" },
  });
}

function page(data, { next = null } = {}) {
  return () =>
    json(
      200,
      envelope({
        channel: "web",
        data,
        page: { limit: 100, count: data.length, has_more: next !== null, next_cursor: next },
      }),
    );
}

function failure(status, code) {
  return () =>
    json(status, {
      success: false,
      error: {
        success: false,
        class: `${code.split("_")[0]}_`,
        code,
        message: "for the logs",
        userMessage: "Something went wrong.",
        requestId: "req-sync",
        timestamp: new Date().toISOString(),
      },
    });
}

function tire(sku, overrides = {}) {
  return {
    id: `kid-${sku}`,
    sku,
    custom_sku: null,
    name: `Northline Ice ${sku}`,
    brand: "Northline",
    category: "tires",
    subcategory: "winter",
    price: 226.46,
    currency: "CAD",
    attributes: { tire_size: "225/65R17", season: "winter" },
    tire_size: "225/65R17",
    season: "winter",
    load_index: "102",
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

before(() => {
  setKaissaSleepForTests(async () => {});
  setKaissaFetchForTests(async (url) => {
    requested.push(new URL(String(url)));
    const next = replies.length > 1 ? replies.shift() : replies[0];
    if (!next) throw new Error(`the fake Kaissa had no reply for ${String(url)}`);
    return next();
  });
});

after(() => {
  setKaissaFetchForTests(null);
  setKaissaSleepForTests(null);
});

beforeEach(() => {
  requested = [];
  replies = [];
});

const listing = async (sku) =>
  (await db.select().from(kaissaListings).where(eq(kaissaListings.sku, sku)).limit(1))[0];
const product = async (sku) => (await db.select().from(products).where(eq(products.sku, sku)).limit(1))[0];
const runs = () => rowsOf(kaissaSyncRuns);

/** A listing the website already has from an earlier pass, orderable. */
async function earlierListing(sku, { syncedAt = Date.now() - 86_400_000, syncRunId = 999 } = {}) {
  await db.insert(kaissaListings).values({
    sku,
    kaissaProductId: `kid-${sku}`,
    name: sku,
    orderable: true,
    stocked: true,
    inStock: true,
    available: 4,
    syncedAt,
    syncRunId,
  });
}

/* ────────────────────────────────────────────────────────────────────────────
   A clean pass
   ──────────────────────────────────────────────────────────────────────────*/

test("a full two-page pass mirrors every product and delists the one Kaissa no longer lists", async () => {
  await earlierListing("GONE-1");
  replies = [page([tire("A-1"), tire("A-2")], { next: "c2" }), page([tire("B-1")])];

  const result = await syncCatalog({ attempts: 1 });

  assert.equal(result.status, "ok");
  assert.equal(result.seen, 3);
  assert.equal(result.upserted, 3);
  assert.equal(result.deactivated, 1);
  assert.equal(requested.length, 2);
  assert.equal(requested[1].searchParams.get("cursor"), "c2");

  assert.equal((await listing("GONE-1")).orderable, false, "not seen in a full pass: off sale");
  for (const sku of ["A-1", "A-2", "B-1"]) {
    const row = await listing(sku);
    assert.equal(row.orderable, true, sku);
    assert.equal(row.syncRunId, result.runId, sku);
    assert.equal(row.priceCents, 22646, sku);
    const mirrored = await product(sku);
    assert.equal(mirrored.priceCents, 22646);
    assert.equal(mirrored.sizeCode, "225/65R17");
    assert.equal(mirrored.category, "winter");
    assert.equal(mirrored.stock, 12);
    assert.equal(row.productId, mirrored.id);
  }

  const [run] = await runs();
  assert.equal(run.status, "ok");
  assert.equal(run.pages, 2);
  assert.equal(run.productsSeen, 3);
  assert.equal(run.productsDeactivated, 1);
  assert.ok(run.finishedAt >= run.startedAt);
});

test("P-084: every stock number the sync writes has its ledger entry, and the ledger sums to the column", async () => {
  replies = [page([tire("A-1", { available: 12 })])];
  await syncCatalog({ attempts: 1 });
  replies = [page([tire("A-1", { available: 9 })])];
  await syncCatalog({ attempts: 1 });
  replies = [page([tire("A-1", { available: 9 })])];
  await syncCatalog({ attempts: 1 });

  const mirrored = await product("A-1");
  assert.equal(mirrored.stock, 9);
  const ledger = (await rowsOf(inventoryMovements)).filter((move) => move.productId === mirrored.id);
  assert.deepEqual(
    ledger.map((move) => [move.reason, move.delta, move.balanceAfter]),
    [
      ["sync", 12, 12],
      ["sync", -3, 9],
    ],
    "an unchanged count writes nothing",
  );
  assert.equal(
    ledger.reduce((sum, move) => sum + move.delta, 0),
    mirrored.stock,
  );
  assert.ok(ledger.every((move) => /^kaissa-sync-\d+$/.test(move.reference)));
});

test("P-084: a product the website already stocked gets the difference, not a second full count", async () => {
  const existing = await seedProduct({ sku: "A-1", stock: 20 });
  replies = [page([tire("A-1", { available: 14 })])];
  await syncCatalog({ attempts: 1 });
  const ledger = await rowsOf(inventoryMovements);
  assert.deepEqual(
    ledger.map((move) => [move.productId, move.delta, move.balanceAfter]),
    [[existing.id, -6, 14]],
  );
});

test("services are mirrored with no stock and no ledger entry", async () => {
  replies = [
    page([
      tire("SVC-MB", {
        name: "Mount and balance",
        brand: null,
        category: "service",
        subcategory: null,
        stocked: false,
        available: null,
        tire_size: null,
        season: null,
        attributes: {},
        price: 30,
      }),
    ]),
  ];
  await syncCatalog({ attempts: 1 });
  const service = await product("SVC-MB");
  assert.equal(service.kind, "service");
  assert.equal(service.category, "install");
  assert.equal(service.stock, 0);
  assert.equal((await rowsOf(inventoryMovements)).length, 0);
});

test("what the website curated survives: brand, tread programme, blurb", async () => {
  const house = await seedBrand({ slug: "torch", name: "Torch" });
  await seedProduct({ sku: "A-1", brand: house.id, treadPattern: "allterrain", blurb: "Written by the shop." });
  replies = [page([tire("A-1", { brand: null, name: "Renamed in Kaissa" })])];
  await syncCatalog({ attempts: 1 });
  const mirrored = await product("A-1");
  assert.equal(mirrored.brandId, house.id, "a blank brand in Kaissa never erases a curated one");
  assert.equal(mirrored.treadPattern, "allterrain");
  assert.equal(mirrored.blurb, "Written by the shop.");
  assert.equal(mirrored.name, "Renamed in Kaissa", "Kaissa is authoritative for the name");
});

test("an all-terrain tire that is also 3PMSF files under all-terrain, not its season", async () => {
  replies = [page([tire("AT-1", { subcategory: "All-terrain", season: "all_weather" }), tire("AW-1", { subcategory: null, season: "all_weather" })])];
  await syncCatalog({ attempts: 1 });
  assert.equal((await product("AT-1")).category, "all-terrain");
  assert.equal((await product("AW-1")).category, "all-weather");
});

test("tire sizes parse the forms Kaissa sends", () => {
  assert.deepEqual(parseTireSize("LT265/70R17"), { width: 265, aspect: 70, rim: 17, sizeCode: "265/70R17" });
  assert.deepEqual(parseTireSize("P225/65ZR17"), { width: 225, aspect: 65, rim: 17, sizeCode: "225/65R17" });
  assert.equal(parseTireSize("225/75R17.5"), null, "a half-inch commercial rim is not half-matched");
  assert.equal(parseTireSize(null), null);
});

/* ────────────────────────────────────────────────────────────────────────────
   Passes that did not see everything (P-071)
   ──────────────────────────────────────────────────────────────────────────*/

test("a 5xx on page 2 fails the run and delists nothing", async () => {
  await earlierListing("OLD-1");
  replies = [page([tire("A-1")], { next: "c2" }), failure(503, "SRV_UNAVAILABLE")];

  const result = await syncCatalog({ attempts: 1 });

  assert.equal(result.status, "failed");
  assert.equal(result.deactivated, 0);
  assert.equal(result.errorCode, "SRV_UNAVAILABLE");
  assert.equal((await listing("OLD-1")).orderable, true, "a half-read catalogue delists nothing");
  assert.equal((await listing("A-1")).orderable, true, "what was read is still written");
  const [run] = await runs();
  assert.equal(run.status, "failed");
  assert.equal(run.productsDeactivated, 0);
  assert.equal(run.requestId, "req-sync");
});

test("VAL_CURSOR restarts the listing from the top once, and the pass then completes", async () => {
  await earlierListing("OLD-1");
  replies = [
    page([tire("A-1")], { next: "stale" }),
    failure(400, "VAL_CURSOR"),
    page([tire("A-1")], { next: "c2" }),
    page([tire("B-1")]),
  ];
  const result = await syncCatalog({ attempts: 1 });
  assert.equal(result.status, "ok");
  assert.equal(result.seen, 2);
  assert.equal(result.deactivated, 1);
  assert.deepEqual(
    requested.map((url) => url.searchParams.get("cursor")),
    [null, "stale", null, "c2"],
  );
});

test("a second VAL_CURSOR is a bug, not a hiccup: the run fails and delists nothing", async () => {
  await earlierListing("OLD-1");
  replies = [
    page([tire("A-1")], { next: "stale" }),
    failure(400, "VAL_CURSOR"),
    page([tire("A-1")], { next: "stale" }),
    failure(400, "VAL_CURSOR"),
  ];
  const result = await syncCatalog({ attempts: 1 });
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "VAL_CURSOR");
  assert.equal((await listing("OLD-1")).orderable, true);
  assert.equal(requested.length, 4, "one restart, then give up");
});

test("a catalogue that never ends is TRUNCATED: failed, nothing delisted", async () => {
  await earlierListing("OLD-1");
  let n = 0;
  replies = [() => page([tire(`P-${(n += 1)}`)], { next: `c${n + 1}` })()];
  const result = await syncCatalog({ attempts: 1, maxPages: 3 });
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "TRUNCATED");
  assert.equal(result.deactivated, 0);
  assert.equal(requested.length, 3);
  assert.equal((await listing("OLD-1")).orderable, true);
  const [run] = await runs();
  assert.match(run.message, /did not end within 3 pages/);
});

test("running out of time is TIME_BUDGET: failed, nothing delisted, and it says so instead of `running`", async () => {
  await earlierListing("OLD-1");
  replies = [page([tire("A-1")])];
  const result = await syncCatalog({ attempts: 1, deadline: Date.now() - 1 });
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "TIME_BUDGET");
  assert.equal(requested.length, 0);
  assert.equal((await listing("OLD-1")).orderable, true);
  assert.equal((await runs())[0].status, "failed");
});

test("a refused key fails the run and tells the shop once an hour", async () => {
  replies = [failure(401, "AUTH_002")];
  const first = await syncCatalog({ attempts: 1 });
  replies = [failure(401, "AUTH_002")];
  await syncCatalog({ attempts: 1 });
  assert.equal(first.status, "failed");
  assert.equal(first.errorCode, "AUTH_002");
  const alerts = (await rowsOf(emailOutbox)).filter((email) => email.kind === "integration_alert");
  assert.equal(alerts.length, 1, "deduped by the hour");
  assert.equal(alerts[0].toAddress, "shop@example.test");
  assert.doesNotMatch(alerts[0].bodyText, /test-key-all-scopes/);
});

/* ────────────────────────────────────────────────────────────────────────────
   Overlap (P-070) and dead runs (P-024)
   ──────────────────────────────────────────────────────────────────────────*/

test("a second pass while one is running is refused before it asks Kaissa anything", async () => {
  const now = Date.now();
  await db.insert(kaissaSyncRuns).values({ kind: "catalog_full", status: "running", startedAt: now - 60_000 });
  await earlierListing("OLD-1");
  replies = [page([])];

  const result = await syncCatalog({ attempts: 1 });
  assert.equal(result.status, "failed");
  assert.equal(result.errorCode, "ALREADY_RUNNING");
  assert.equal(result.runId, null);
  assert.equal(requested.length, 0);
  assert.equal((await listing("OLD-1")).orderable, true);
  assert.equal((await runs()).length, 1, "no second run row");
});

test("two passes started together: exactly one runs", async () => {
  replies = [page([tire("A-1")])];
  const results = await Promise.all([syncCatalog({ attempts: 1 }), syncCatalog({ attempts: 1 })]);
  const codes = results.map((result) => result.errorCode).sort();
  assert.deepEqual(codes, ["ALREADY_RUNNING", null].sort());
  assert.equal((await runs()).length, 1);
});

test("a run killed mid-flight is marked INTERRUPTED by the next one, which then runs", async () => {
  const now = Date.now();
  const [dead] = await db
    .insert(kaissaSyncRuns)
    .values({ kind: "catalog_full", status: "running", startedAt: now - SYNC_STALE_MS - 60_000 })
    .returning({ id: kaissaSyncRuns.id });
  replies = [page([tire("A-1")])];

  const result = await syncCatalog({ attempts: 1 });
  assert.equal(result.status, "ok");
  const rows = await runs();
  const old = rows.find((row) => row.id === dead.id);
  assert.equal(old.status, "failed");
  assert.equal(old.errorCode, "INTERRUPTED");
  assert.match(old.message, /Nothing was delisted/);
});

test("review: a sync killed at its time limit never blocks the run the job lease lets through", async () => {
  // The job lease frees a dead run at maxDuration + grace (lib/jobs/run). The
  // sync's own staleness must be no longer, or every run in between is
  // refused with "another catalogue sync is running" although none is.
  const { JOBS } = await import("@/lib/jobs/schedule");
  const limitMs = JOBS["kaissa-catalog-sync"].maxDurationSeconds * 1000;
  assert.ok(SYNC_STALE_MS <= limitMs, `SYNC_STALE_MS ${SYNC_STALE_MS} must not exceed the job's limit ${limitMs}`);

  // Killed by the platform at 300 s; the lease has just freed at 310 s.
  const now = Date.now();
  const [dead] = await db
    .insert(kaissaSyncRuns)
    .values({ kind: "catalog_full", status: "running", startedAt: now - limitMs - 5_000 })
    .returning({ id: kaissaSyncRuns.id });
  replies = [page([tire("A-1")])];

  const result = await syncCatalog({ attempts: 1 });
  assert.equal(result.errorCode, null, "not refused as ALREADY_RUNNING");
  assert.equal(result.status, "ok");
  const old = (await runs()).find((row) => row.id === dead.id);
  assert.equal(old.errorCode, "INTERRUPTED");
});

test("a pass never delists a row written after it began (another pass's evidence)", async () => {
  // Written by some other pass after this one started: it is that pass's call.
  await earlierListing("NEWER-1", { syncedAt: Date.now() + 3_600_000, syncRunId: 12345 });
  await earlierListing("OLDER-1");
  replies = [page([tire("A-1")])];
  const result = await syncCatalog({ attempts: 1 });
  assert.equal(result.status, "ok");
  assert.equal((await listing("NEWER-1")).orderable, true);
  assert.equal((await listing("OLDER-1")).orderable, false);
});

test("with Kaissa not configured the run is recorded failed NOT_CONFIGURED and nothing changes", async () => {
  const url = process.env.KAISSA_STOREFRONT_URL;
  delete process.env.KAISSA_STOREFRONT_URL;
  try {
    await earlierListing("OLD-1");
    const result = await syncCatalog({ attempts: 1 });
    assert.equal(result.errorCode, "NOT_CONFIGURED");
    assert.equal(requested.length, 0);
    assert.equal((await listing("OLD-1")).orderable, true);
  } finally {
    process.env.KAISSA_STOREFRONT_URL = url;
  }
});

test("review: each page takes only the attempts that can finish before the stale mark, so a live pass never reads as dead", async () => {
  const { worstCaseCallMs } = await import("@/lib/kaissa/client");
  // Four attempts, each timing out, with the job's long waits between: 220 s.
  assert.equal(worstCaseCallMs(4), 220_000);
  assert.equal(worstCaseCallMs(1), 10_000);
  const start = 1_000_000;
  const hardStop = start + SYNC_STALE_MS - 20_000;
  assert.equal(pageAttempts(4, start, hardStop), 4, "the first page can afford the full retry");
  // At the 240 s budget line two short-wait attempts (22 s) still fit, not four (220 s).
  assert.equal(pageAttempts(4, start + 240_000, hardStop), 2);
  assert.equal(pageAttempts(4, start + 262_000, hardStop), 1);
  assert.equal(pageAttempts(4, hardStop - 5_000, hardStop), 0, "nothing fits: the pass stops as TIME_BUDGET");
  for (let t = start; t < hardStop; t += 7_000) {
    const n = pageAttempts(4, t, hardStop);
    if (n > 0) assert.ok(t + worstCaseCallMs(n) <= hardStop, `a page started at ${t - start} ms ends in time`);
  }
});
