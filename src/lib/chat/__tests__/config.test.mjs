/**
 * Which backend answers, and who may call the endpoint. No database.
 *
 *   node --test src/lib/chat/__tests__/config.test.mjs
 *
 * Audit P-064: a GEMINI_API_KEY on its own used to switch the model on, which
 * sent customers' questions — and signed-in customers' orders — to Google
 * with no notice. Gemini now needs CHAT_PROVIDER=gemini AND
 * CHAT_PRIVACY_NOTICE=1 as well as the key.
 *
 * Audit P-082: POST /api/chat checked neither Origin nor Sec-Fetch-Site.
 */

import "../../../test/setup.mjs";

import assert from "node:assert/strict";
import { test } from "node:test";

import { withEnv } from "../../../test/index.mjs";

const { chatConfig, chatConfigNotes, chatConfigProblems, isModelBacked } = await import("../config.ts");
const { isSameOriginRequest } = await import("../origin.ts");

const KEY = "AIza-test-key-not-real";
const CLEAR = {
  CHAT_PROVIDER: undefined,
  GEMINI_API_KEY: undefined,
  CHAT_PRIVACY_NOTICE: undefined,
  NEXT_PUBLIC_GEMINI_API_KEY: undefined,
};

/* ─────────────────────────────────────────────────────────── provider ── */

test("P-064: a key alone never switches Gemini on, and the log says so once", async () => {
  /* FIRST test in the file on purpose: the warning is once per process, and
     this is the first call that resolves a key-only configuration. */
  const realWarn = console.warn;
  const warned = [];
  console.warn = (...args) => warned.push(args.join(" "));
  try {
    await withEnv({ ...CLEAR, GEMINI_API_KEY: KEY }, () => {
      assert.equal(chatConfig().provider, "scripted");
      assert.equal(chatConfig().apiKey, null, "the key is not even carried");
      assert.equal(isModelBacked(), false);
      assert.deepEqual(chatConfigProblems(), [], "nothing asked for is missing, so the boot is not refused");
      assert.match(chatConfigNotes().join(" "), /key is ignored/);
    });
  } finally {
    console.warn = realWarn;
  }
  /* Three chatConfig() calls above (isModelBacked is one), one line. */
  const lines = warned.filter((line) => line.includes("chat.gemini_key_ignored"));
  assert.equal(lines.length, 1, warned.join("\n"));
  assert.match(lines[0], /key is ignored/);
  assert.match(lines[0], /chatProvider=\(unset\)/);
  assert.equal(lines[0].includes(KEY), false, "the key itself is never logged");
});

test("P-064: CHAT_PROVIDER=gemini with a key but no privacy confirmation stays scripted, and says why", async () => {
  await withEnv({ ...CLEAR, CHAT_PROVIDER: "gemini", GEMINI_API_KEY: KEY }, () => {
    assert.equal(chatConfig().provider, "scripted");
    assert.match(chatConfigProblems().join(" "), /CHAT_PRIVACY_NOTICE/);
  });
  await withEnv({ ...CLEAR, CHAT_PROVIDER: "gemini", GEMINI_API_KEY: KEY, CHAT_PRIVACY_NOTICE: "yes" }, () => {
    assert.equal(chatConfig().provider, "scripted", "only the literal 1 confirms");
  });
});

test("P-064: the privacy confirmation without a key stays scripted, and says why", async () => {
  await withEnv({ ...CLEAR, CHAT_PROVIDER: "gemini", CHAT_PRIVACY_NOTICE: "1" }, () => {
    assert.equal(chatConfig().provider, "scripted");
    assert.match(chatConfigProblems().join(" "), /GEMINI_API_KEY is not set/);
  });
});

test("Gemini runs only with all three: the request, the key and the confirmation", async () => {
  await withEnv({ ...CLEAR, CHAT_PROVIDER: "gemini", GEMINI_API_KEY: KEY, CHAT_PRIVACY_NOTICE: "1" }, () => {
    const config = chatConfig();
    assert.equal(config.provider, "gemini");
    assert.equal(config.apiKey, KEY);
    assert.equal(isModelBacked(), true);
    assert.deepEqual(chatConfigProblems(), []);
    assert.deepEqual(chatConfigNotes(), []);
  });
});

test("off is always honoured, and unset means the built-in rules", async () => {
  await withEnv({ ...CLEAR, CHAT_PROVIDER: "off", GEMINI_API_KEY: KEY, CHAT_PRIVACY_NOTICE: "1" }, () => {
    assert.equal(chatConfig().provider, "off");
  });
  await withEnv(CLEAR, () => {
    assert.equal(chatConfig().provider, "scripted");
    assert.deepEqual(chatConfigProblems(), []);
  });
});

test("a misspelt provider or a public key is a problem, and no problem ever quotes the key", async () => {
  await withEnv({ ...CLEAR, CHAT_PROVIDER: "gemni", GEMINI_API_KEY: KEY, NEXT_PUBLIC_GEMINI_API_KEY: KEY }, () => {
    assert.equal(chatConfig().provider, "scripted");
    const problems = chatConfigProblems().join(" ");
    assert.match(problems, /"gemni"/);
    assert.match(problems, /NEXT_PUBLIC_GEMINI_API_KEY is set/);
    assert.equal(problems.includes(KEY), false);
    assert.equal(chatConfigNotes().join(" ").includes(KEY), false);
  });
});

/* ───────────────────────────────────────────────────────────── origin ── */

const SITE = "https://shop.example.ca";

function headers(values) {
  return new Headers(values);
}

test("P-082: a same-origin browser request passes", () => {
  assert.equal(
    isSameOriginRequest(headers({ origin: SITE, "sec-fetch-site": "same-origin", host: "shop.example.ca" }), SITE),
    true,
  );
  // An older browser without Fetch Metadata, same origin.
  assert.equal(isSameOriginRequest(headers({ origin: SITE, host: "shop.example.ca" }), SITE), true);
});

test("P-082: cross-site and same-site (subdomain) requests are refused", () => {
  for (const fetchSite of ["cross-site", "same-site", "none"]) {
    assert.equal(
      isSameOriginRequest(headers({ origin: SITE, "sec-fetch-site": fetchSite, host: "shop.example.ca" }), SITE),
      false,
      fetchSite,
    );
  }
  assert.equal(isSameOriginRequest(headers({ origin: "https://evil.example", host: "shop.example.ca" }), SITE), false);
  assert.equal(
    isSameOriginRequest(headers({ origin: "https://blog.shop.example.ca", host: "shop.example.ca" }), SITE),
    false,
  );
  // Scheme matters when matching the configured origin.
  assert.equal(isSameOriginRequest(headers({ origin: "http://shop.example.ca", host: "other" }), SITE), false);
});

test("P-082: a request with no usable Origin passes only if the browser attests same-origin", () => {
  assert.equal(isSameOriginRequest(headers({ host: "shop.example.ca" }), SITE), false, "no Origin, no metadata");
  assert.equal(isSameOriginRequest(headers({ origin: "null", host: "shop.example.ca" }), SITE), false);
  assert.equal(
    isSameOriginRequest(headers({ origin: "null", "sec-fetch-site": "same-origin", host: "shop.example.ca" }), SITE),
    true,
  );
  assert.equal(isSameOriginRequest(headers({ origin: "not a url", host: "shop.example.ca" }), SITE), false);
  assert.equal(isSameOriginRequest(headers({ origin: "file://", host: "" }), null), false);
});

test("P-082: the addressed host counts as same-origin (previews, local ports, no SITE_ORIGIN)", () => {
  assert.equal(
    isSameOriginRequest(headers({ origin: "http://localhost:3100", host: "localhost:3100" }), "http://localhost:3000"),
    true,
  );
  assert.equal(
    isSameOriginRequest(
      headers({ origin: "https://shop-git-branch.vercel.app", "x-forwarded-host": "shop-git-branch.vercel.app", host: "internal" }),
      null,
    ),
    true,
  );
  assert.equal(isSameOriginRequest(headers({ origin: "http://localhost:3100", host: "localhost:3000" }), null), false);
});

/* ──────────────────────────────────────────────────── the notice (P-064) ── */

/*
 * The widget is JSX, which `node --test` strips types from but does not
 * transform, so these read the component source — the same approach as
 * src/app/__tests__/order-views.test.mjs. What they pin is what the finding
 * was about: the visitor is told before typing that a model is Google's and
 * what goes to it, the notice links the policy, and the number of days it
 * promises is the number the retention job enforces.
 */
const { readFileSync } = await import("node:fs");
const widget = readFileSync(new URL("../../../components/chat/ChatWidget.tsx", import.meta.url), "utf8");
const launcher = readFileSync(new URL("../../../components/chat/ChatLauncher.tsx", import.meta.url), "utf8");
const { retentionPolicy } = await import("@/lib/jobs/retention-policy");

test("P-064: the empty panel carries the data notice, naming Google when a model answers", () => {
  const notice = /function DataNotice[\s\S]*?\n}\n/.exec(widget)?.[0];
  assert.ok(notice, "DataNotice is gone");
  assert.match(notice, /Google's Gemini AI/);
  assert.match(notice, /orders it looks up/, "says the orders tool's output goes too");
  assert.match(notice, /href=\{privacyHref\}/, "links the privacy policy");
  assert.match(notice, /retentionDays/);
  // Rendered in the state every visitor sees on opening: no turns yet.
  assert.match(widget, /turns\.length === 0 \?[\s\S]{0,200}<DataNotice/);
});

test("the days the notice promises are the days the retention job deletes after", async () => {
  assert.match(launcher, /retentionDays=\{retentionPolicy\(\)\.chatDays\}/);
  assert.doesNotMatch(launcher, /retentionDays=\{\d+\}/);
  await withEnv({ CHAT_RETENTION_DAYS: "30" }, () => assert.equal(retentionPolicy().chatDays, 30));
});

test("the browser-side chat modules never import the config, a provider or the database", () => {
  for (const file of ["ChatWidget.tsx", "useChat.ts", "turn.ts", "Markdown.tsx"]) {
    const source = readFileSync(new URL(`../../../components/chat/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /@\/lib\/chat\/(config|provider|providers|tools|conversation|prompt)|@\/db["/]/, file);
  }
});
