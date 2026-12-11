/**
 * Conversation storage: who a thread belongs to, and what happens to it.
 *
 *   node --test src/lib/chat/__tests__/conversation.test.mjs
 *
 * Against a real (in-memory) Postgres. The ownership tests are the regression
 * suite for audit finding P-076: a conversation token found in a shared tab
 * must never hand one person's transcript to another, and a token the server
 * did not mint must never be adopted.
 */

import "../../../test/setup.mjs";

import assert from "node:assert/strict";
import { test } from "node:test";

import { createUser, rowsOf, setupTestDatabase, tableCounts } from "../../../test/index.mjs";

const {
  clearConversation,
  isConversationToken,
  openConversation,
  recordAssistantTurn,
  recordUserTurn,
  storedHistory,
} = await import("../conversation.ts");
const { chatConversations, chatMessages } = await import("@/db");

setupTestDatabase();

async function conversationRow(id) {
  return (await rowsOf(chatConversations)).find((row) => row.id === id);
}

/* ─────────────────────────────────────────────────────────────── tokens ── */

test("a first turn mints a token of the one accepted shape", async () => {
  const opened = await openConversation(null, null, "scripted");
  assert.equal(opened.fresh, true);
  assert.equal(opened.reason, "new");
  assert.match(opened.token, /^c_[0-9a-f]{32}$/);
  assert.equal(isConversationToken(opened.token), true);
});

test("a client-chosen token is never adopted, however well-formed", async () => {
  const chosen = `c_${"a".repeat(32)}`;
  const opened = await openConversation(chosen, null, "scripted");
  assert.equal(opened.fresh, true);
  assert.equal(opened.reason, "unknown_token");
  assert.notEqual(opened.token, chosen);
  const stored = await rowsOf(chatConversations);
  assert.equal(stored.length, 1);
  assert.equal(stored.some((row) => row.token === chosen), false, "the chosen value must not be stored");
});

test("a malformed token is treated as no token, before any query", async () => {
  for (const junk of ["", "hello", "c_XYZ", `c_${"A".repeat(32)}`, `c_${"a".repeat(33)}`, "' or 1=1 --"]) {
    const opened = await openConversation(junk, null, "scripted");
    assert.equal(opened.fresh, true, junk);
    assert.equal(opened.reason, "new", junk);
    assert.notEqual(opened.token, junk);
  }
});

/* ─────────────────────────────────────────────────────────── ownership ── */

test("the same anonymous tab continues its own thread", async () => {
  const first = await openConversation(null, null, "scripted");
  const again = await openConversation(first.token, null, "scripted");
  assert.deepEqual(again, { id: first.id, token: first.token, fresh: false, reason: null });
});

test("the same signed-in customer continues their own thread", async () => {
  const customer = await createUser();
  const first = await openConversation(null, customer.id, "scripted");
  const again = await openConversation(first.token, customer.id, "scripted");
  assert.equal(again.fresh, false);
  assert.equal(again.id, first.id);
});

test("P-076: customer B presenting A's token gets a fresh thread, and A's is untouched", async () => {
  const alice = await createUser();
  const bob = await createUser();

  const alices = await openConversation(null, alice.id, "scripted");
  await recordUserTurn(alices.id, "What did I order last month?");
  await recordAssistantTurn(alices.id, "Order FT-7K2M9Q, four winter tires.", [], 10);

  const bobs = await openConversation(alices.token, bob.id, "scripted");
  assert.equal(bobs.fresh, true);
  assert.equal(bobs.reason, "owner_changed");
  assert.notEqual(bobs.id, alices.id);
  assert.notEqual(bobs.token, alices.token);
  assert.deepEqual(await storedHistory(bobs.id), []);

  // Alice's thread is still hers: not re-stamped, not emptied.
  const row = await conversationRow(alices.id);
  assert.equal(row.userId, alice.id);
  assert.equal((await storedHistory(alices.id)).length, 2);
});

test("P-076: signing out does not let the anonymous tab keep reading the account's thread", async () => {
  const alice = await createUser();
  const alices = await openConversation(null, alice.id, "scripted");
  await recordAssistantTurn(alices.id, "Your orders: FT-7K2M9Q.", [], 5);

  const anonymous = await openConversation(alices.token, null, "scripted");
  assert.equal(anonymous.fresh, true);
  assert.equal(anonymous.reason, "owner_changed");
  assert.notEqual(anonymous.id, alices.id);
  assert.equal((await conversationRow(alices.id)).userId, alice.id);
});

test("P-076: signing in does not claim an anonymous thread either", async () => {
  const alice = await createUser();
  const anonymous = await openConversation(null, null, "scripted");
  await recordUserTurn(anonymous.id, "my plate is ABCD 123");

  const signedIn = await openConversation(anonymous.token, alice.id, "scripted");
  assert.equal(signedIn.fresh, true);
  assert.equal(signedIn.reason, "owner_changed");
  assert.equal((await conversationRow(anonymous.id)).userId, null, "the anonymous thread stays anonymous");
});

/* ──────────────────────────────────────────────────────────── messages ── */

test("history replays the most recent twelve turns, oldest first", async () => {
  const opened = await openConversation(null, null, "scripted");
  for (let n = 1; n <= 15; n += 1) {
    await recordUserTurn(opened.id, `question ${n}`, 1_000 + n);
    await recordAssistantTurn(opened.id, `answer ${n}`, [], 3, 1_000 + n);
  }
  const history = await storedHistory(opened.id);
  assert.equal(history.length, 12);
  assert.deepEqual(history[0], { role: "user", content: "question 10" });
  assert.deepEqual(history.at(-1), { role: "assistant", content: "answer 15" });
});

test("turns are counted, stamped and card-redacted as they are stored", async () => {
  const opened = await openConversation(null, null, "scripted", 1_000);
  await recordUserTurn(opened.id, "my card is 4111 1111 1111 1111", 2_000);
  await recordAssistantTurn(
    opened.id,
    "Please never type a card number here.",
    [{ name: "shop_details", ok: true, summary: "", durationMs: 4 }],
    123.6,
    3_000,
  );

  const row = await conversationRow(opened.id);
  assert.equal(row.messageCount, 2);
  assert.equal(row.lastMessageAt, 3_000);

  const messages = await rowsOf(chatMessages);
  assert.equal(messages[0].content, "my card is [redacted]");
  assert.equal(messages[1].toolsUsed, JSON.stringify(["shop_details"]));
  assert.equal(messages[1].latencyMs, 124);
});

test("two turns landing together are both counted", async () => {
  const opened = await openConversation(null, null, "scripted");
  await Promise.all([recordUserTurn(opened.id, "one"), recordUserTurn(opened.id, "two"), recordUserTurn(opened.id, "three")]);
  assert.equal((await conversationRow(opened.id)).messageCount, 3);
});

/* ───────────────────────────────────────────────────────────── clearing ── */

test("Clear deletes the conversation and its messages on the server", async () => {
  const opened = await openConversation(null, null, "scripted");
  await recordUserTurn(opened.id, "hello");
  assert.equal(await clearConversation(opened.token, null), true);
  assert.equal((await rowsOf(chatConversations)).length, 0);
  assert.equal((await rowsOf(chatMessages)).length, 0, "messages go with it");
  assert.equal(await clearConversation(opened.token, null), false, "a second clear finds nothing");
});

test("an answer finishing after Clear stores nothing and is not an error", async () => {
  const opened = await openConversation(null, null, "scripted");
  assert.equal(await recordUserTurn(opened.id, "When are you open?"), true);
  // Clear lands while the answer is still streaming...
  assert.equal(await clearConversation(opened.token, null), true);
  // ...then the route's after() stores the answer: no foreign-key error, no row.
  assert.equal(await recordAssistantTurn(opened.id, "We open at 8.", [], 40), false);
  assert.deepEqual(await tableCounts(["chat_conversations", "chat_messages"]), { chat_conversations: 0, chat_messages: 0 });
});

test("an answer racing Clear either lands and goes with the thread, or is not stored", async () => {
  const opened = await openConversation(null, null, "scripted");
  await recordUserTurn(opened.id, "When are you open?");
  const [stored, cleared] = await Promise.all([
    recordAssistantTurn(opened.id, "We open at 8.", [], 40),
    clearConversation(opened.token, null),
  ]);
  assert.equal(cleared, true);
  assert.equal(typeof stored, "boolean");
  assert.deepEqual(await tableCounts(["chat_conversations", "chat_messages"]), { chat_conversations: 0, chat_messages: 0 });
});

test("a token alone cannot clear a signed-in customer's thread", async () => {
  const alice = await createUser();
  const bob = await createUser();
  const alices = await openConversation(null, alice.id, "scripted");

  assert.equal(await clearConversation(alices.token, null), false, "anonymous holder");
  assert.equal(await clearConversation(alices.token, bob.id), false, "another customer");
  assert.equal((await rowsOf(chatConversations)).length, 1);

  assert.equal(await clearConversation(alices.token, alice.id), true, "the owner");
});

test("a signed-in customer can clear an anonymous thread they hold", async () => {
  const alice = await createUser();
  const anonymous = await openConversation(null, null, "scripted");
  assert.equal(await clearConversation(anonymous.token, alice.id), true);
});

test("a malformed token clears nothing", async () => {
  await openConversation(null, null, "scripted");
  assert.equal(await clearConversation("' or '1'='1", null), false);
  assert.equal((await rowsOf(chatConversations)).length, 1);
});
