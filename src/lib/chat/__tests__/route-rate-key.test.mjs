/**
 * Who the chat route's limiter counts a turn against (review finding from
 * unit A, the same shared-bucket problem as finding 5):
 *
 *   node --test src/lib/chat/__tests__/route-rate-key.test.mjs
 *
 * The route used to key anonymous callers on requestIp(), which answers
 * "local" for every visitor when no trusted header names the client: one
 * chatty visitor then locked the assistant for everybody at the ordinary
 * limit. It now keys on requestClientIp(); when that is null the turn is
 * counted in ONE shared "ip:unknown" bucket with five times the allowance —
 * never in no bucket, which let anyone switch the limit off (review XU-2). A
 * malformed x-vercel-forwarded-for no longer hides the proxy's x-real-ip. A
 * signed-in caller is still counted per account.
 */

import "../../../test/setup.mjs";

import assert from "node:assert/strict";
import { test } from "node:test";

import { createUser, rowsOf, runAs, setupTestDatabase } from "../../../test/index.mjs";

const { DELETE, POST } = await import("@/app/api/chat/route");
const { clientIp } = await import("@/lib/auth/session");
const { CHAT_RATE_LIMITS } = await import("../rate-limit.ts");
const { rateLimits } = await import("@/db");

setupTestDatabase();

const SITE = "http://localhost:3000";

function chatRequest(body, method = "POST") {
  return new Request(`${SITE}/api/chat`, {
    method,
    headers: { "content-type": "application/json", host: "localhost:3000", origin: SITE, "sec-fetch-site": "same-origin" },
    body: JSON.stringify(body),
  });
}

/** One anonymous turn; `headers` are what the proxy in front of the app added. */
async function turn(headers) {
  return runAs(
    null,
    async () => {
      const response = await POST(chatRequest({ message: "When are you open?" }));
      const text = await response.text();
      if (text.includes('"code":"rate_limited"')) return true;
      // Anything else must be a real answer, not some other failure hiding as "not refused".
      assert.match(text, /"type":"text"/, "the turn was answered");
      assert.doesNotMatch(text, /"type":"error"/);
      return false;
    },
    { headers },
  );
}

const keys = async () => (await rowsOf(rateLimits)).map((row) => row.key);

const SHARE = 5;

test("no trusted client-IP header: one shared, larger bucket — a few visitors are not locked out, a script still is", async () => {
  // Several real visitors behind a proxy that names nobody: well past one caller's limit, still answered.
  for (let n = 0; n < CHAT_RATE_LIMITS.BURST_MAX * 2; n += 1) {
    assert.equal(await turn({}), false, `turn ${n + 1} is not refused`);
  }
  assert.ok((await keys()).includes("chat:burst:ip:unknown"));
  assert.ok(!(await keys()).some((key) => key.includes("local")), "no 'ip:local' bucket at the ordinary limit");
  // But leaving the IP out does not switch the limit off.
  let refused = false;
  for (let n = CHAT_RATE_LIMITS.BURST_MAX * 2; n < CHAT_RATE_LIMITS.BURST_MAX * SHARE + 1 && !refused; n += 1) refused = await turn({});
  assert.equal(refused, true, `refused once the shared allowance (${CHAT_RATE_LIMITS.BURST_MAX * SHARE}) is spent`);
});

test("a junk x-vercel-forwarded-for does not hide the proxy's x-real-ip (and so cannot dodge the limit)", async () => {
  const headers = { "x-real-ip": "198.51.100.7", "x-vercel-forwarded-for": "not-an-ip" };
  for (let n = 0; n < CHAT_RATE_LIMITS.BURST_MAX; n += 1) assert.equal(await turn(headers), false);
  assert.equal(await turn(headers), true, "limited like any other caller from that IP");
  assert.ok((await keys()).includes("chat:burst:ip:198.51.100.7"));
});

test("clientIp: each trusted header in turn, skipping any that is present but not an IP", () => {
  const ip = (headers) => clientIp(new Headers(headers));
  assert.equal(ip({ "x-vercel-forwarded-for": "203.0.113.1, 10.0.0.1", "x-real-ip": "198.51.100.1" }), "203.0.113.1");
  assert.equal(ip({ "x-vercel-forwarded-for": "not-an-ip", "x-real-ip": "198.51.100.1" }), "198.51.100.1");
  assert.equal(ip({ "x-vercel-forwarded-for": "<script>", "x-real-ip": "x y", "x-forwarded-for": "1.1.1.1, 192.0.2.9" }), "192.0.2.9");
  assert.equal(ip({ "x-forwarded-for": "192.0.2.9, junk" }), null, "the right-most entry is the proxy's; junk there is unknown");
  assert.equal(ip({}), null);
});

test("with a trusted header the bucket is that IP's, and it still refuses past the burst limit", async () => {
  const ip = { "x-real-ip": "198.51.100.44" };
  for (let n = 0; n < CHAT_RATE_LIMITS.BURST_MAX; n += 1) assert.equal(await turn(ip), false);
  assert.equal(await turn(ip), true, "the next turn from the same IP is refused");
  assert.equal(await turn({ "x-real-ip": "198.51.100.45" }), false, "a different visitor is not");
  assert.ok((await keys()).includes("chat:burst:ip:198.51.100.44"));
});

test("a signed-in caller is counted per account, with or without an IP", async () => {
  const customer = await createUser({ emailVerifiedAt: Date.now() });
  await runAs(customer, async () => {
    const response = await POST(chatRequest({ message: "When are you open?" }));
    await response.text();
  });
  assert.ok((await keys()).some((key) => key === `chat:burst:u:${customer.id}`));
});

test("Clear with no trusted header shares the larger unknown bucket too", async () => {
  const clear = () => runAs(null, async () => (await DELETE(chatRequest({ conversationToken: `c_${"0".repeat(32)}` }, "DELETE"))).status);
  for (let n = 0; n < CHAT_RATE_LIMITS.CLEAR_MAX + 2; n += 1) assert.notEqual(await clear(), 429, `clear ${n + 1}`);
  assert.ok((await keys()).includes("chat:clear:ip:unknown"));
});
