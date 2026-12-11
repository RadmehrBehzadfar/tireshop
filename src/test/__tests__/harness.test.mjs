/**
 * The test harness itself (src/test).
 *
 * Every database-backed test in the suite stands on this: a migrated Postgres,
 * truncated between tests; fixtures that write valid rows; sessions that
 * resolve the way the app resolves them; requests that keep two actors'
 * cookies apart. If any of it is wrong, the money-path tests above it pass or
 * fail for the wrong reasons — so it is tested on its own, against nothing but
 * the database and the foundation modules (src/db, src/lib/platform).
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { SCRUBBED_ENV_NAMES, SCRUBBED_ENV_PREFIXES } from "../setup.mjs";
import {
  assertNoTransactionMisuse,
  CART_COOKIE,
  createUser,
  flushAfter,
  newBrowser,
  outcome,
  outsideRequest,
  resetRequestState,
  revalidated,
  rowOf,
  rowsOf,
  runAs,
  seedAppointment,
  seedCart,
  seedOrder,
  seedPromotion,
  seedProduct,
  seedStorageContract,
  SESSION_COOKIE,
  signInAs,
  snapshotTables,
  tableCounts,
  TransactionMisuseError,
  setupTestDatabase,
  withEnv,
  withFrozenTime,
  withRequest,
  cookieJar,
  TestRequest,
} from "../index.mjs";

setupTestDatabase();

const REPO = fileURLToPath(new URL("../../../", import.meta.url));

const { and, eq, sql } = await import("drizzle-orm");
const { db, firstRow, rows } = await import("@/db");
const schema = await import("@/db/schema");
const { hashToken } = await import("@/lib/platform/tokens");
const { isOrderReference } = await import("@/lib/platform/references");
const nextHeaders = await import("next/headers");
const nextNavigation = await import("next/navigation");
const nextServer = await import("next/server");

const { users, sessions, products, cartLines, orders, orderLines, promotions, coupons, promotionRules } =
  schema;

/* ────────────────────────────────────────────────────────────────────────────
   The database
   ──────────────────────────────────────────────────────────────────────────*/

test("the migrations build every table in the schema, and nothing else", async () => {
  const tables = rows(
    await db.execute(sql`select tablename from pg_catalog.pg_tables where schemaname = 'public'`),
  ).map((row) => row.tablename);

  const { getTableConfig } = await import("drizzle-orm/pg-core");
  const declared = Object.values(schema)
    .filter((value) => value && typeof value === "object" && Symbol.for("drizzle:IsDrizzleTable") in value)
    .map((table) => getTableConfig(table).name);

  assert.deepEqual([...tables].sort(), [...declared].sort(), "drizzle/ and src/db/schema.ts disagree");

  const journal = JSON.parse(readFileSync(path.join(REPO, "drizzle/meta/_journal.json"), "utf8"));
  const applied = firstRow(await db.execute(sql`select count(*)::int as n from drizzle.__drizzle_migrations`));
  assert.equal(applied.n, journal.entries.length, "every migration in the journal was applied");
});

test("bigint timestamps come back as numbers and booleans as booleans", async () => {
  const user = await createUser({ password: null });
  const row = await rowOf(users, user.id);
  assert.equal(typeof row.createdAt, "number");
  assert.ok(Math.abs(row.createdAt - Date.now()) < 60_000, "the default is now(), in ms");
  assert.equal(row.marketingOptIn, false);
});

test("fixtures write valid rows and hand back what a test needs", async () => {
  const customer = await createUser();
  const staff = await createUser({ role: "staff", password: null });
  const owner = await createUser({ role: "owner", password: null });
  assert.deepEqual([customer.role, staff.role, owner.role], ["customer", "staff", "owner"]);
  assert.equal(customer.password, "Swap-every-season-2026");
  assert.notEqual((await rowOf(users, customer.id)).passwordHash, customer.password);

  const tire = await seedProduct({ stock: 7 });
  const install = await seedProduct({ kind: "service" });
  assert.equal(tire.sizeCode, "225/65R17");
  assert.equal(tire.stock, 7);
  assert.equal(install.brandId, null);

  const cart = await seedCart({ userId: customer.id, lines: [{ product: tire, qty: 4 }, { product: install, qty: 1 }] });
  assert.equal(cookieJar.get(CART_COOKIE), cart.token, "the cart cookie is set in the current request");
  const lines = await db.select().from(cartLines).where(eq(cartLines.cartId, cart.cartId)).orderBy(cartLines.id);
  assert.deepEqual(
    lines.map((line) => [line.sku, line.qty, line.unitPriceCents, line.brandSlug]),
    [
      [tire.sku, 4, 19995, "torch"],
      [install.sku, 1, 2500, null],
    ],
  );

  const order = await seedOrder({ userId: customer.id, lines: [{ product: tire, qty: 4 }], guestAccess: true });
  assert.ok(isOrderReference(order.reference), `${order.reference} is a well-formed order reference`);
  const orderRow = await rowOf(orders, order.id);
  assert.equal(orderRow.subtotalCents, 79980);
  assert.equal(orderRow.taxCents, 10397);
  assert.equal(orderRow.totalCents, 90377);
  assert.equal(orderRow.paymentStatus, "unpaid");
  assert.equal(orderRow.accessTokenHash, hashToken(order.accessToken), "only the hash is stored");
  assert.equal((await rowsOf(orderLines)).length, 1);

  const promotion = await seedPromotion({ coupon: "winter10", usageLimit: 1 });
  assert.equal(promotion.code, "WINTER10", "codes are stored uppercase");
  assert.equal((await rowOf(promotions, promotion.promotionId)).requiresCode, true);
  assert.equal((await rowOf(coupons, promotion.couponId)).promotionId, promotion.promotionId);
  assert.equal(
    (await db.select().from(promotionRules).where(eq(promotionRules.promotionId, promotion.promotionId))).length,
    2,
  );

  const year = new Date().getFullYear();
  const contract = await seedStorageContract({ userId: customer.id });
  const appointment = await seedAppointment({ userId: customer.id, storageContractId: contract.id });
  assert.equal(contract.reference, `STG-${year}-0001`);
  assert.equal(appointment.reference, `APT-${new Date(appointment.startsAt).getFullYear()}-0001`);
  assert.ok(appointment.endsAt > appointment.startsAt);
});

/* The next two run in order: the second proves the first's rows are gone. */

test("reset, part 1: write rows and advance every counter", async () => {
  const user = await createUser({ password: null });
  await seedStorageContract({ userId: user.id });
  await seedStorageContract({ userId: user.id });
  await seedAppointment({ userId: user.id });
  assert.equal(user.id, 1);
});

test("reset, part 2: every table is empty and every counter starts again", async () => {
  const counts = await tableCounts();
  const nonEmpty = Object.entries(counts).filter(([, count]) => count !== 0);
  assert.deepEqual(nonEmpty, [], "truncated between tests");

  const user = await createUser({ password: null });
  assert.equal(user.id, 1, "identities restart");
  const contract = await seedStorageContract({ userId: user.id });
  assert.match(contract.reference, /-0001$/, "storage_reference_seq restarts");
  const appointment = await seedAppointment({ userId: user.id });
  assert.match(appointment.reference, /-0001$/, "appointment_reference_seq restarts");
});

test("snapshotTables sees a change, and sees no change as none", async () => {
  const product = await seedProduct();
  const before = await snapshotTables();
  assert.deepEqual(await snapshotTables(), before);

  await db.update(products).set({ stock: 19 }).where(eq(products.id, product.id));
  const after = await snapshotTables();
  assert.notDeepEqual(after, before);
  assert.deepEqual(await snapshotTables(["brands"]), { brands: before.brands });
});

/* ────────────────────────────────────────────────────────────────────────────
   Sessions
   ──────────────────────────────────────────────────────────────────────────*/

test("signInAs stores the token's hash, never the token, and the hash finds the user", async () => {
  const customer = await createUser({ password: null });
  const browser = await signInAs(customer);

  const token = browser.cookie(SESSION_COOKIE);
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(browser.session.token, token);
  assert.equal(browser.cookieRecord(SESSION_COOKIE).httpOnly, true);

  const [row] = await db
    .select({ userId: sessions.userId, mfaPending: sessions.mfaPending, expiresAt: sessions.expiresAt })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(eq(sessions.tokenHash, hashToken(token)));
  assert.equal(row.userId, customer.id);
  assert.equal(row.mfaPending, false);
  assert.ok(row.expiresAt > Date.now() + 29 * 24 * 60 * 60 * 1000);

  const everything = JSON.stringify(await snapshotTables());
  assert.ok(!everything.includes(token), "the plaintext token is nowhere in the database");
});

test("signInAs can make an expired or half-signed-in session", async () => {
  const owner = await createUser({ role: "owner", password: null });
  const pending = await signInAs(owner, { mfaPending: true });
  const expired = await signInAs(owner, { expiresAt: Date.now() - 1_000 });

  const byHash = async (browser) =>
    (await db.select().from(sessions).where(eq(sessions.tokenHash, hashToken(browser.cookie(SESSION_COOKIE)))))[0];
  assert.equal((await byHash(pending)).mfaPending, true);
  assert.ok((await byHash(expired)).expiresAt < Date.now());
});

/* The app's own session read, once the auth unit has moved it to token_hash.
   Until then session.ts still reads a `token` column the schema no longer has,
   and this is reported as a todo rather than failing the harness. */
const sessionSource = readFileSync(path.join(REPO, "src/lib/auth/session.ts"), "utf8");
const sessionReadsHash = /tokenHash/.test(sessionSource);

test(
  "getSession() resolves a signInAs session, and nothing without one",
  { todo: sessionReadsHash ? false : "src/lib/auth/session.ts does not read sessions.tokenHash yet (unit A)" },
  async () => {
    const { getSession, requireRole } = await import("@/lib/auth/session");
    const staff = await createUser({ role: "staff", password: null });

    const seen = await runAs(staff, () => getSession());
    assert.equal(seen?.id, staff.id);
    assert.equal(seen?.role, "staff");

    assert.equal(await runAs(null, () => getSession()), null, "an anonymous visitor has no session");

    const customer = await createUser({ password: null });
    const denied = await runAs(customer, () => outcome(() => requireRole("owner")));
    assert.match(denied.redirect ?? "", /^\/account\?denied=/, "a customer is turned away from an owner page");
  },
);

/* ────────────────────────────────────────────────────────────────────────────
   Requests
   ──────────────────────────────────────────────────────────────────────────*/

test("two runAs requests at once each see their own cookies and headers", async () => {
  const [alice, bob] = [await createUser({ password: null }), await createUser({ password: null })];
  const aliceBrowser = await signInAs(alice);
  const bobBrowser = await signInAs(bob);

  const read = async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    const jar = await nextHeaders.cookies();
    const requestHeaders = await nextHeaders.headers();
    return { token: jar.get(SESSION_COOKIE)?.value, ip: requestHeaders.get("x-forwarded-for") };
  };

  const [a, b] = await Promise.all([
    runAs(aliceBrowser, read, { headers: { "x-forwarded-for": "203.0.113.1" } }),
    runAs(bobBrowser, read, { headers: { "x-forwarded-for": "203.0.113.2" } }),
  ]);
  assert.deepEqual(a, { token: aliceBrowser.session.token, ip: "203.0.113.1" });
  assert.deepEqual(b, { token: bobBrowser.session.token, ip: "203.0.113.2" });
  assert.equal(cookieJar.get(SESSION_COOKIE), null, "neither leaked into the default request");
});

test("cookies() behaves like Next's: set with options, delete by name or object, read-only in a component", async () => {
  const browser = newBrowser({ cookies: { keep: "1", [SESSION_COOKIE]: "x" } });

  await runAs(browser, async () => {
    const jar = await nextHeaders.cookies();
    jar.set("fh_cart", "abc", { httpOnly: true, path: "/" });
    jar.set({ name: "flash", value: "saved", maxAge: 60 });
    jar.delete({ name: SESSION_COOKIE, path: "/" });
    jar.set("keep", "", { expires: new Date(0) });
  });
  assert.equal(browser.cookie("fh_cart"), "abc");
  assert.equal(browser.cookieRecord("fh_cart").httpOnly, true);
  assert.equal(browser.cookie("flash"), "saved");
  assert.equal(browser.cookie(SESSION_COOKIE), null, "delete({ name }) removes it, as session.ts calls it");
  assert.equal(browser.cookie("keep"), null, "a cookie set already expired is dropped");

  await assert.rejects(
    runAs(browser, async () => (await nextHeaders.cookies()).set("x", "y"), { mode: "component" }),
    /only be modified in a Server Action or Route Handler/,
  );
  assert.equal(
    await runAs(browser, async () => (await nextHeaders.cookies()).get("fh_cart")?.value, { mode: "component" }),
    "abc",
    "reading is fine in a component",
  );
});

test("redirect, notFound and revalidatePath are observable", async () => {
  const redirected = await outcome(() => nextNavigation.redirect("/account?closed=1"));
  assert.deepEqual(redirected, { value: undefined, redirect: "/account?closed=1", status: null });

  const missing = await outcome(async () => nextNavigation.notFound());
  assert.equal(missing.status, 404);

  const fine = await outcome(async () => 42);
  assert.deepEqual(fine, { value: 42, redirect: null, status: null });

  await assert.rejects(outcome(() => Promise.reject(new Error("a real crash"))), /a real crash/);

  const { revalidatePath } = await import("next/cache");
  revalidatePath("/admin/orders");
  assert.deepEqual(revalidated.at(-1), { path: "/admin/orders", type: null });
  resetRequestState();
  assert.equal(revalidated.length, 0);
});

test("after() runs when a runAs request finishes, and on flushAfter() outside one", async () => {
  const ran = [];
  const value = await runAs(null, async () => {
    nextServer.after(() => ran.push("after"));
    ran.push("body");
    return "done";
  });
  assert.equal(value, "done");
  assert.deepEqual(ran, ["body", "after"]);

  nextServer.after(async () => ran.push("default"));
  assert.deepEqual(ran, ["body", "after"], "queued, not run yet");
  await flushAfter();
  assert.deepEqual(ran, ["body", "after", "default"]);

  // A redirect still runs after(), as Next does once the response is sent.
  const withRedirect = await outcome(() =>
    withRequest(new TestRequest(newBrowser()), async () => {
      nextServer.after(() => ran.push("after redirect"));
      nextNavigation.redirect("/done");
    }),
  );
  assert.equal(withRedirect.redirect, "/done");
  assert.equal(ran.at(-1), "after redirect");
});

test("outside any request, cookies(), headers() and after() throw as Next's do", async () => {
  await outsideRequest(async () => {
    await assert.rejects(nextHeaders.cookies(), /`cookies` was called outside a request scope/);
    await assert.rejects(nextHeaders.headers(), /`headers` was called outside a request scope/);
    assert.throws(() => nextServer.after(() => {}), /`after` was called outside a request scope/);
  });
  assert.equal((await nextHeaders.cookies()).size, 0, "the default request is back afterwards");
});

test("next/server keeps the real NextResponse", async () => {
  const response = nextServer.NextResponse.json({ ok: true }, { status: 201 });
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { ok: true });
});

/* ────────────────────────────────────────────────────────────────────────────
   The transaction guard
   ──────────────────────────────────────────────────────────────────────────*/

test("using the global db inside a transaction fails fast instead of hanging", async () => {
  const user = await createUser({ password: null });

  await assert.rejects(
    db.transaction(async (tx) => {
      await tx.update(users).set({ name: "Renamed" }).where(eq(users.id, user.id));
      await db.select().from(users); // the bug: `db`, not `tx`
    }),
    TransactionMisuseError,
  );
  assert.equal((await rowOf(users, user.id)).name, user.name, "the transaction rolled back");

  // Recorded as well as thrown, so a broad catch in app code cannot hide it.
  assert.throws(() => assertNoTransactionMisuse(), TransactionMisuseError);
  assert.doesNotThrow(() => assertNoTransactionMisuse(), "the record is cleared once reported");
});

test("tx inside a transaction is fine, and outside queries wait their turn", async () => {
  const user = await createUser({ password: null });
  const order = [];

  const writing = db.transaction(async (tx) => {
    await tx.update(users).set({ name: "In transaction" }).where(eq(users.id, user.id));
    order.push("tx wrote");
    await new Promise((resolve) => setTimeout(resolve, 30));
    const [row] = await tx.select().from(users).where(eq(users.id, user.id));
    order.push(`tx read ${row.name}`);
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const reading = db
    .select()
    .from(users)
    .where(and(eq(users.id, user.id)))
    .then(([row]) => order.push(`outside read ${row.name}`));

  await Promise.all([writing, reading]);
  assert.deepEqual(order, ["tx wrote", "tx read In transaction", "outside read In transaction"]);
});

/* ────────────────────────────────────────────────────────────────────────────
   Small tools, and the contract with the app
   ──────────────────────────────────────────────────────────────────────────*/

test("withEnv and withFrozenTime restore what they changed", async () => {
  process.env.HARNESS_PROBE = "before";
  await withEnv({ HARNESS_PROBE: undefined, HARNESS_OTHER: "set" }, async () => {
    assert.equal(process.env.HARNESS_PROBE, undefined);
    assert.equal(process.env.HARNESS_OTHER, "set");
  });
  assert.equal(process.env.HARNESS_PROBE, "before");
  assert.equal(Object.hasOwn(process.env, "HARNESS_OTHER"), false);
  delete process.env.HARNESS_PROBE;

  await assert.rejects(
    withFrozenTime(1_000, () => {
      assert.equal(Date.now(), 1_000);
      throw new Error("inside");
    }),
    /inside/,
  );
  assert.ok(Date.now() > 1_000, "the clock is back after a throw");
});

test("the suite ignores the shell's configuration, however hostile", () => {
  /* A fresh process, because setup.mjs scrubs once, on import. The shell it
     inherits is the worst plausible one: a Docker image's NODE_ENV, a loaded
     production .env, real mail and POS credentials, and DEMO_MODE, which the
     DATABASE_URL deletion would otherwise turn into isDemo() === true. */
  const hostile = {
    NODE_ENV: "production",
    APP_ENV: "production",
    VERCEL: "1",
    VERCEL_ENV: "production",
    DEMO_MODE: "1",
    DATABASE_URL: "postgres://prod@db.example.com/postgres",
    DATABASE_URL_DIRECT: "postgres://prod@db.example.com/postgres",
    EMAIL_PROVIDER: "ses",
    SES_REGION: "ca-central-1",
    SES_ACCESS_KEY_ID: "AKIAREAL",
    SES_SECRET_ACCESS_KEY: "real",
    POSTMARK_SERVER_TOKEN: "real",
    KAISSA_STOREFRONT_URL: "https://pos.example.com/functions/v1/storefront-api",
    KAISSA_STOREFRONT_KEY: "real",
    SALES_MODE: "kaissa",
    PAYMENT_MODE: "card",
    SHOP_TAX_RATE: "0.05",
    SITE_ORIGIN: "https://shop.example.com",
    APP_ENCRYPTION_KEY: "real",
  };
  /* Both ways a test process starts: the full setup, and the loader-only entry
     the email, promotions and Kaissa-client tests use. */
  for (const entry of ["../setup.mjs", "../../lib/promotions/__tests__/ts-loader.mjs"]) {
    const probe = `
      await import(${JSON.stringify(new URL(entry, import.meta.url).href)});
      const s = await import("@/lib/platform/settings");
      const { emailProvider } = await import("@/lib/email/providers");
      const left = Object.keys(process.env).filter((k) => ${JSON.stringify(Object.keys(hostile))}.includes(k) && k !== "NODE_ENV");
      console.log(JSON.stringify({
        NODE_ENV: process.env.NODE_ENV,
        appEnvironment: s.appEnvironment(),
        isProduction: s.isProduction(),
        isDemo: s.isDemo(),
        salesMode: s.salesMode(),
        paymentMode: s.paymentMode(),
        emailProvider: emailProvider()?.name ?? null,
        left,
      }));`;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
      cwd: REPO,
      env: { ...process.env, ...hostile },
      encoding: "utf8",
    });
    assert.equal(run.status, 0, `${entry}: ${run.stderr}`);
    const seen = JSON.parse(run.stdout.trim().split("\n").at(-1));
    assert.deepEqual(seen.left, [], `${entry}: every application setting from the shell is removed`);
    assert.equal(seen.NODE_ENV, "test", entry);
    assert.equal(seen.appEnvironment, "test", entry);
    assert.equal(seen.isProduction, false, entry);
    assert.equal(seen.isDemo, false, entry);
    assert.equal(seen.salesMode, "demo", `${entry}: with nothing configured, a non-production run infers demo`);
    assert.equal(seen.paymentMode, "pay_in_store", entry);
    assert.equal(seen.emailProvider, "log", `${entry}: mail is printed, never sent`);
  }
});

test("every setting the app reads is on the scrub list", () => {
  /* Keeps SCRUBBED_ENV_* in step with the code: a new process.env read that
     the list does not cover fails here, naming the variable. */
  const allowed = new Set(["NODE_ENV"]); // forced to "test" rather than removed
  const covered = (name) =>
    allowed.has(name) || SCRUBBED_ENV_NAMES.includes(name) || SCRUBBED_ENV_PREFIXES.some((p) => name.startsWith(p));
  const read = new Set();
  const patterns = [
    /process\.env\.([A-Z][A-Z0-9_]*)/g,
    /process\.env\[\s*["'`]([A-Z][A-Z0-9_]*)["'`]\s*\]/g,
    /\b(?:env|read|readInt|readFloat)\(\s*["']([A-Z][A-Z0-9_]*)["']/g,
  ];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "__tests__" || name === "test" || name.startsWith(".")) continue;
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx|mjs|js)$/.test(name)) {
        const source = readFileSync(full, "utf8");
        for (const re of patterns) for (const m of source.matchAll(re)) read.add(m[1]);
      }
    }
  };
  walk(path.join(REPO, "src"));
  for (const line of readFileSync(path.join(REPO, ".env.example"), "utf8").split(/\r?\n/)) {
    const m = /^#?\s*([A-Z][A-Z0-9_]*)=/.exec(line);
    if (m) read.add(m[1]);
  }
  assert.ok(read.has("SALES_MODE") && read.has("EMAIL_PROVIDER"), "the scan finds the app's settings");
  const missed = [...read].filter((name) => !covered(name)).sort();
  assert.deepEqual(missed, [], "add these to SCRUBBED_ENV_NAMES or SCRUBBED_ENV_PREFIXES in src/test/setup.mjs");
});

test("the cookie names the harness sets are the ones the app reads", () => {
  const cart = readFileSync(path.join(REPO, "src/components/shop/cart.ts"), "utf8");
  assert.match(sessionSource, new RegExp(`SESSION_COOKIE = "${SESSION_COOKIE}"`));
  assert.match(cart, new RegExp(`CART_COOKIE = "${CART_COOKIE}"`));
});

test("no test code still reaches for SQLite", () => {
  const offenders = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.m?[jt]s$/.test(name) && (full.includes(`${path.sep}__tests__${path.sep}`) || full.includes(`${path.sep}src${path.sep}test${path.sep}`))) {
        if (full === fileURLToPath(import.meta.url)) continue;
        const source = readFileSync(full, "utf8");
        if (/better-sqlite3|applySchema|sqlite\.(exec|close|prepare)|DATABASE_PATH/.test(source)) offenders.push(path.relative(REPO, full));
      }
    }
  };
  walk(path.join(REPO, "src"));
  assert.deepEqual(offenders, [], "test code must run on the Postgres harness (src/test)");
});
