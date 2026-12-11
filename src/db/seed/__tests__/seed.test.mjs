/**
 * The seed, its local-only wall, and the owner bootstrap, against a real
 * (in-memory) Postgres built from the same migrations Supabase runs.
 *
 *   node --test src/db/seed/__tests__/seed.test.mjs
 */

import "../../../test/isolate-env.mjs";
import "../../../../scripts/lib/register-ts.mjs";

import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

const { sql } = await import("drizzle-orm");
const { seed, SEEDED_TABLES, DEMO_PASSWORD, privilegedPasswordFromEnvironment } = await import("@/db/seed");
const { assertLocalDatabase, assertNotHosted, driverHosts, nonLocalDatabaseReason, LocalOnlyError } = await import(
  "@/db/seed/guard"
);
const { migratedPglite, appObjects } = await import("@/db/seed/scripts");
const { createOrReactivateOwner, OwnerRefusal } = await import("@/db/seed/owner");
const { verifyPassword } = await import("@/lib/auth/password");
const { isOrderReference } = await import("@/lib/platform/references");

const quiet = () => {};

async function all(db, text) {
  const result = await db.execute(sql.raw(text));
  return result.rows ?? result;
}

async function dump(db) {
  const out = {};
  for (const table of SEEDED_TABLES) out[table] = await all(db, `select * from ${table} order by id`);
  return out;
}

describe("the local-only wall", () => {
  const local = [
    "postgres://postgres:postgres@localhost:5432/postgres",
    "postgresql://u:p@127.0.0.1:55432/app",
    "postgres://u:p@db:5432/app",
    "postgres://u:p@LOCALHOST/app",
    "postgres://u:p@localhost:5432,127.0.0.1:5433/app",
    "postgres://u:p%40ss%23word@localhost:5432/app",
    "postgres://localhost/app",
  ];
  const remote = [
    "postgres://postgres.abc:pw@aws-0-ca-central-1.pooler.supabase.com:6543/postgres",
    "postgres://u:p@db.abcdefgh.supabase.co:5432/postgres",
    // failover list: postgres-js would try the second host
    "postgres://u:p@localhost:5432,db.abcdefgh.supabase.co:5432/postgres",
    // the same list with the comma percent-encoded (postgres-js decodes it)
    "postgres://u:p@localhost%2Cdb.abcdefgh.supabase.co/postgres",
    // a raw "@" in the password makes postgres-js and URL disagree on the host list
    "postgres://u:p@evil.example.com,x@localhost:5432/postgres",
    // "#" starts a fragment: postgres-js dials the host BEFORE it (review finding)
    "postgres://evil.example.com#@localhost/",
    "postgres://db.abcdefgh.supabase.co:5432#@localhost",
    "postgres://#@localhost",
    // a raw "/" or "?" in the password moves the real host out of the authority
    "postgres://u:pa/ss@db.abcdefgh.supabase.co/postgres",
    "postgres://u:pa?ss@db.abcdefgh.supabase.co/postgres",
    // no host: postgres-js falls back to PGHOST
    "postgres:///postgres",
    "postgres://u:p@/postgres",
    // postgres-js 3.4 resolves a bracketed IPv6 literal to the host "["
    "postgres://u:p@[::1]:5432/app",
    "postgres://u:p@localhost.evil.com/postgres",
    "postgres://u:p@%2Ftmp/app",
    "postgres://u:p@local host/app",
    "mysql://u:p@localhost/app",
    "not a url",
  ];

  test("accepts this machine and the docker-compose service", () => {
    for (const url of local) assert.equal(nonLocalDatabaseReason(url, {}), null, url);
  });

  test("refuses everything else, with no override", () => {
    for (const url of remote) assert.notEqual(nonLocalDatabaseReason(url, {}), null, url);
    process.env.ALLOW_SEED = "1";
    try {
      assert.throws(() => assertLocalDatabase(remote[0], "db:reset"), LocalOnlyError);
    } finally {
      delete process.env.ALLOW_SEED;
    }
  });

  test("every URL it accepts is one postgres-js dials locally, even with a hostile PGHOST", () => {
    const hostile = { PGHOST: "attacker.example.net", PGUSER: "postgres", PGPASSWORD: "x" };
    const saved = { ...process.env };
    Object.assign(process.env, hostile);
    try {
      for (const url of [...local, ...remote]) {
        if (nonLocalDatabaseReason(url, {}) !== null) continue;
        const driver = driverHosts(url);
        assert.ok(driver, url);
        for (const host of driver.hosts) assert.ok(["localhost", "127.0.0.1", "db"].includes(host.toLowerCase()), `${url} -> ${host}`);
      }
      // and the "#@localhost" forms really would have reached the remote host
      assert.deepEqual(driverHosts("postgres://evil.example.com#@localhost/").hosts, ["evil.example.com"]);
      assert.deepEqual(driverHosts("postgres://#@localhost").hosts, ["attacker.example.net"]);
    } finally {
      for (const key of Object.keys(hostile)) {
        if (key in saved) process.env[key] = saved[key];
        else delete process.env[key];
      }
    }
  });

  test("refuses a local URL when PGHOST points elsewhere", () => {
    assert.notEqual(nonLocalDatabaseReason(local[0], { PGHOST: "db.abcdefgh.supabase.co" }), null);
    assert.equal(nonLocalDatabaseReason(local[0], { PGHOST: "localhost" }), null);
  });

  test("the refusal names the host and never any part of the password", () => {
    const cases = [
      ["postgres://u:s3cret-pw@db.abcdefgh.supabase.co:5432/postgres", "s3cret"],
      // the review's case: a %40 in the password (Supabase's documented encoding)
      ["postgres://postgres.abcdefgh:Tr0ub4dor%40Horse-Battery@aws-0-ca-central-1.pooler.supabase.com:6543/postgres", "Horse"],
      ["postgres://postgres:Tr0ub4dor@Horse-Battery@db.abcdefgh.supabase.co:5432/postgres", "Horse"],
      ["postgres://u:pa/Horse-Battery@db.abcdefgh.supabase.co/postgres", "Horse"],
      ["postgres://u:Tr0ub4dor%23Horse@db.abcdefgh.supabase.co/postgres", "Horse"],
      ["postgres://u:Tr0ub4dor#Horse@localhost/postgres", "Horse"],
      ["postgres://u:Horse-Battery@%2Ftmp/app", "Horse"],
    ];
    for (const [url, secret] of cases) {
      let message = "";
      try {
        assertLocalDatabase(url, "db:reset");
      } catch (error) {
        message = error.message;
      }
      assert.ok(message, `refused: ${url}`);
      assert.doesNotMatch(message, new RegExp(secret, "i"), url);
      assert.doesNotMatch(message, /Tr0ub4dor|s3cret/, url);
    }
    assert.match(nonLocalDatabaseReason(cases[0][0], {}), /db\.abcdefgh\.supabase\.co/);
    assert.match(nonLocalDatabaseReason(cases[1][0], {}), /^DATABASE_URL points at aws-0-ca-central-1\.pooler\.supabase\.com, which/);
  });

  test("refuses even a local database on hosted infrastructure", () => {
    process.env.VERCEL = "1";
    try {
      assert.throws(() => assertLocalDatabase(local[0], "db:seed"), LocalOnlyError);
      assert.throws(() => assertNotHosted("db:reset"), LocalOnlyError);
    } finally {
      delete process.env.VERCEL;
    }
    assert.doesNotThrow(() => assertNotHosted("db:reset"));
  });
});

describe("privileged demo passwords", () => {
  test("a developer machine gets the demo password", () => {
    assert.deepEqual(privilegedPasswordFromEnvironment({}).password, DEMO_PASSWORD);
  });

  test("a hosted build without DEMO_ADMIN_PASSWORD disables owner and staff sign-in", () => {
    const decided = privilegedPasswordFromEnvironment({ VERCEL: "1" });
    assert.equal(decided.password, null);
    assert.equal(decided.logins, "disabled");
    assert.ok(decided.warning);
  });

  test("a hosted build refuses the published password as DEMO_ADMIN_PASSWORD", () => {
    assert.throws(() => privilegedPasswordFromEnvironment({ VERCEL: "1", DEMO_ADMIN_PASSWORD: DEMO_PASSWORD }));
  });

  test("a short DEMO_ADMIN_PASSWORD is refused anywhere", () => {
    assert.throws(() => privilegedPasswordFromEnvironment({ DEMO_ADMIN_PASSWORD: "short" }));
  });
});

describe("the seed", () => {
  let first;
  let firstDump;

  before(async () => {
    first = await migratedPglite();
    // Hosted-build behaviour: owner and staff get an unusable password.
    await seed(first.db, { log: quiet, privilegedPassword: null });
    firstDump = await dump(first.db);
  });

  after(async () => {
    await first?.close();
  });

  test("is deterministic: a second seed into a fresh database is identical row for row", async () => {
    const second = await migratedPglite();
    try {
      await seed(second.db, { log: quiet, privilegedPassword: null });
      const secondDump = await dump(second.db);
      for (const table of SEEDED_TABLES) {
        // Salts are random by design, so hashes differ; everything else must not.
        const strip = (rows) =>
          rows.map((row) => {
            const rest = { ...row };
            delete rest.password_hash;
            delete rest.password_salt;
            return rest;
          });
        assert.deepEqual(strip(secondDump[table]), strip(firstDump[table]), table);
      }
    } finally {
      await second.close();
    }
  });

  test("produces the demo shop's shape", () => {
    assert.equal(firstDump.orders.length, 40);
    assert.equal(firstDump.products.length, 168);
    assert.equal(firstDump.users.length, 13);
    assert.equal(firstDump.storage_contracts.length, 12);
    assert.equal(firstDump.appointments.length, 15);
  });

  test("refuses a database that is not empty", async () => {
    await assert.rejects(() => seed(first.db, { log: quiet, privilegedPassword: null }), /not empty/);
  });

  test("order references are the real format, unique, and not the old FT-2026-1000 kind", () => {
    const references = firstDump.orders.map((o) => o.reference);
    assert.ok(references.every(isOrderReference), references.join(" "));
    assert.equal(new Set(references).size, references.length);
  });

  test("payment status agrees with the work status, and every refund is on the books", () => {
    const expected = {
      pending: "unpaid",
      cancelled: "unpaid",
      refunded: "refunded",
      paid: "paid",
      scheduled: "paid",
      in_service: "paid",
      fulfilled: "paid",
    };
    for (const order of firstDump.orders) {
      assert.equal(order.payment_status, expected[order.status], `${order.reference} ${order.status}`);
      if (order.payment_status === "paid") assert.ok(order.paid_at, order.reference);
      const refunded = firstDump.refunds
        .filter((r) => r.order_id === order.id)
        .reduce((total, r) => total + r.amount_cents, 0);
      assert.equal(order.refunded_cents, refunded, order.reference);
      if (order.status === "refunded") assert.equal(order.refunded_cents, order.total_cents, order.reference);
    }
    assert.ok(firstDump.refunds.length > 0);
  });

  test("every marketing opt-in has its consent evidence", () => {
    const optedIn = firstDump.users.filter((u) => u.marketing_opt_in).map((u) => u.id);
    const evidenced = firstDump.consent_events
      .filter((e) => e.kind === "marketing_email" && e.action === "granted" && e.source === "import")
      .map((e) => e.user_id);
    assert.deepEqual(evidenced.sort(), optedIn.sort());
    assert.ok(firstDump.consent_events.every((e) => e.wording.includes("marketing-consent v1")));
  });

  test("booleans are booleans and seeded accounts are verified", () => {
    assert.ok(firstDump.products.every((p) => typeof p.active === "boolean" && typeof p.featured === "boolean"));
    assert.ok(firstDump.users.every((u) => typeof u.email_verified_at === "number"));
  });

  test("the reference sequences sit past every seeded appointment and storage number", async () => {
    const [row] = await all(
      first.db,
      `select (select last_value from appointment_reference_seq)::int as apt,
              (select last_value from storage_reference_seq)::int as stg`,
    );
    const highest = (rows) => Math.max(...rows.map((r) => Number(r.reference.split("-")[2])));
    assert.equal(row.apt, highest(firstDump.appointments));
    assert.equal(row.stg, highest(firstDump.storage_contracts));
  });

  test("owner and staff cannot sign in with the published password on a hosted-style seed", async () => {
    const privileged = firstDump.users.filter((u) => u.role !== "customer");
    assert.ok(privileged.length >= 2);
    for (const user of privileged) {
      const credential = { passwordHash: user.password_hash, passwordSalt: user.password_salt };
      assert.equal(await verifyPassword(DEMO_PASSWORD, credential), false, user.email);
    }
    const customer = firstDump.users.find((u) => u.role === "customer");
    assert.equal(
      await verifyPassword(DEMO_PASSWORD, { passwordHash: customer.password_hash, passwordSalt: customer.password_salt }),
      true,
    );
  });

  test("the drop list covers every table and sequence the migrations create", async () => {
    const { tables, sequences } = appObjects();
    const created = (await all(first.db, `select tablename from pg_tables where schemaname = 'public' order by 1`)).map(
      (r) => r.tablename,
    );
    const createdSequences = (
      await all(
        first.db,
        `select sequencename from pg_sequences where schemaname = 'public'
           and sequencename not like '%\\_id\\_seq' order by 1`,
      )
    ).map((r) => r.sequencename);
    assert.deepEqual(tables, created);
    assert.deepEqual(sequences, createdSequences);
  });
});

describe("the owner bootstrap", () => {
  let handle;
  before(async () => {
    handle = await migratedPglite();
  });
  after(async () => {
    await handle?.close();
  });

  const password = "Zq3-one-time-Pw7x";

  test("creates an owner with the one-time password and no second factor yet", async () => {
    const result = await createOrReactivateOwner(handle.db, {
      email: "  Owner@Example.CA ",
      name: "Shop Owner",
      password,
      force: false,
    });
    assert.equal(result.action, "created");
    const [user] = await all(handle.db, `select * from users where id = ${result.userId}`);
    assert.equal(user.email, "owner@example.ca");
    assert.equal(user.role, "owner");
    assert.equal(user.totp_enabled_at, null);
    assert.ok(await verifyPassword(password, { passwordHash: user.password_hash, passwordSalt: user.password_salt }));
    const audit = await all(handle.db, `select * from audit_log where entity_id = ${result.userId}`);
    assert.equal(audit.length, 1);
    assert.doesNotMatch(JSON.stringify(audit), new RegExp(password));
  });

  test("refuses a second owner without --force", async () => {
    await assert.rejects(
      () => createOrReactivateOwner(handle.db, { email: "second@example.ca", name: "Second", password, force: false }),
      OwnerRefusal,
    );
  });

  test("--force re-activates an existing account and signs it out everywhere", async () => {
    const [owner] = await all(handle.db, `select id from users where email = 'owner@example.ca'`);
    const now = Date.now();
    await handle.db.execute(
      sql`update users set role = 'staff', deleted_at = ${now}, totp_enabled_at = ${now} where id = ${owner.id}`,
    );
    await handle.db.execute(
      sql`insert into sessions (token_hash, user_id, expires_at) values ('h1', ${owner.id}, ${now + 86_400_000})`,
    );
    const result = await createOrReactivateOwner(handle.db, {
      email: "owner@example.ca",
      name: "Shop Owner",
      password: "another-one-time-pw",
      force: true,
    });
    assert.equal(result.action, "promoted");
    assert.equal(result.userId, owner.id);
    const [user] = await all(handle.db, `select * from users where id = ${owner.id}`);
    assert.equal(user.role, "owner");
    assert.equal(user.deleted_at, null);
    assert.equal(user.totp_enabled_at, null);
    assert.equal((await all(handle.db, `select id from sessions where user_id = ${owner.id}`)).length, 0);
  });

  test("rejects a malformed email before touching the database", async () => {
    await assert.rejects(
      () => createOrReactivateOwner(handle.db, { email: "not-an-email", name: "X", password, force: true }),
      OwnerRefusal,
    );
  });
});
