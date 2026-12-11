/**
 * The real transports, with `fetch` replaced by a recorder, and the boot-time
 * configuration check.
 *
 * What matters here: the request each provider builds is the one its API
 * documents; a hard bounce is recognised as permanent; and neither a
 * provider's response body nor the recipient's address ever reaches a stored
 * error string or a log line.
 */

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import "./setup.mjs";

const { emailProvider, emailProblems, useEmailProvider } = await import("@/lib/email/providers");

const KEYS = [
  "APP_ENV",
  "EMAIL_PROVIDER",
  "EMAIL_FROM",
  "EMAIL_REPLY_TO",
  "POSTMARK_SERVER_TOKEN",
  "SES_REGION",
  "SES_ACCESS_KEY_ID",
  "SES_SECRET_ACCESS_KEY",
  "SES_SESSION_TOKEN",
  "SES_CONFIGURATION_SET",
  "SHOP_NOTIFY_EMAIL",
];
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
const realFetch = globalThis.fetch;

function setEnv(values) {
  for (const key of KEYS) delete process.env[key];
  Object.assign(process.env, { APP_ENV: "test" }, values);
}

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  globalThis.fetch = realFetch;
  useEmailProvider(null);
});

/** Replace fetch with one that records the request and answers `response`. */
function recordFetch(response) {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    return typeof response === "function" ? response() : response;
  };
  return requests;
}

const message = {
  outboxId: 42,
  kind: "order_confirmation",
  category: "transactional",
  to: "amara@example.test",
  subject: "Order FT-7K2M9Q confirmed",
  text: "Hello Amara,\n\nYour order.",
};

function captureLogs(run) {
  const lines = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  for (const level of ["log", "warn", "error"]) console[level] = (...args) => lines.push(args.join(" "));
  return Promise.resolve(run()).finally(() => Object.assign(console, original)).then((value) => ({ value, lines }));
}

/* ────────────────────────────────────────────────────────────── selection ── */

test("development defaults to the log provider; production has none until configured", () => {
  setEnv({});
  assert.equal(emailProvider()?.name, "log");
  setEnv({ APP_ENV: "production" });
  assert.equal(emailProvider(), null);
  setEnv({ APP_ENV: "production", EMAIL_PROVIDER: "log" });
  assert.equal(emailProvider(), null, "the log provider is refused in production");
});

test("the log provider prints one line with neither body nor address", async () => {
  setEnv({ EMAIL_PROVIDER: "log" });
  const { value, lines } = await captureLogs(() =>
    emailProvider().send({ ...message, kind: "password_reset", category: "auth", text: "https://x/reset/SECRETTOKEN" }),
  );
  assert.equal(value.ok, true);
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /SECRETTOKEN|amara@example\.test|reset\//);
  assert.match(lines[0], /outboxId=42/);
});

/* ─────────────────────────────────────────────────────────────── postmark ── */

test("postmark: the documented request, and the MessageID back", async () => {
  setEnv({
    EMAIL_PROVIDER: "postmark",
    POSTMARK_SERVER_TOKEN: "pm-token",
    EMAIL_FROM: "BandB <orders@mail.example.ca>",
    EMAIL_REPLY_TO: "shop@example.ca",
  });
  const requests = recordFetch(Response.json({ ErrorCode: 0, Message: "OK", MessageID: "b7bc2f4a-e38e" }));
  const result = await emailProvider().send(message);

  assert.deepEqual(result, { ok: true, messageId: "b7bc2f4a-e38e" });
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.url, "https://api.postmarkapp.com/email");
  assert.equal(request.init.method, "POST");
  assert.equal(request.init.headers["X-Postmark-Server-Token"], "pm-token");
  assert.ok(request.init.signal instanceof AbortSignal, "every call has a timeout");
  const body = JSON.parse(request.init.body);
  assert.equal(body.From, "BandB <orders@mail.example.ca>");
  assert.equal(body.To, "amara@example.test");
  assert.equal(body.ReplyTo, "shop@example.ca");
  assert.equal(body.MessageStream, "outbound");
  assert.equal(body.TextBody, message.text);
  assert.equal(body.TrackOpens, false);
  assert.deepEqual(body.Metadata, { outbox_id: "42", kind: "order_confirmation" });
});

test("a display name with a comma is quoted, so it cannot read as two recipients", async () => {
  setEnv({ EMAIL_PROVIDER: "postmark", POSTMARK_SERVER_TOKEN: "t", EMAIL_FROM: "BandB Tire, Inc. <orders@mail.example.ca>" });
  const requests = recordFetch(Response.json({ ErrorCode: 0, MessageID: "x" }));
  await emailProvider().send(message);
  assert.equal(JSON.parse(requests[0].init.body).From, '"BandB Tire, Inc." <orders@mail.example.ca>');
});

test("postmark: an inactive recipient is permanent, and the error keeps no address", async () => {
  setEnv({ EMAIL_PROVIDER: "postmark", POSTMARK_SERVER_TOKEN: "t", EMAIL_FROM: "orders@mail.example.ca" });
  recordFetch(
    Response.json(
      { ErrorCode: 406, Message: "You tried to send to recipient(s) that have been marked as inactive. Found inactive addresses: amara@example.test." },
      { status: 422 },
    ),
  );
  const result = await emailProvider().send(message);
  assert.deepEqual(result, { ok: false, permanent: true, error: "postmark: HTTP 422 code 406" });
});

test("postmark: a 500, a 429 and a timeout are all retryable", async () => {
  setEnv({ EMAIL_PROVIDER: "postmark", POSTMARK_SERVER_TOKEN: "t", EMAIL_FROM: "orders@mail.example.ca" });
  recordFetch(new Response("boom", { status: 500 }));
  assert.deepEqual(await emailProvider().send(message), { ok: false, permanent: false, error: "postmark: HTTP 500" });

  recordFetch(Response.json({ ErrorCode: 429, Message: "Rate limit" }, { status: 429 }));
  assert.equal((await emailProvider().send(message)).permanent, false);

  globalThis.fetch = async () => {
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  };
  assert.deepEqual(await emailProvider().send(message), { ok: false, permanent: false, error: "postmark: timed out" });
});

/* ──────────────────────────────────────────────────────────────────── ses ── */

test("ses: a SigV4-signed SendEmail to the configured region", async () => {
  setEnv({
    EMAIL_PROVIDER: "ses",
    SES_REGION: "ca-central-1",
    SES_ACCESS_KEY_ID: "AKIDEXAMPLE",
    SES_SECRET_ACCESS_KEY: "secret",
    SES_CONFIGURATION_SET: "transactional",
    EMAIL_FROM: "Pneus Été <orders@mail.example.ca>",
  });
  const requests = recordFetch(Response.json({ MessageId: "0100018f-abc" }));
  const result = await emailProvider().send(message);

  assert.deepEqual(result, { ok: true, messageId: "0100018f-abc" });
  const [request] = requests;
  assert.equal(request.url, "https://email.ca-central-1.amazonaws.com/v2/email/outbound-emails");
  const headers = request.init.headers;
  assert.match(
    headers.authorization,
    /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/ca-central-1\/ses\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/,
  );
  assert.equal(headers.host, undefined, "fetch sets Host itself");
  assert.match(headers["x-amz-date"], /^\d{8}T\d{6}Z$/);

  const body = JSON.parse(request.init.body);
  assert.deepEqual(body.Destination, { ToAddresses: ["amara@example.test"] });
  assert.equal(body.Content.Simple.Body.Text.Data, message.text);
  assert.equal(body.Content.Simple.Subject.Charset, "UTF-8");
  assert.equal(body.ConfigurationSetName, "transactional");
  assert.equal(body.FromEmailAddress, `=?UTF-8?B?${Buffer.from("Pneus Été").toString("base64")}?= <orders@mail.example.ca>`);
  assert.deepEqual(body.EmailTags[0], { Name: "outbox_id", Value: "42" });
});

/* ──────────────────────────────────────────────────── one-click headers ── */

const UNSUBSCRIBE_HEADERS = {
  "List-Unsubscribe": "<https://shop.example.test/unsubscribe/1abc/one-click>",
  "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
};

test("postmark and ses both carry the List-Unsubscribe headers the outbox sets, and nothing that could break a header", async () => {
  const withHeaders = {
    ...message,
    kind: "storage_reminder",
    headers: { ...UNSUBSCRIBE_HEADERS, "Bad Name": "x", "X-Injected": "a\r\nBcc: everyone@example.test" },
  };
  const expected = [
    { Name: "List-Unsubscribe", Value: UNSUBSCRIBE_HEADERS["List-Unsubscribe"] },
    { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
  ];

  setEnv({ EMAIL_PROVIDER: "postmark", POSTMARK_SERVER_TOKEN: "pm-token", EMAIL_FROM: "orders@mail.example.ca" });
  const postmark = recordFetch(Response.json({ ErrorCode: 0, MessageID: "m-1" }));
  await emailProvider().send(withHeaders);
  assert.deepEqual(JSON.parse(postmark[0].init.body).Headers, expected);

  setEnv({ EMAIL_PROVIDER: "ses", SES_REGION: "ca-central-1", SES_ACCESS_KEY_ID: "A", SES_SECRET_ACCESS_KEY: "S", EMAIL_FROM: "orders@mail.example.ca" });
  const ses = recordFetch(Response.json({ MessageId: "s-1" }));
  await emailProvider().send(withHeaders);
  assert.deepEqual(JSON.parse(ses[0].init.body).Content.Simple.Headers, expected);

  // A message without headers sends none.
  const plain = recordFetch(Response.json({ MessageId: "s-2" }));
  await emailProvider().send(message);
  assert.equal(JSON.parse(plain[0].init.body).Content.Simple.Headers, undefined);
});

const SES_ENV = {
  EMAIL_PROVIDER: "ses",
  SES_REGION: "ca-central-1",
  SES_ACCESS_KEY_ID: "A",
  SES_SECRET_ACCESS_KEY: "S",
  EMAIL_FROM: "orders@mail.example.ca",
};

function sesError(status, type, messageText) {
  return new Response(JSON.stringify({ message: messageText }), {
    status,
    headers: { "x-amzn-errortype": `${type}:http://internal.amazon.com/coral/com.amazonaws.sesv2/` },
  });
}

test("ses: an unverified sender, a wrong region or the sandbox is a setup problem, never permanent", async () => {
  setEnv(SES_ENV);
  const identityMessages = [
    // Unverified From identity, or the wrong SES_REGION (the identity is verified elsewhere).
    "Email address is not verified. The following identities failed the check in region CA-CENTRAL-1: orders@mail.example.ca",
    // Sandboxed account sending to a customer who is not on its verified list.
    "Email address is not verified. The following identities failed the check in region CA-CENTRAL-1: amara@example.test",
  ];
  for (const text of identityMessages) {
    recordFetch(sesError(400, "MessageRejected", text));
    assert.deepEqual(await emailProvider().send(message), {
      ok: false,
      permanent: false,
      setup: true,
      error: "ses: HTTP 400 MessageRejected (account or sender setup)",
    });
  }

  for (const [status, type] of [
    [400, "SendingPausedException"],
    [400, "AccountSuspendedException"],
    [400, "MailFromDomainNotVerifiedException"],
    [404, "NotFoundException"],
    [403, "AccessDeniedException"],
    [403, "InvalidSignatureException"],
    [403, "UnrecognizedClientException"],
  ]) {
    recordFetch(sesError(status, type, "Account problem for amara@example.test"));
    const result = await emailProvider().send(message);
    assert.equal(result.permanent, false, type);
    assert.equal(result.setup, true, type);
    assert.doesNotMatch(result.error, /amara/);
  }
});

test("ses: only a malformed recipient address is permanent; other rejections retry", async () => {
  setEnv(SES_ENV);
  recordFetch(sesError(400, "BadRequestException", "Illegal address"));
  assert.deepEqual(await emailProvider().send(message), { ok: false, permanent: true, error: "ses: HTTP 400 BadRequestException" });

  recordFetch(sesError(400, "MessageRejected", "Missing final '@domain'"));
  assert.equal((await emailProvider().send(message)).permanent, true);

  // A rejection SES does not explain, or a bad request of ours: retried on the schedule, not killed.
  recordFetch(sesError(400, "MessageRejected", "Message rejected for amara@example.test"));
  assert.deepEqual(await emailProvider().send(message), { ok: false, permanent: false, error: "ses: HTTP 400 MessageRejected" });
  recordFetch(sesError(400, "BadRequestException", "Tag value is invalid"));
  assert.deepEqual(await emailProvider().send(message), { ok: false, permanent: false, error: "ses: HTTP 400 BadRequestException" });

  recordFetch(Response.json({ __type: "TooManyRequestsException", message: "slow down" }, { status: 429 }));
  assert.deepEqual(await emailProvider().send(message), {
    ok: false,
    permanent: false,
    error: "ses: HTTP 429 TooManyRequestsException",
  });
});

test("postmark: a bad token, an unconfirmed sender or a pending account is a setup problem", async () => {
  setEnv({ EMAIL_PROVIDER: "postmark", POSTMARK_SERVER_TOKEN: "t", EMAIL_FROM: "orders@mail.example.ca" });
  for (const [status, code, text] of [
    [401, 10, "Bad or missing server or account API token"],
    [422, 400, "The 'From' address you supplied is not a Sender Signature on your account."],
    [422, 401, "Sender signature not confirmed"],
    [422, 412, "Your account is pending approval."],
    [422, 300, "Invalid 'From' address: 'orders@mail.example.ca'."],
  ]) {
    recordFetch(Response.json({ ErrorCode: code, Message: text }, { status }));
    const result = await emailProvider().send(message);
    assert.equal(result.permanent, false, `code ${code}`);
    assert.equal(result.setup, true, `code ${code}`);
    assert.match(result.error, /\(account or sender setup\)$/);
  }
  // A malformed RECIPIENT is still permanent.
  recordFetch(Response.json({ ErrorCode: 300, Message: "Error parsing 'To': Illegal email address 'amara'." }, { status: 422 }));
  assert.deepEqual(await emailProvider().send(message), { ok: false, permanent: true, error: "postmark: HTTP 422 code 300" });
});

test("ses ignores the AWS_* names Vercel reserves", () => {
  setEnv({ EMAIL_PROVIDER: "ses", EMAIL_FROM: "orders@mail.example.ca" });
  process.env.AWS_REGION = "us-east-1";
  process.env.AWS_ACCESS_KEY_ID = "platform";
  process.env.AWS_SECRET_ACCESS_KEY = "platform";
  try {
    assert.equal(emailProvider(), null);
  } finally {
    delete process.env.AWS_REGION;
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
  }
});

/* ────────────────────────────────────────────────────────── boot problems ── */

test("emailProblems: production with nothing set says what is missing", () => {
  setEnv({ APP_ENV: "production" });
  const problems = emailProblems();
  assert.ok(problems.some((line) => line.startsWith("EMAIL_PROVIDER is not set")));
  assert.ok(problems.some((line) => line.startsWith("EMAIL_FROM is not set")));
  assert.ok(problems.some((line) => line.startsWith("SHOP_NOTIFY_EMAIL")));
});

test("emailProblems: the log provider, an unknown provider, missing keys and a bad sender", () => {
  setEnv({ APP_ENV: "production", EMAIL_PROVIDER: "log", EMAIL_FROM: "orders@mail.example.ca", SHOP_NOTIFY_EMAIL: "shop@example.ca" });
  assert.deepEqual(emailProblems().length, 1);
  assert.match(emailProblems()[0], /refused in production/);

  setEnv({ APP_ENV: "production", EMAIL_PROVIDER: "sendgrid", EMAIL_FROM: "orders@mail.example.ca", SHOP_NOTIFY_EMAIL: "shop@example.ca" });
  assert.match(emailProblems()[0], /not a provider this app has/);

  setEnv({ APP_ENV: "production", EMAIL_PROVIDER: "postmark", EMAIL_FROM: "orders@mail.example.ca", SHOP_NOTIFY_EMAIL: "shop@example.ca" });
  assert.deepEqual(emailProblems(), ["EMAIL_PROVIDER is postmark but POSTMARK_SERVER_TOKEN is not set."]);

  setEnv({ APP_ENV: "production", EMAIL_PROVIDER: "ses", EMAIL_FROM: "orders@mail.example.ca", SHOP_NOTIFY_EMAIL: "shop@example.ca", SES_REGION: "ca-central-1" });
  assert.match(emailProblems()[0], /SES_REGION/);

  setEnv({
    APP_ENV: "production",
    EMAIL_PROVIDER: "postmark",
    POSTMARK_SERVER_TOKEN: "t",
    EMAIL_FROM: "Shop <orders@mail.example.ca>\r\nBcc: x@y.z",
    EMAIL_REPLY_TO: "not an address",
    SHOP_NOTIFY_EMAIL: "shop@example.ca",
  });
  const problems = emailProblems();
  assert.ok(problems.some((line) => line.startsWith("EMAIL_FROM is not a valid sender")));
  assert.ok(problems.some((line) => line.startsWith("EMAIL_REPLY_TO")));
  assert.equal(emailProvider(), null, "a provider with a broken sender is not used");
});

test("emailProblems: a complete production setup has none, and development has none by default", () => {
  setEnv({
    APP_ENV: "production",
    EMAIL_PROVIDER: "postmark",
    POSTMARK_SERVER_TOKEN: "t",
    EMAIL_FROM: "BandB <orders@mail.example.ca>",
    SHOP_NOTIFY_EMAIL: "shop@example.ca",
  });
  assert.deepEqual(emailProblems(), []);
  setEnv({});
  assert.deepEqual(emailProblems(), []);
});
