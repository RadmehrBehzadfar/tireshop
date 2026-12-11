/**
 * Unsubscribe links, end to end against a real (in-memory) Postgres: the
 * token, the confirm action, the RFC 8058 one-click route, the consent rows
 * they write, and the commercial-send guard that relies on all of it.
 */

import "../../../test/setup.mjs";

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createUser, rowsOf, runAs, seedStorageContract, setupTestDatabase, tableCounts, withEnv } from "../../../test/index.mjs";

const KEY = "a".repeat(64);
const OTHER_KEY = "b".repeat(64);
process.env.APP_ENCRYPTION_KEY = KEY;
process.env.SITE_ORIGIN = "https://shop.example";

const { consentEvents, users } = await import("@/db");
const {
  decodeKey,
  maskEmail,
  oneClickUnsubscribeUrl,
  readUnsubscribeToken,
  unsubscribe,
  unsubscribeProblems,
  unsubscribeToken,
  UnsubscribeUnavailableError,
  unsubscribeUrl,
} = await import("../unsubscribe.ts");
const { approvePromotionsTagsForTests, mayContact, recordConsent, MARKETING_CONSENT_WORDING_V1 } = await import("../consent.ts");
const { commercialEmailProblems, commercialFooter, listUnsubscribeHeaders, senderIdentification } = await import(
  "../commercial.ts"
);
const { unsubscribeAction } = await import("@/app/unsubscribe/actions");
const oneClick = await import("@/app/unsubscribe/[token]/one-click/route");
const { NextRequest } = await import("next/server");

setupTestDatabase();

const tokenOf = (url) => url.slice(url.lastIndexOf("/unsubscribe/") + "/unsubscribe/".length);

function form(fields) {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}

function oneClickRequest(token, { method = "POST", body = "List-Unsubscribe=One-Click" } = {}) {
  const url = `https://shop.example/unsubscribe/${token}/one-click`;
  return [
    new NextRequest(url, {
      method,
      body: method === "POST" ? body : undefined,
      headers: method === "POST" ? { "content-type": "application/x-www-form-urlencoded", "user-agent": "MailClient/1" } : {},
    }),
    { params: Promise.resolve({ token }) },
  ];
}

/* ────────────────────────────────────────────────────────────── the token ── */

describe("the token", () => {
  test("round-trips, is deterministic, and hides the address", () => {
    const token = unsubscribeToken("  Jane.Doe@Example.COM ", "service_reminders");
    assert.equal(token, unsubscribeToken("jane.doe@example.com", "service_reminders"), "same subject, same link");
    assert.notEqual(token, unsubscribeToken("jane.doe@example.com", "marketing_email"), "purpose is part of it");
    assert.deepEqual(readUnsubscribeToken(token), { email: "jane.doe@example.com", kind: "service_reminders" });
    assert.ok(!token.toLowerCase().includes("jane"), "the address is not readable in the URL");
    assert.ok(!Buffer.from(token.slice(1), "base64url").toString("latin1").includes("example"), "nor once decoded");
    assert.match(token, /^1[A-Za-z0-9_-]+$/);
  });

  test("the URL is under SITE_ORIGIN, and the one-click URL beside it", () => {
    const url = unsubscribeUrl("a@b.example", "service_reminders");
    assert.match(url, /^https:\/\/shop\.example\/unsubscribe\/1[A-Za-z0-9_-]+$/);
    assert.equal(oneClickUnsubscribeUrl("a@b.example", "service_reminders"), `${url}/one-click`);
  });

  test("any altered, truncated, foreign or malformed token is refused", async () => {
    const token = unsubscribeToken("jane@example.com", "marketing_email");
    const flipped = token.slice(0, 10) + (token[10] === "A" ? "B" : "A") + token.slice(11);
    for (const bad of [flipped, token.slice(0, -2), `2${token.slice(1)}`, "", "1", "1!!!", null, 42, "x".repeat(600)]) {
      assert.equal(readUnsubscribeToken(bad), null, String(bad).slice(0, 20));
    }
    // Made with another key: refused, never mis-read.
    const foreign = await withEnv({ APP_ENCRYPTION_KEY: OTHER_KEY }, () => unsubscribeToken("jane@example.com", "marketing_email"));
    assert.notEqual(foreign, token);
    assert.equal(readUnsubscribeToken(foreign), null);
  });

  test("the key is decoded by the shared rule: hex or base64 of 32 bytes, same key same link", async () => {
    const hex = unsubscribeToken("jane@example.com", "service_reminders");
    const base64 = await withEnv({ APP_ENCRYPTION_KEY: Buffer.from(KEY, "hex").toString("base64") }, () =>
      unsubscribeToken("jane@example.com", "service_reminders"),
    );
    assert.equal(base64, hex);
  });

  test("decodeKey gives the same answer as the boot check's decodeEncryptionKey", async () => {
    const { decodeEncryptionKey } = await import("@/lib/platform/boot");
    const inputs = [
      KEY,
      KEY.toUpperCase(),
      ` ${KEY} `,
      Buffer.alloc(32, 7).toString("base64"),
      Buffer.alloc(32, 7).toString("base64url"),
      Buffer.alloc(31, 7).toString("base64"),
      Buffer.alloc(33, 7).toString("base64"),
      "g".repeat(64),
      "short",
      "",
      undefined,
      null,
    ];
    for (const input of inputs) {
      assert.deepEqual(decodeKey(input), decodeEncryptionKey(input), String(input));
    }
  });

  test("without a usable key or origin: links refuse to be made, and production reports it", async () => {
    await withEnv({ APP_ENCRYPTION_KEY: undefined }, async () => {
      assert.throws(() => unsubscribeUrl("a@b.example", "service_reminders"), UnsubscribeUnavailableError);
      assert.equal(readUnsubscribeToken("1abc"), null);
      assert.deepEqual(unsubscribeProblems(), [], "development: not a problem");
      await withEnv({ APP_ENV: "production" }, () => assert.equal(unsubscribeProblems().length, 1));
    });
    await withEnv({ APP_ENCRYPTION_KEY: "too-short" }, () =>
      assert.throws(() => unsubscribeToken("a@b.example", "service_reminders"), UnsubscribeUnavailableError),
    );
    await withEnv({ APP_ENV: "production", SITE_ORIGIN: undefined }, () =>
      assert.throws(() => unsubscribeUrl("a@b.example", "service_reminders"), UnsubscribeUnavailableError),
    );
    await withEnv({ APP_ENV: "production" }, () => assert.deepEqual(unsubscribeProblems(), []));
  });

  test("maskEmail keeps the first letter and the domain", () => {
    assert.equal(maskEmail("jane@example.com"), "j•••@example.com");
  });
});

/* ──────────────────────────────────────────────────────────── withdrawing ── */

describe("withdrawing by link", () => {
  test("records a withdrawn event (source unsubscribe_link) against the account, with ip and agent", async () => {
    const customer = await createUser({ email: "Jane@Example.com", password: null, marketingOptIn: true, emailVerifiedAt: Date.now() });
    assert.equal(await mayContact("jane@example.com", "service_reminders"), true, "reminders are opt-out");

    const token = tokenOf(unsubscribeUrl(customer.email, "service_reminders"));
    const result = await unsubscribe(token, { ip: "203.0.113.9", userAgent: "Mozilla/5.0" });
    assert.deepEqual(result, {
      ok: true,
      subject: { email: "jane@example.com", kind: "service_reminders" },
      stopped: ["service_reminders"],
      alreadyStopped: [],
    });

    const [event] = await rowsOf(consentEvents);
    assert.equal(event.userId, customer.id);
    assert.equal(event.email, "jane@example.com");
    assert.equal(event.kind, "service_reminders");
    assert.equal(event.action, "withdrawn");
    assert.equal(event.source, "unsubscribe_link");
    assert.match(event.wording, /unsubscribe v1/);
    assert.equal(event.ip, "203.0.113.9");
    assert.equal(event.userAgent, "Mozilla/5.0");

    assert.equal(await mayContact("JANE@example.com", "service_reminders"), false, "takes effect immediately");
    /* The flag is the reminder job's selector, so a reminder opt-out always
       clears it (consent.test.mjs pins the same rule). */
    const [user] = await rowsOf(users);
    assert.equal(user.marketingOptIn, false, "the reminder job's opt-in flag is cleared");
  });

  test("a reminder opt-out keeps an approved promotions grant, but clears the reminder flag", async () => {
    // Stand in a lawyer-approved promotions wording (the real allowlist is empty).
    approvePromotionsTagsForTests(["(promotions v1)"]);
    try {
      const customer = await createUser({ email: "both@example.com", password: null, marketingOptIn: true, emailVerifiedAt: Date.now() });
      await recordConsent({
        userId: customer.id,
        email: customer.email,
        kind: "marketing_email",
        action: "granted",
        source: "account",
        wording: "Email me offers from the shop. I can unsubscribe at any time. (promotions v1)",
      });
      await unsubscribe(unsubscribeToken(customer.email, "service_reminders"));
      const [user] = await rowsOf(users);
      assert.equal(user.marketingOptIn, false, "the flag is the reminder's, not the promotions switch");
      assert.equal(await mayContact(customer.email, "marketing_email"), true, "the promotions grant stands");
      assert.equal(await mayContact(customer.email, "service_reminders"), false);
    } finally {
      approvePromotionsTagsForTests(null);
    }
  });

  /* The end-to-end promise: a launch-era customer (the one checkbox, filed
     as marketing_email under the v1 reminder wording) clicks the link in a
     reminder, and the daily reminder job — which selects on the account's
     opt-in flag — stops writing to them. */
  test("after an unsubscribe the storage-reminder job sends that customer nothing", async () => {
    const { sendStorageReminders } = await import("@/lib/jobs/storage-reminders");
    const { emailOutbox } = await import("@/db");
    const now = Date.now();
    const customers = [];
    for (const email of ["rack@example.com", "control@example.com"]) {
      const customer = await createUser({ email, password: null, marketingOptIn: true, emailVerifiedAt: Date.now() });
      await recordConsent({
        userId: customer.id,
        email: customer.email,
        kind: "marketing_email",
        action: "granted",
        source: "register",
        wording: MARKETING_CONSENT_WORDING_V1,
      });
      await seedStorageContract({ userId: customer.id, endsAt: now + 3 * 24 * 60 * 60 * 1000 });
      customers.push(customer);
    }

    await unsubscribe(unsubscribeToken(customers[0].email, "service_reminders"));
    const report = await sendStorageReminders({ now });
    assert.equal(report.sent, 1, "the control customer, who did not unsubscribe, is still reminded");
    const queued = await rowsOf(emailOutbox);
    assert.deepEqual(queued.map((row) => row.toAddress), ["control@example.com"]);
  });

  /* PGlite has one connection and runs transactions one at a time, so this
     pins the outcome rather than proving the advisory lock; on Supabase,
     where two requests hold two connections, the lock is what gives it. */
  test("simultaneous clicks write one withdrawal, not two", async () => {
    const token = unsubscribeToken("race@example.com", "service_reminders");
    const results = await Promise.all([unsubscribe(token), unsubscribe(token), unsubscribe(token)]);
    assert.equal(results.filter((result) => result.ok && result.stopped.length === 1).length, 1);
    assert.equal((await rowsOf(consentEvents)).length, 1);
  });

  test("is idempotent: a second click or a replay writes nothing", async () => {
    const token = unsubscribeToken("guest@example.com", "service_reminders");
    await unsubscribe(token);
    const again = await unsubscribe(token);
    assert.deepEqual(again.stopped, []);
    assert.deepEqual(again.alreadyStopped, ["service_reminders"]);
    assert.equal((await rowsOf(consentEvents)).length, 1);
  });

  test("works for an address with no account (a guest), with userId null", async () => {
    await unsubscribe(unsubscribeToken("guest@example.com", "service_reminders"));
    const [event] = await rowsOf(consentEvents);
    assert.equal(event.userId, null);
    assert.equal(await mayContact("guest@example.com", "service_reminders"), false);
  });

  test("`everything` stops both purposes and clears the account's opt-in flag", async () => {
    const customer = await createUser({ email: "all@example.com", password: null, marketingOptIn: true, emailVerifiedAt: Date.now() });
    const result = await unsubscribe(unsubscribeToken(customer.email, "service_reminders"), { everything: true });
    assert.deepEqual(result.stopped.sort(), ["marketing_email", "service_reminders"]);
    const [user] = await rowsOf(users);
    assert.equal(user.marketingOptIn, false);
    assert.equal(await mayContact(customer.email, "marketing_email"), false);
  });

  test("a closed (erased) account is not linked; the event still stands on the address", async () => {
    await createUser({ email: "gone@example.com", password: null, deletedAt: Date.now() });
    await unsubscribe(unsubscribeToken("gone@example.com", "service_reminders"));
    const [event] = await rowsOf(consentEvents);
    assert.equal(event.userId, null);
  });

  test("an invalid token writes nothing", async () => {
    assert.deepEqual(await unsubscribe("1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"), { ok: false, reason: "invalid" });
    assert.deepEqual(await tableCounts(["consent_events"]), { consent_events: 0 });
  });
});

/* ──────────────────────────────────────────────── the page's server action ── */

describe("the confirm button (server action)", () => {
  test("a signed-out visitor can unsubscribe; ip and user agent come from the request", async () => {
    const token = unsubscribeToken("visitor@example.com", "service_reminders");
    const state = await runAs(null, () => unsubscribeAction({ status: "idle" }, form({ token })), {
      headers: { "x-forwarded-for": "198.51.100.7, 10.0.0.1", "user-agent": "Browser/2" },
    });
    assert.deepEqual(state, { status: "done", stopped: ["service_reminders"], alreadyStopped: [] });
    const [event] = await rowsOf(consentEvents);
    assert.equal(event.ip, "198.51.100.7");
    assert.equal(event.userAgent, "Browser/2");
  });

  test("the box widens it to everything", async () => {
    const token = unsubscribeToken("visitor@example.com", "service_reminders");
    const state = await runAs(null, () => unsubscribeAction({ status: "idle" }, form({ token, everything: "on" })));
    assert.equal(state.status, "done");
    assert.equal(state.stopped.length, 2);
  });

  test("a forged token is refused and writes nothing", async () => {
    const state = await runAs(null, () => unsubscribeAction({ status: "idle" }, form({ token: "1forged" })));
    assert.deepEqual(state, { status: "invalid" });
    assert.equal((await rowsOf(consentEvents)).length, 0);
  });

  test("reading the token (what the GET page does) writes nothing", async () => {
    readUnsubscribeToken(unsubscribeToken("visitor@example.com", "service_reminders"));
    assert.equal((await rowsOf(consentEvents)).length, 0);
  });
});

/* ─────────────────────────────────────────────────── RFC 8058 one-click ── */

describe("one-click (List-Unsubscribe-Post)", () => {
  test("POST List-Unsubscribe=One-Click withdraws and answers 204", async () => {
    const token = unsubscribeToken("mail@example.com", "service_reminders");
    const response = await oneClick.POST(...oneClickRequest(token));
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const [event] = await rowsOf(consentEvents);
    assert.equal(event.source, "unsubscribe_link");
    assert.equal(event.userAgent, "MailClient/1");
  });

  test("the multipart/form-data body RFC 8058 recommends works too", async () => {
    const token = unsubscribeToken("multi@example.com", "service_reminders");
    const body = new FormData();
    body.set("List-Unsubscribe", "One-Click");
    const request = new NextRequest(`https://shop.example/unsubscribe/${token}/one-click`, { method: "POST", body });
    assert.match(request.headers.get("content-type"), /^multipart\/form-data; boundary=/);
    const response = await oneClick.POST(request, { params: Promise.resolve({ token }) });
    assert.equal(response.status, 204);
    assert.equal(await mayContact("multi@example.com", "service_reminders"), false);
  });

  test("GET never acts: it redirects to the confirm page", async () => {
    const token = unsubscribeToken("mail@example.com", "service_reminders");
    const response = await oneClick.GET(...oneClickRequest(token, { method: "GET" }));
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("location"), `https://shop.example/unsubscribe/${token}`);
    assert.equal((await rowsOf(consentEvents)).length, 0);
  });

  test("a POST without the RFC body, or with a forged token, changes nothing", async () => {
    const token = unsubscribeToken("mail@example.com", "service_reminders");
    assert.equal((await oneClick.POST(...oneClickRequest(token, { body: "" }))).status, 400);
    assert.equal((await oneClick.POST(...oneClickRequest(token, { body: "List-Unsubscribe=Maybe" }))).status, 400);
    const padded = `pad=${"x".repeat(5000)}&List-Unsubscribe=One-Click`;
    assert.equal((await oneClick.POST(...oneClickRequest(token, { body: padded }))).status, 400, "oversized body");
    assert.equal((await oneClick.POST(...oneClickRequest("1nottoken"))).status, 404);
    assert.equal((await rowsOf(consentEvents)).length, 0);
  });
});

/* ─────────────────────────────────────────────── the commercial-send guard ── */

describe("commercial email guard", () => {
  test("a reminder with the footer passes; the footer carries the link and the sender block", async () => {
    const footer = commercialFooter("jane@example.com", "service_reminders");
    assert.ok(footer.includes(unsubscribeUrl("jane@example.com", "service_reminders")));
    assert.ok(footer.includes(senderIdentification()));
    const text = `Your winter set is ready to go on.\n\n${footer}`;
    assert.deepEqual(await commercialEmailProblems({ to: "jane@example.com", kind: "service_reminders", text }), []);
  });

  test("refused: no link, someone else's link, no sender block, or consent withdrawn", async () => {
    const identity = senderIdentification();
    const noLink = await commercialEmailProblems({ to: "a@example.com", kind: "service_reminders", text: identity });
    assert.deepEqual(noLink, ["The body does not contain this recipient's unsubscribe link."]);

    const wrong = `${identity}\n${unsubscribeUrl("b@example.com", "service_reminders")}`;
    assert.equal((await commercialEmailProblems({ to: "a@example.com", kind: "service_reminders", text: wrong })).length, 1);

    const bare = unsubscribeUrl("a@example.com", "service_reminders");
    assert.match(
      (await commercialEmailProblems({ to: "a@example.com", kind: "service_reminders", text: bare }))[0],
      /identify the sender/,
    );

    await unsubscribe(unsubscribeToken("a@example.com", "service_reminders"));
    const footer = commercialFooter("a@example.com", "service_reminders");
    assert.deepEqual(await commercialEmailProblems({ to: "a@example.com", kind: "service_reminders", text: footer }), [
      "The recipient has turned these reminders off.",
    ]);
  });

  test("promotions need an approved opt-in: the launch reminder wording is not one", async () => {
    const customer = await createUser({ email: "promo@example.com", password: null });
    await recordConsent({
      userId: customer.id,
      email: customer.email,
      kind: "marketing_email",
      action: "granted",
      source: "register",
      wording: MARKETING_CONSENT_WORDING_V1,
    });
    const text = commercialFooter(customer.email, "marketing_email");
    assert.deepEqual(await commercialEmailProblems({ to: customer.email, kind: "marketing_email", text }), [
      "The recipient has no current, approved consent to promotional email.",
    ]);
  });

  test("without a key the guard reports it rather than throwing", async () => {
    await withEnv({ APP_ENCRYPTION_KEY: undefined }, async () => {
      const problems = await commercialEmailProblems({ to: "a@example.com", kind: "service_reminders", text: "" });
      assert.ok(problems.some((problem) => problem.includes("APP_ENCRYPTION_KEY")));
    });
  });

  test("List-Unsubscribe headers point at the one-click endpoint", () => {
    assert.deepEqual(listUnsubscribeHeaders("a@example.com", "service_reminders"), {
      "List-Unsubscribe": `<${oneClickUnsubscribeUrl("a@example.com", "service_reminders")}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
  });
});
