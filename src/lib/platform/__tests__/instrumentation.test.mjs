/**
 * src/instrumentation.ts (P-004, P-025): register() refuses to start an
 * unconfigured production server and says why; onRequestError logs every
 * uncaught server error through the sanitising logger and hands it to the
 * reporter — without the request's path, which can carry a reset token.
 */

import "../../../test/setup.mjs";

import assert from "node:assert/strict";
import { test } from "node:test";

import { withEnv } from "../../../test/index.mjs";

const { onRequestError, register } = await import("@/instrumentation");
const { BootRefusedError } = await import("@/lib/platform/boot");
const { setErrorReporter } = await import("@/lib/platform/log");

/** Captures console output for the length of `fn`. */
async function captureConsole(fn) {
  const lines = [];
  const saved = { log: console.log, warn: console.warn, error: console.error };
  for (const level of ["log", "warn", "error"]) console[level] = (...args) => lines.push(args.join(" "));
  try {
    await fn();
  } finally {
    Object.assign(console, saved);
  }
  return lines.join("\n");
}

test("register() is a no-op outside the Node.js runtime", async () => {
  await withEnv({ NEXT_RUNTIME: "edge", APP_ENV: "production" }, async () => {
    await assert.doesNotReject(register());
  });
});

test("register() refuses an unconfigured production server, naming every problem", async () => {
  await withEnv({ NEXT_RUNTIME: "nodejs", APP_ENV: "production" }, async () => {
    await assert.rejects(register(), (error) => {
      assert.ok(error instanceof BootRefusedError);
      for (const name of ["SITE_ORIGIN", "DATABASE_URL", "EMAIL_PROVIDER", "APP_ENCRYPTION_KEY", "CRON_SECRET"]) {
        assert.match(error.message, new RegExp(name));
      }
      return true;
    });
  });
});

test("register() in development starts, and says what production would refuse", async () => {
  const output = await captureConsole(() =>
    withEnv({ NEXT_RUNTIME: "nodejs", APP_ENV: "development" }, async () => {
      await register();
    }),
  );
  assert.match(output, /boot\.would_refuse/);
  assert.match(output, /boot\.ready/);
  setErrorReporter(null);
});

test("register() installs the Sentry reporter when SENTRY_DSN is set", async () => {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), body: String(init.body) });
    return new Response("{}");
  };
  try {
    await captureConsole(() =>
      withEnv({ NEXT_RUNTIME: "nodejs", APP_ENV: "development", SENTRY_DSN: "https://pub@o1.ingest.sentry.io/42" }, async () => {
        await register();
        await onRequestError(
          Object.assign(new Error("boom"), { digest: "123456" }),
          { path: "/reset/secret-token-value?email=amara@example.ca", method: "GET", headers: {} },
          { routerKind: "App Router", routePath: "/reset/[token]", routeType: "render", renderSource: "react-server-components", revalidateReason: undefined },
        );
      }),
    );
  } finally {
    globalThis.fetch = realFetch;
    setErrorReporter(null);
  }
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "https://o1.ingest.sentry.io/api/42/envelope/");
  assert.match(sent[0].body, /request\.unhandled/);
  assert.match(sent[0].body, /\/reset\/\[token\]/, "the route's file path identifies the page");
  assert.equal(sent[0].body.includes("secret-token-value"), false, "never the request path");
  assert.equal(sent[0].body.includes("amara"), false);
});

test("onRequestError logs the route, never the URL", async () => {
  const output = await captureConsole(() =>
    withEnv({ NEXT_RUNTIME: "nodejs" }, () =>
      onRequestError(
        new Error("kaboom"),
        { path: "/unsubscribe/abcdefghijklmnopqrstuvwxyz0123", method: "POST", headers: {} },
        { routerKind: "App Router", routePath: "/unsubscribe/[token]", routeType: "action", revalidateReason: undefined },
      ),
    ),
  );
  assert.match(output, /request\.unhandled/);
  assert.match(output, /routePath=\/unsubscribe\/\[token\]/);
  assert.match(output, /routeType=action/);
  assert.equal(output.includes("abcdefghijklmnopqrstuvwxyz0123"), false);
});
