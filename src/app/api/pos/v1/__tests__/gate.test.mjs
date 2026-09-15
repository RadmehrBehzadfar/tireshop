/**
 * The old inbound POS API is off by default.
 *
 * Every /api/pos/v1 route authenticates through src/lib/pos/http.ts, so the
 * gate is tested there: no key means 404, the development defaults this
 * repository once published never open anything, and webhooks also need
 * their own secret. The folder starts with "_", so Next never routes it.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import "../../../../../lib/promotions/__tests__/ts-loader.mjs";

const http = await import("@/lib/pos/http");

const NAMES = ["POS_API_KEY", "POS_WEBHOOK_SECRET", "POS_API_KEY_SCOPES", "NODE_ENV"];
const OLD_KEY = "dev-pos-key-change-me";
const OLD_SECRET = "dev-webhook-secret-change-me";
const REAL_KEY = "3f9a1c7e5b2d4e6f8a0b1c2d3e4f5a6b";
const REAL_SECRET = "9b8a7c6d5e4f3a2b1c0d9e8f7a6b5c4d";

let saved;

beforeEach(() => {
  saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
  for (const name of NAMES) delete process.env[name];
});

afterEach(() => {
  for (const name of NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

function request(authorization) {
  const headers = authorization == null ? {} : { authorization };
  return new Request("http://localhost/api/pos/v1/health", { headers });
}

async function assertBare404(response) {
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("x-request-id"), null, "a closed API must not look like an API");
  assert.equal(response.headers.get("www-authenticate"), null);
  assert.equal(await response.text(), "Not Found");
}

describe("POS_API_KEY gate", () => {
  test("no key: closed, and unset is not reported as a fault", async () => {
    const state = http.posKeyState();
    assert.equal(state.configured, false);
    assert.equal(state.problem, null);
    assert.equal(http.inboundPosApiEnabled(), false);

    const outcome = http.authenticate(request(null), [], "req-1");
    assert.equal(outcome.ok, false);
    await assertBare404(outcome.response);
  });

  for (const env of ["development", "production", "test"]) {
    test(`no key under NODE_ENV=${env}: the old default key opens nothing`, async () => {
      process.env.NODE_ENV = env;
      const outcome = http.authenticate(request(`Bearer ${OLD_KEY}`), [], "req-2");
      assert.equal(outcome.ok, false);
      await assertBare404(outcome.response);
    });
  }

  test("a whitespace-only key is unset", async () => {
    process.env.POS_API_KEY = "   \t ";
    assert.equal(http.inboundPosApiEnabled(), false);
    const outcome = http.authenticate(request("Bearer    "), [], "req-3");
    await assertBare404(outcome.response);
  });

  test("the published default, explicitly set, stays closed and is reported", async () => {
    process.env.POS_API_KEY = OLD_KEY;
    const state = http.posKeyState();
    assert.equal(state.configured, false);
    assert.match(state.problem ?? "", /development default/);
    assert.ok(!(state.problem ?? "").includes(OLD_KEY), "the problem text never repeats the value");

    const outcome = http.authenticate(request(`Bearer ${OLD_KEY}`), [], "req-4");
    await assertBare404(outcome.response);
  });

  test("a real key opens the API: wrong key 401, right key through, missing scope 403", async () => {
    process.env.POS_API_KEY = `  ${REAL_KEY}  `;
    assert.equal(http.inboundPosApiEnabled(), true);

    for (const header of [null, "Bearer", `Bearer ${OLD_KEY}`, `Basic ${REAL_KEY}`, `Bearer ${REAL_KEY}x`]) {
      const outcome = http.authenticate(request(header), [], "req-5");
      assert.equal(outcome.ok, false, `header ${header} must be refused`);
      assert.equal(outcome.response.status, 401);
      assert.equal(outcome.response.headers.get("x-request-id"), "req-5");
    }

    const ok = http.authenticate(request(`Bearer ${REAL_KEY}`), ["catalog:read"], "req-6");
    assert.equal(ok.ok, true);
    assert.equal(ok.auth.has("catalog:read"), true);
    assert.equal("usingDevDefault" in ok.auth, false);

    const scoped = http.authenticate(request(`Bearer ${REAL_KEY}`), ["catalog:cost"], "req-7");
    assert.equal(scoped.ok, false);
    assert.equal(scoped.response.status, 403);
  });

  test("the development defaults are no longer exported", () => {
    assert.equal("DEV_POS_API_KEY" in http, false);
    assert.equal("DEV_POS_WEBHOOK_SECRET" in http, false);
  });
});

describe("webhook gate", () => {
  const body = '{"id":"evt_test_1","type":"ping"}';
  const now = 1_790_000_000_000;
  const seconds = Math.floor(now / 1000);

  function verify(secretUsedToSign) {
    return http.verifyWebhookSignature({
      raw: body,
      signatureHeader: `sha256=${http.signWebhookPayload(body, seconds, secretUsedToSign)}`,
      timestampHeader: String(seconds),
      nowMs: now,
    });
  }

  test("needs both the API key and its own secret", () => {
    assert.equal(http.inboundPosWebhooksEnabled(), false);

    process.env.POS_WEBHOOK_SECRET = REAL_SECRET;
    assert.equal(http.inboundPosWebhooksEnabled(), false, "a secret without a key stays closed");

    delete process.env.POS_WEBHOOK_SECRET;
    process.env.POS_API_KEY = REAL_KEY;
    assert.equal(http.inboundPosWebhooksEnabled(), false, "a key without a secret stays closed");

    process.env.POS_WEBHOOK_SECRET = OLD_SECRET;
    assert.equal(http.inboundPosWebhooksEnabled(), false, "the published secret stays closed");
    assert.match(http.webhookSecretState().problem ?? "", /development default/);

    process.env.POS_WEBHOOK_SECRET = REAL_SECRET;
    assert.equal(http.inboundPosWebhooksEnabled(), true);
  });

  for (const env of ["development", "production"]) {
    test(`an unset secret verifies nothing under NODE_ENV=${env}, not even the old default`, () => {
      process.env.NODE_ENV = env;
      const outcome = verify(OLD_SECRET);
      assert.equal(outcome.ok, false);
      assert.equal(outcome.reason, "not_configured");
    });
  }

  test("a real secret verifies its own signature and refuses the old default's", () => {
    process.env.POS_WEBHOOK_SECRET = REAL_SECRET;
    assert.equal(verify(REAL_SECRET).ok, true);
    const forged = verify(OLD_SECRET);
    assert.equal(forged.ok, false);
    assert.equal(forged.reason, "mismatch");
  });
});

describe("unimplemented methods", () => {
  test("404 while closed, 405 and 204 with Allow once open", async () => {
    const guards = http.posUnsupportedMethods(["GET", "POST"]);
    await assertBare404(guards.notAllowed());
    await assertBare404(guards.options());

    process.env.POS_API_KEY = REAL_KEY;
    const put = guards.notAllowed();
    assert.equal(put.status, 405);
    assert.equal(put.headers.get("allow"), "GET, POST, HEAD, OPTIONS");
    const options = guards.options();
    assert.equal(options.status, 204);
    assert.equal(options.headers.get("allow"), "GET, POST, HEAD, OPTIONS");
  });

  test("a route can be gated on the webhook switch instead", async () => {
    const guards = http.posUnsupportedMethods(["POST"], http.inboundPosWebhooksEnabled);
    process.env.POS_API_KEY = REAL_KEY;
    await assertBare404(guards.notAllowed());

    process.env.POS_WEBHOOK_SECRET = REAL_SECRET;
    const get = guards.notAllowed();
    assert.equal(get.status, 405);
    assert.equal(get.headers.get("allow"), "POST, OPTIONS");
  });
});
