/**
 * The scripted assistant's voice.
 *
 * The rate limiter's tests moved to ./rate-limit.test.mjs when the limiter
 * moved into the database.
 *
 * The module is pure by construction, so every branch of what the assistant
 * says is asserted here without a database, a network or a model. The plan is
 * handed in and the tool result is faked, which is exactly the seam the
 * provider uses at runtime.
 */

import assert from "node:assert/strict";
import test from "node:test";

import "../../promotions/__tests__/ts-loader.mjs";

const { composeReply, toolForPlan } = await import("../wording.ts");

const okResult = (data) => ({ ok: true, summary: "", data });
const emptyResult = (data) => ({ ok: false, summary: "", data });

const TIRE = {
  name: "Torch W-1",
  size: "225/65R17",
  priceEach: "$189.95",
  priceSetOfFour: "$759.80",
  stock: "41 in stock",
  promotion: null,
  href: "/tires/TRC-W1-2256517",
};

/* ─────────────────────────────────────────────────────────── plan → tool ── */

test("each plan asks for the tool it needs", () => {
  assert.equal(toolForPlan({ kind: "orders" }).name, "my_recent_orders");
  assert.equal(toolForPlan({ kind: "shop" }).name, "shop_details");
  assert.equal(toolForPlan({ kind: "services", wantsStorage: true }).name, "service_pricing");
  assert.equal(
    toolForPlan({ kind: "fitment", vehicle: { year: 2019, make: "Honda", model: "Civic" } }).name,
    "fitment_lookup",
  );
  assert.equal(
    toolForPlan({ kind: "search", size: "225/65R17", category: null, budget: null }).name,
    "search_tires",
  );
});

test("plans that need no lookup ask for no tool", () => {
  assert.equal(toolForPlan({ kind: "greeting" }), null);
  assert.equal(toolForPlan({ kind: "unknown" }), null);
  assert.equal(toolForPlan({ kind: "sign-in-first" }), null);
});

test("a vehicle with no year does not send a null year upstream", () => {
  const call = toolForPlan({ kind: "fitment", vehicle: { year: null, make: "Honda", model: "Civic" } });
  assert.ok(!("year" in call.args), "year should be omitted, not null");
  assert.equal(call.args.make, "Honda");
});

test("search always asks for in-stock tires", () => {
  const call = toolForPlan({ kind: "search", size: null, category: "winter", budget: 200 });
  assert.equal(call.args.inStockOnly, true);
  assert.equal(call.args.category, "winter");
  assert.equal(call.args.maxPriceEach, 200);
  assert.ok(!("size" in call.args));
});

/* ────────────────────────────────────────────────────────────── wording ── */

test("a signed-out order question points at sign-in and never at records", () => {
  const reply = composeReply({ kind: "sign-in-first" }, null, false);
  assert.match(reply, /\(\/login\)/);
  assert.ok(!/\bFH-\d/.test(reply), "must not name an order");
});

test("orders are listed with reference, date, total and status", () => {
  const reply = composeReply(
    { kind: "orders" },
    okResult({
      orders: [{ reference: "FH-2026-0142", status: "fulfilled", placed: "2026-03-02", total: "$812.44" }],
    }),
    true,
  );
  assert.match(reply, /FH-2026-0142/);
  assert.match(reply, /\$812\.44/);
  assert.match(reply, /fulfilled/);
  assert.match(reply, /\(\/account\/orders\)/);
});

test("an account with no orders says so plainly", () => {
  const reply = composeReply({ kind: "orders" }, emptyResult({ orders: [] }), true);
  assert.match(reply, /no orders/i);
});

test("a search with results quotes the prices it was given, unaltered", () => {
  const reply = composeReply(
    { kind: "search", size: "225/65R17", category: "winter", budget: null },
    okResult({ matched: 1, tires: [TIRE] }),
    false,
  );
  assert.match(reply, /\$189\.95 each/);
  assert.match(reply, /\$759\.80 for four/);
  assert.match(reply, /225\/65R17/);
  assert.match(reply, /\(\/tires\/TRC-W1-2256517\)/);
});

test("a search that matched more than it shows says so", () => {
  const reply = composeReply(
    { kind: "search", size: null, category: null, budget: null },
    okResult({ matched: 40, tires: [TIRE] }),
    false,
  );
  assert.match(reply, /40 tires/);
  assert.match(reply, /here are 1/);
});

test("an empty search offers a next step rather than a dead end", () => {
  const reply = composeReply(
    { kind: "search", size: "999/99R99", category: null, budget: null },
    emptyResult({ matched: 0, tires: [] }),
    false,
  );
  assert.match(reply, /nothing on the shelf/i);
  assert.match(reply, /\(\/tires\)/);
  assert.match(reply, /905-555-0100/);
});

test("an unreadable size is explained, not silently ignored", () => {
  const reply = composeReply(
    { kind: "search", size: null, category: null, budget: null },
    emptyResult({ error: "unparseable_size", received: "22x65x17" }),
    false,
  );
  assert.match(reply, /22x65x17/);
  assert.match(reply, /225\/65R17/, "should show the shape of a real size");
});

test("fitment lists each position and its stock", () => {
  const reply = composeReply(
    { kind: "fitment", vehicle: { year: 2019, make: "Honda", model: "Civic" } },
    okResult({
      vehicle: { year: 2019, make: "Honda", model: "Civic" },
      fitments: [{ position: "all", size: "215/55R16", stockedCount: 3, tires: [TIRE] }],
    }),
    false,
  );
  assert.match(reply, /2019 Honda Civic/);
  assert.match(reply, /215\/55R16/);
  assert.match(reply, /3 in stock/);
});

test("a staggered fit names the position", () => {
  const reply = composeReply(
    { kind: "fitment", vehicle: { year: 2020, make: "BMW", model: "M3" } },
    okResult({
      vehicle: { year: 2020, make: "BMW", model: "M3" },
      fitments: [
        { position: "front", size: "255/40R19", stockedCount: 1, tires: [TIRE] },
        { position: "rear", size: "275/35R20", stockedCount: 0, tires: [] },
      ],
    }),
    false,
  );
  assert.match(reply, /\(front\)/);
  assert.match(reply, /\(rear\)/);
  assert.match(reply, /nothing on the shelf/i);
});

test("an unknown vehicle explains where to read the size", () => {
  const reply = composeReply(
    { kind: "fitment", vehicle: { year: 1994, make: "Lada", model: "Niva" } },
    emptyResult({ error: "not_found" }),
    false,
  );
  assert.match(reply, /1994 Lada Niva/);
  assert.match(reply, /door jamb/);
  assert.match(reply, /\(\/fitment\)/);
});

test("a storage question answers with storage, not with fitting", () => {
  const reply = composeReply(
    { kind: "services", wantsStorage: true },
    okResult({
      services: [
        { name: "Seasonal storage", price: "$89.95", per: "per season" },
        { name: "Mount and balance", price: "$25.00", per: "per tire" },
      ],
    }),
    false,
  );
  assert.match(reply, /Seasonal storage/);
  assert.ok(!reply.includes("Mount and balance"), "should not lead with fitting");
  assert.match(reply, /\(\/storage\)/);
});

test("a fitting question answers with fitting, not with storage", () => {
  const reply = composeReply(
    { kind: "services", wantsStorage: false },
    okResult({
      services: [
        { name: "Seasonal storage", price: "$89.95", per: "per season" },
        { name: "Mount and balance", price: "$25.00", per: "per tire" },
      ],
    }),
    false,
  );
  assert.match(reply, /Mount and balance/);
  assert.ok(!reply.includes("Seasonal storage"));
  assert.match(reply, /\(\/services\)/);
});

test("every service answer says tax is excluded", () => {
  const reply = composeReply(
    { kind: "services", wantsStorage: true },
    okResult({ services: [{ name: "Seasonal storage", price: "$89.95", per: "per season" }] }),
    false,
  );
  assert.match(reply, /exclude HST/i);
});

test("shop details give address, phone and every day's hours", () => {
  const reply = composeReply(
    { kind: "shop" },
    okResult({
      address: "1180 Rodick Road, Unit 4, Markham, ON L3R 8E1",
      phone: "905-555-0100",
      serviceArea: "the GTA",
      hours: [
        { days: "Mon–Fri", open: "07:30 – 18:00" },
        { days: "Sunday", open: "Closed" },
      ],
    }),
    false,
  );
  assert.match(reply, /Rodick Road/);
  assert.match(reply, /905-555-0100/);
  assert.match(reply, /Mon–Fri/);
  assert.match(reply, /Sunday/);
});

test("the fallback offers what it can do rather than guessing", () => {
  const reply = composeReply({ kind: "unknown" }, null, false);
  assert.match(reply, /not sure/i);
  assert.match(reply, /What fits your car/);
  assert.match(reply, /905-555-0100/);
});

test("only a signed-in visitor is offered their orders", () => {
  assert.ok(!composeReply({ kind: "unknown" }, null, false).includes("**Your orders**"));
  assert.ok(composeReply({ kind: "unknown" }, null, true).includes("**Your orders**"));
});

test("every link the assistant writes is a same-site path", async () => {
  const { isSafeInternalHref } = await import("../safe-link.ts");
  const replies = [
    composeReply({ kind: "sign-in-first" }, null, false),
    composeReply({ kind: "orders" }, okResult({ orders: [{ reference: "FH-1", status: "paid", placed: "2026-01-01", total: "$1.00" }] }), true),
    composeReply({ kind: "search", size: null, category: null, budget: null }, okResult({ matched: 1, tires: [TIRE] }), false),
    composeReply({ kind: "services", wantsStorage: true }, okResult({ services: [{ name: "Seasonal storage", price: "$1", per: "x" }] }), false),
    composeReply({ kind: "unknown" }, null, true),
  ];
  for (const reply of replies) {
    for (const match of reply.matchAll(/\]\(([^)]+)\)/g)) {
      assert.equal(isSafeInternalHref(match[1]), true, `${match[1]} is not a safe internal href`);
    }
  }
});
