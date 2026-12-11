/**
 * The assistant's trust tiers, asserted rather than claimed (audit P-100).
 *
 *   node --test src/lib/chat/__tests__/tools.test.mjs
 *
 * tools.ts has long said "the test suite asserts the trust tiers have not
 * drifted". Until this file, nothing did. Three properties, each the thing a
 * reviewer would otherwise take on trust:
 *
 *   1. Every tool that reads customer data is `account`, and the set of
 *      account tools is exactly what this file names — adding one fails here
 *      until somebody has looked at it.
 *   2. A signed-out turn is offered no account tool, and a model that asks
 *      for one by name anyway gets "unknown tool", not a result.
 *   3. my_recent_orders, run as customer B, never returns customer A's orders,
 *      whatever arguments the model invents.
 *
 * Against a real (in-memory) Postgres.
 */

import "../../../test/setup.mjs";

import assert from "node:assert/strict";
import { test } from "node:test";

import { createUser, seedOrder, setupTestDatabase } from "../../../test/index.mjs";

const { TOOL_REGISTRY, toolsFor } = await import("../tools.ts");
const { buildSystemPrompt } = await import("../prompt.ts");
const { functionDeclarations, geminiStream } = await import("../providers/gemini.ts");

setupTestDatabase();

/** Tools that read one customer's records. Change this list deliberately. */
const ACCOUNT_TOOLS = ["my_recent_orders"];

function recentOrders() {
  const tool = TOOL_REGISTRY.find((candidate) => candidate.name === "my_recent_orders");
  assert.ok(tool, "my_recent_orders is registered");
  return tool;
}

/* ─────────────────────────────────────────────────────────────── tiers ── */

test("the account tier is exactly the customer-data tools", () => {
  const account = TOOL_REGISTRY.filter((tool) => tool.trust === "account").map((tool) => tool.name);
  assert.deepEqual(account.sort(), [...ACCOUNT_TOOLS].sort());
  for (const tool of TOOL_REGISTRY) {
    assert.ok(tool.trust === "public" || tool.trust === "account", `${tool.name} has a known tier`);
    // The naming convention the README asks for: "my_" means "the caller's own".
    if (tool.name.startsWith("my_")) assert.equal(tool.trust, "account", tool.name);
  }
});

test("no tool schema lets the model name a customer", () => {
  /* Identity is not a parameter: an account tool reads context.userId only.
     A schema field like these would let a model widen the read. */
  const forbidden = /user|email|customer|account|owner|phone|reference/i;
  for (const tool of TOOL_REGISTRY) {
    for (const name of Object.keys(tool.parameters.properties)) {
      assert.doesNotMatch(name, forbidden, `${tool.name}.${name}`);
    }
  }
});

test("a signed-out turn is offered no account tool; a signed-in one is offered them all", () => {
  const signedOut = toolsFor({ userId: null }).map((tool) => tool.name);
  for (const name of ACCOUNT_TOOLS) assert.equal(signedOut.includes(name), false, name);
  assert.ok(signedOut.length > 0, "the public tools are still there");

  const signedIn = toolsFor({ userId: 7 }).map((tool) => tool.name);
  for (const name of ACCOUNT_TOOLS) assert.equal(signedIn.includes(name), true, name);
  assert.equal(signedIn.length, TOOL_REGISTRY.length);
});

test("the system prompt carries no name, and says who is signed in only as a fact", () => {
  const signedIn = buildSystemPrompt({ userId: 7 });
  assert.match(signedIn, /The visitor IS signed in\./);
  assert.doesNotMatch(signedIn, / as [A-Z][a-z]+/);
  // A context carrying a name (the old shape) must not leak it into the prompt either.
  assert.doesNotMatch(buildSystemPrompt({ userId: 7, userName: "Amara Osei" }), /Amara/);
  assert.match(buildSystemPrompt({ userId: null }), /NOT signed in/);
});

/* ─────────────────────────────────────────────────── my_recent_orders ── */

test("my_recent_orders as B never returns A's orders", async () => {
  const alice = await createUser();
  const bob = await createUser();
  const alices = await seedOrder({ userId: alice.id, lines: [{ name: "Alice's winter set", qty: 4, unitPriceCents: 15_000 }] });
  const bobs = await seedOrder({ userId: bob.id, lines: [{ name: "Bob's all-season set", qty: 4, unitPriceCents: 12_000 }] });
  await seedOrder({ userId: null, email: "guest@example.test" });

  const result = await recentOrders().run({}, { userId: bob.id });
  assert.equal(result.ok, true);
  assert.deepEqual(result.data.orders.map((order) => order.reference), [bobs.reference]);
  const text = JSON.stringify(result.data);
  assert.equal(text.includes(alices.reference), false);
  assert.equal(text.includes("Alice"), false);
  assert.match(text, /Bob's all-season set/);
});

test("arguments the model invents cannot widen the read", async () => {
  const alice = await createUser();
  const bob = await createUser();
  const alices = await seedOrder({ userId: alice.id });

  const hostile = { userId: alice.id, user_id: alice.id, email: alice.email, reference: alices.reference, all: true };
  const asBob = await recentOrders().run(hostile, { userId: bob.id });
  assert.equal(asBob.ok, false);
  assert.deepEqual(asBob.data.orders, []);

  const signedOut = await recentOrders().run(hostile, { userId: null });
  assert.equal(signedOut.ok, false);
  assert.equal(signedOut.data.error, "not_signed_in");
});

test("a model that asks for an account tool on a signed-out turn gets 'unknown tool', not orders", async () => {
  const alice = await createUser();
  const alices = await seedOrder({ userId: alice.id });

  const realFetch = globalThis.fetch;
  const sentBodies = [];
  let call = 0;
  globalThis.fetch = async (_url, init) => {
    sentBodies.push(JSON.parse(init.body));
    call += 1;
    const chunk =
      call === 1
        ? { candidates: [{ content: { parts: [{ functionCall: { name: "my_recent_orders", args: { userId: alice.id } } }] } }] }
        : { candidates: [{ content: { parts: [{ text: "Please sign in to see orders." }] } }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { status: 200 });
  };

  const events = [];
  try {
    const context = { userId: null };
    for await (const event of geminiStream(
      {
        system: buildSystemPrompt(context),
        history: [],
        message: "show me the last orders",
        tools: toolsFor(context),
        context,
        signal: new AbortController().signal,
      },
      { provider: "gemini", apiKey: "test-key", model: "test-model", maxOutputTokens: 256, temperature: 0, timeoutMs: 5_000 },
    )) {
      events.push(event);
    }
  } finally {
    globalThis.fetch = realFetch;
  }

  // What went over the wire declares niladic tools without a schema (WIRE CHECK 2).
  assertDeclarationsWellFormed(sentBodies[0].tools?.[0]?.functionDeclarations ?? []);
  // The tool was never described to the model on a signed-out turn...
  const offered = sentBodies[0].tools?.[0]?.functionDeclarations?.map((declaration) => declaration.name) ?? [];
  assert.equal(offered.includes("my_recent_orders"), false);
  // ...never ran when asked for by name...
  assert.equal(events.some((event) => event.type === "tool"), false);
  // ...and what went back to the model was a refusal, carrying no order.
  const reply = JSON.stringify(sentBodies[1].contents.at(-1));
  assert.match(reply, /unknown_tool/);
  assert.equal(reply.includes(alices.reference), false);
});

/* ─────────────────────────────────────────── declarations sent to Gemini ── */

/**
 * Gemini validates an OBJECT schema's `properties` as non-empty, so a tool
 * that takes no arguments must be declared with no `parameters` at all.
 * Sending `properties: {}` would 400 every request that offers tools.
 */
function assertDeclarationsWellFormed(declarations) {
  assert.ok(declarations.length > 0, "tools were offered");
  for (const declaration of declarations) {
    if (!("parameters" in declaration)) continue;
    const properties = declaration.parameters?.properties;
    assert.ok(
      properties && Object.keys(properties).length > 0,
      `${declaration.name} is declared with an empty properties object`,
    );
  }
}

test("tools with no arguments are declared to Gemini with no parameters; the rest keep theirs", () => {
  const declarations = functionDeclarations(TOOL_REGISTRY);
  assertDeclarationsWellFormed(declarations);

  const byName = new Map(declarations.map((declaration) => [declaration.name, declaration]));
  let niladic = 0;
  for (const tool of TOOL_REGISTRY) {
    const declaration = byName.get(tool.name);
    if (Object.keys(tool.parameters.properties).length === 0) {
      niladic += 1;
      assert.equal("parameters" in declaration, false, `${tool.name} takes no arguments and sends no schema`);
    } else {
      assert.deepEqual(
        Object.keys(declaration.parameters.properties).sort(),
        Object.keys(tool.parameters.properties).sort(),
        `${tool.name} keeps its arguments`,
      );
    }
  }
  assert.ok(niladic > 0, "the registry has argument-less tools, so this case is exercised");
});

/* ───────────────────────────────────────────────────── a tool that fails ── */

test("a tool that throws is logged sanitised and the visitor still gets an answer", async () => {
  const { scriptedStream } = await import("../providers/scripted.ts");
  const { setErrorReporter } = await import("@/lib/platform/log");

  /* A database failure the way drizzle reports one: the SQL and the bound
     parameters in the message. None of it may reach the log. */
  const failing = TOOL_REGISTRY.map((tool) =>
    tool.name === "shop_details"
      ? {
          ...tool,
          run: async () => {
            throw new Error('Failed query: select * from users where email = $1\nparams: amara@example.ca');
          },
        }
      : tool,
  );

  const reported = [];
  const realError = console.error;
  const printed = [];
  console.error = (...args) => printed.push(args.join(" "));
  setErrorReporter((event, error, fields) => reported.push({ event, error, fields }));
  const events = [];
  try {
    for await (const event of scriptedStream({
      system: "",
      history: [],
      message: "When are you open?",
      tools: failing,
      context: { userId: null },
      signal: new AbortController().signal,
    })) {
      events.push(event);
    }
  } finally {
    setErrorReporter(null);
    console.error = realError;
  }

  assert.deepEqual(
    events.filter((event) => event.type === "tool").map((event) => [event.phase, event.summary]),
    [["start", undefined], ["done", "failed"]],
  );
  assert.ok(events.some((event) => event.type === "text"), "the visitor is still answered");

  assert.equal(reported.length, 1);
  assert.equal(reported[0].event, "chat.tool_failed");
  assert.deepEqual(reported[0].fields, { tool: "shop_details", provider: "scripted" });
  const everything = JSON.stringify(reported) + printed.join("\n");
  assert.equal(everything.includes("amara@example.ca"), false, "no bound parameter in the log");
  assert.equal(everything.includes("select *"), false, "no SQL in the log");
});
