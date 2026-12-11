/**
 * Two-step sign-in (src/lib/auth/totp.ts, mfa-actions.ts, the session gate).
 *
 * The algorithm is checked against RFC 6238 Appendix B's own vectors, in all
 * three hash functions; the rest runs against the migrated in-memory Postgres
 * and drives the real actions: a code works once, a replay in the same 30
 * seconds is refused, a recovery code works once, a blob copied to another
 * user or read with another key opens nothing, and an owner without a factor
 * cannot reach /admin.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import "../../../test/setup.mjs";
import {
  createUser,
  newBrowser,
  outcome,
  rowOf,
  runAs,
  SESSION_COOKIE,
  setupTestDatabase,
  signInAs,
  withEnv,
} from "../../../test/index.mjs";
import { EMPTY, form, TEST_ENCRYPTION_KEY } from "./helpers.mjs";

setupTestDatabase();

process.env.APP_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;

const { eq } = await import("drizzle-orm");
const { db, users, sessions, emailOutbox } = await import("@/db");
const totp = await import("@/lib/auth/totp");
const { verifyTwoFactorAction, confirmEnrolmentAction } = await import("@/lib/auth/mfa-actions");
const { getSession, getPendingSession, requireRole, twoFactorWaivedForCurrentUser } = await import("@/lib/auth/session");
const { loginAction } = await import("@/lib/auth/actions");

const {
  base32Decode,
  base32Encode,
  confirmTotpEnrolment,
  markTotpEnrolled,
  matchTotp,
  openTotpState,
  parseEncryptionKey,
  sealTotpState,
  startTotpEnrolment,
  timeStep,
  totpCode,
  verifySecondFactor,
} = totp;

/* ────────────────────────────────────────────────────────────────────────────
   RFC 6238 Appendix B
   ──────────────────────────────────────────────────────────────────────────*/

const SEEDS = {
  sha1: Buffer.from("12345678901234567890"),
  sha256: Buffer.from("12345678901234567890123456789012"),
  sha512: Buffer.from("1234567890123456789012345678901234567890123456789012345678901234"),
};

const VECTORS = [
  [59, "94287082", "46119246", "90693936"],
  [1111111109, "07081804", "68084774", "25091201"],
  [1111111111, "14050471", "67062674", "99943326"],
  [1234567890, "89005924", "91819424", "93441116"],
  [2000000000, "69279037", "90698825", "38618901"],
  [20000000000, "65353130", "77737706", "47863826"],
];

test("RFC 6238 test vectors: SHA-1, SHA-256 and SHA-512, 8 digits", () => {
  for (const [seconds, sha1, sha256, sha512] of VECTORS) {
    const at = seconds * 1000;
    assert.equal(totpCode(SEEDS.sha1, at, { digits: 8, algorithm: "sha1" }), sha1, `sha1 @ ${seconds}`);
    assert.equal(totpCode(SEEDS.sha256, at, { digits: 8, algorithm: "sha256" }), sha256, `sha256 @ ${seconds}`);
    assert.equal(totpCode(SEEDS.sha512, at, { digits: 8, algorithm: "sha512" }), sha512, `sha512 @ ${seconds}`);
  }
});

test("RFC 4226 Appendix D HOTP values (the 6-digit truncation every app uses)", () => {
  const expected = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
  expected.forEach((code, counter) => assert.equal(totp.hotp(SEEDS.sha1, counter), code, `counter ${counter}`));
});

test("base32 round-trips and matches RFC 4648's examples", () => {
  assert.equal(base32Encode(Buffer.from("foobar")), "MZXW6YTBOI");
  assert.equal(base32Decode("MZXW6YTBOI").toString(), "foobar");
  assert.equal(base32Decode("mzxw 6ytb-oi======").toString(), "foobar", "tolerates case, spaces, dashes, padding");
  assert.equal(base32Decode("M1XW"), null, "1 is not base32");
  const random = Buffer.from(Array.from({ length: 20 }, (_, i) => (i * 37) & 255));
  assert.deepEqual(base32Decode(base32Encode(random)), random);
});

test("a code is accepted one step either side of now, not two, and never at or before the last used step", () => {
  const key = SEEDS.sha1;
  const now = 1_789_000_015_000;
  const step = timeStep(now);
  const at = (offset) => totp.hotp(key, step + offset);

  assert.equal(matchTotp(key, at(0), now, null), step);
  assert.equal(matchTotp(key, at(-1), now, null), step - 1);
  assert.equal(matchTotp(key, at(1), now, null), step + 1);
  assert.equal(matchTotp(key, at(-2), now, null), null);
  assert.equal(matchTotp(key, at(2), now, null), null);
  assert.equal(matchTotp(key, at(0), now, step), null, "the step already used is refused");
  assert.equal(matchTotp(key, at(-1), now, step), null, "an older step is refused too");
  assert.equal(matchTotp(key, "12345", now, null), null);
  assert.equal(matchTotp(key, "abcdef", now, null), null);
});

test("APP_ENCRYPTION_KEY: 64 hex or 32 bytes of base64, nothing else", () => {
  assert.equal(parseEncryptionKey(TEST_ENCRYPTION_KEY)?.length, 32);
  assert.equal(parseEncryptionKey(Buffer.alloc(32, 1).toString("base64"))?.length, 32);
  assert.equal(parseEncryptionKey(Buffer.alloc(32, 1).toString("base64url"))?.length, 32);
  assert.equal(parseEncryptionKey("abc"), null);
  assert.equal(parseEncryptionKey("5f".repeat(31)), null);
  assert.equal(parseEncryptionKey(Buffer.alloc(16, 1).toString("base64")), null);
  assert.equal(parseEncryptionKey(""), null);
});

test("the sealed secret opens only for the same user under the same key, and the plaintext is not in it", () => {
  const key = parseEncryptionKey(TEST_ENCRYPTION_KEY);
  const other = parseEncryptionKey("a1".repeat(32));
  const blob = sealTotpState({ secret: "JBSWY3DPEHPK3PXP", lastStep: 7 }, 42, key);
  assert.deepEqual(openTotpState(blob, 42, key), { secret: "JBSWY3DPEHPK3PXP", lastStep: 7 });
  assert.equal(openTotpState(blob, 43, key), null, "copied to another user");
  assert.equal(openTotpState(blob, 42, other), null, "another key");
  // One character of the ciphertext changed — always to a DIFFERENT character, so the test cannot pass by luck.
  const at = blob.length - 5;
  const flipped = blob[at] === "A" ? "B" : "A";
  assert.equal(openTotpState(blob.slice(0, at) + flipped + blob.slice(at + 1), 42, key), null, "tampered");
  assert.ok(!blob.includes("JBSWY3DPEHPK3PXP"));
});

/* ────────────────────────────────────────────────────────────────────────────
   Enrolment and sign-in, against the database
   ──────────────────────────────────────────────────────────────────────────*/

test("enrolment: reloading shows the same pending secret; a right code turns it on and returns ten recovery codes once", async () => {
  const owner = await createUser({ role: "owner", password: null });
  const first = await startTotpEnrolment(owner.id);
  const again = await startTotpEnrolment(owner.id);
  assert.equal(first.ok, true);
  assert.equal(again.secret, first.secret, "a reload does not strand an app set up from the first load");
  assert.match(first.uri, /^otpauth:\/\/totp\/.+\?secret=[A-Z2-7]+&issuer=.+&algorithm=SHA1&digits=6&period=30$/);

  const pendingRow = await rowOf(users, owner.id);
  assert.equal(pendingRow.totpEnabledAt, null, "not live until confirmed");
  assert.ok(!pendingRow.totpSecretEnc.includes(first.secret), "the secret is encrypted at rest");

  const key = base32Decode(first.secret);
  const now = Date.now();
  assert.deepEqual(await confirmTotpEnrolment(owner.id, "000000", now), { ok: false, reason: "bad_code" });
  const done = await confirmTotpEnrolment(owner.id, totpCode(key, now), now);
  assert.equal(done.ok, true);
  assert.equal(done.recoveryCodes.length, 10);
  assert.equal(new Set(done.recoveryCodes).size, 10);

  const live = await rowOf(users, owner.id);
  assert.equal(live.totpEnabledAt, now);
  const stored = JSON.parse(live.totpRecoveryHashes);
  assert.equal(stored.length, 10);
  for (const code of done.recoveryCodes) assert.ok(!live.totpRecoveryHashes.includes(code.replace(/-/g, "")));

  assert.deepEqual(await startTotpEnrolment(owner.id), { ok: false, reason: "already_enabled" });
});

test("enrolment is refused outright without APP_ENCRYPTION_KEY", async () => {
  const staff = await createUser({ role: "staff", password: null });
  await withEnv({ APP_ENCRYPTION_KEY: undefined }, async () => {
    assert.deepEqual(await startTotpEnrolment(staff.id), { ok: false, reason: "no_key" });
    assert.match(totp.twoFactorProblem(), /APP_ENCRYPTION_KEY is not set/);
  });
  const row = await rowOf(users, staff.id);
  assert.equal(row.totpSecretEnc, null, "nothing stored in the clear, or at all");
});

test("a code works once: the same code again in the same 30 seconds is refused", async () => {
  const staff = await createUser({ role: "staff", password: null });
  const { secret } = await markTotpEnrolled(staff.id);
  const now = 1_789_000_010_000;
  const code = totpCode(base32Decode(secret), now);

  assert.equal((await verifySecondFactor(staff.id, code, now)).ok, true);
  assert.deepEqual(await verifySecondFactor(staff.id, code, now + 5_000), { ok: false, reason: "bad_code" });
  const next = totpCode(base32Decode(secret), now + 30_000);
  assert.equal((await verifySecondFactor(staff.id, next, now + 30_000)).ok, true, "the next step's code works");
});

test("two simultaneous submissions of one code: exactly one wins", async () => {
  const staff = await createUser({ role: "staff", password: null });
  const { secret } = await markTotpEnrolled(staff.id);
  const now = Date.now();
  const code = totpCode(base32Decode(secret), now);
  const results = await Promise.all([1, 2, 3, 4].map(() => verifySecondFactor(staff.id, code, now)));
  assert.equal(results.filter((result) => result.ok).length, 1);
});

test("a recovery code works once, in any case and with or without dashes", async () => {
  const owner = await createUser({ role: "owner", password: null });
  const { recoveryCodes } = await markTotpEnrolled(owner.id);
  const typed = recoveryCodes[3].toLowerCase().replace(/-/g, " ");
  const used = await verifySecondFactor(owner.id, typed);
  assert.deepEqual(used, { ok: true, method: "recovery", recoveryCodesLeft: 9 });
  assert.deepEqual(await verifySecondFactor(owner.id, recoveryCodes[3]), { ok: false, reason: "bad_code" });
  assert.equal(await totp.recoveryCodesLeft(owner.id), 9);
});

/* ────────────────────────────────────────────────────────────────────────────
   The whole sign-in, through the actions
   ──────────────────────────────────────────────────────────────────────────*/

test("owner sign-in: password -> pending session (not signed in) -> code -> a NEW full session", async () => {
  const owner = await createUser({ role: "owner" });
  const { secret } = await markTotpEnrolled(owner.id);
  const browser = newBrowser();

  const login = await runAs(browser, () =>
    outcome(() => loginAction(EMPTY, form({ email: owner.email, password: owner.password, next: "/admin/orders" }))),
  );
  assert.equal(login.redirect, "/login/verify?next=%2Fadmin%2Forders");
  const pendingToken = browser.cookie(SESSION_COOKIE);

  assert.equal(await runAs(browser, () => getSession()), null, "a password alone is not a signed-in owner");
  const gate = await runAs(browser, () => outcome(() => requireRole("owner")), {
    headers: { "x-fh-pathname": "/admin" },
  });
  assert.equal(gate.redirect, "/login/verify?next=%2Fadmin", "admin pages send a pending session to the code step");
  assert.equal((await runAs(browser, () => getPendingSession()))?.user.id, owner.id);

  const wrong = await runAs(browser, () => verifyTwoFactorAction(EMPTY, form({ code: "000000" })));
  assert.ok(wrong.fieldErrors.code);

  const right = await runAs(browser, () =>
    outcome(() => verifyTwoFactorAction(EMPTY, form({ code: totpCode(base32Decode(secret), Date.now()), next: "/admin/orders" }))),
  );
  assert.equal(right.redirect, "/admin/orders");
  assert.notEqual(browser.cookie(SESSION_COOKIE), pendingToken, "the session token is re-minted after the second factor");
  assert.equal((await runAs(browser, () => getSession()))?.id, owner.id);

  const all = await db.select().from(sessions).where(eq(sessions.userId, owner.id));
  assert.equal(all.length, 1, "the pending session is gone");
  assert.equal(all[0].mfaPending, false);
  assert.ok(all[0].expiresAt - Date.now() <= 12 * 3_600_000 + 1_000, "an admin session lasts a working day, not 30 days");
});

test("too many wrong codes are throttled per account", async () => {
  const staff = await createUser({ role: "staff", password: null });
  await markTotpEnrolled(staff.id);
  const browser = await signInAs(staff, { mfaPending: true });
  let last;
  for (let n = 0; n < 11; n += 1) last = await runAs(browser, () => verifyTwoFactorAction(EMPTY, form({ code: "000000" })));
  assert.match(last.formError ?? "", /Too many codes/);
});

test("the fifth wrong code in a day after a correct password tells the shop, once", async () => {
  await withEnv({ SHOP_NOTIFY_EMAIL: "alerts@example.test" }, async () => {
    const staff = await createUser({ role: "staff", password: null, email: "tech.one@example.test" });
    const { secret } = await markTotpEnrolled(staff.id);
    const browser = await signInAs(staff, { mfaPending: true });
    const alerts = async () => (await db.select().from(emailOutbox)).filter((row) => row.kind === "integration_alert");

    for (let n = 0; n < 4; n += 1) await runAs(browser, () => verifyTwoFactorAction(EMPTY, form({ code: "000000" })));
    assert.equal((await alerts()).length, 0, "four fumbles are not an incident");
    await runAs(browser, () => verifyTwoFactorAction(EMPTY, form({ code: "000000" })));
    const [alert] = await alerts();
    assert.equal(alert?.toAddress, "alerts@example.test");
    assert.match(alert.subject, /wrong sign-in codes on a staff login/);
    assert.match(alert.bodyText, /tech\.one@example\.test/);
    assert.ok(!alert.bodyText.includes(secret), "no credential in it");

    for (let n = 0; n < 3; n += 1) await runAs(browser, () => verifyTwoFactorAction(EMPTY, form({ code: "000000" })));
    assert.equal((await alerts()).length, 1, "one email per window, not one per guess");
  });
});

test("an owner with no authenticator is sent to enrol before /admin, and a first sign-in goes to enrolment", async () => {
  const owner = await createUser({ role: "owner" });

  // Already holding a full session (e.g. from before enforcement): requireRole sends it to enrol.
  const full = await runAs(owner, () => outcome(() => requireRole("owner", "staff")), {
    headers: { "x-fh-pathname": "/admin" },
  });
  assert.equal(full.redirect, "/login/two-factor?next=%2Fadmin");

  const browser = newBrowser();
  const login = await runAs(browser, () => outcome(() => loginAction(EMPTY, form({ email: owner.email, password: owner.password }))));
  assert.equal(login.redirect, "/login/two-factor");

  const started = await startTotpEnrolment(owner.id);
  const code = totpCode(base32Decode(started.secret), Date.now());
  const done = await runAs(browser, () => confirmEnrolmentAction({ formError: null, fieldErrors: {}, recoveryCodes: null }, form({ code })));
  assert.equal(done.recoveryCodes?.length, 10);
  const admitted = await runAs(browser, () => outcome(() => requireRole("owner")));
  assert.equal(admitted.value?.id, owner.id, "enrolled and promoted: /admin opens");
});

test("the fixture contract: totpEnabledAt alone opens the /admin gate; DEMO_MODE waives it; production does not", async () => {
  const staff = await createUser({ role: "staff", password: null, totpEnabledAt: Date.now() });
  const ok = await runAs(staff, () => outcome(() => requireRole("staff")));
  assert.equal(ok.value?.id, staff.id);

  const bare = await createUser({ role: "staff", password: null });
  await withEnv({ DEMO_MODE: "1", DATABASE_URL: undefined }, async () => {
    const demo = await runAs(bare, () => outcome(() => requireRole("staff")));
    assert.equal(demo.value?.id, bare.id, "the hosted demo lets its seeded staff in");
    assert.equal(await runAs(bare, () => twoFactorWaivedForCurrentUser()), true, "and the admin shell is told to say so");
    assert.equal(await runAs(staff, () => twoFactorWaivedForCurrentUser()), false, "an enrolled admin is not waived");
  });
  assert.equal(await runAs(bare, () => twoFactorWaivedForCurrentUser()), false, "never outside the demo");
  await withEnv({ DEMO_MODE: "1", DATABASE_URL: "postgres://x" }, async () => {
    const real = await runAs(bare, () => outcome(() => requireRole("staff")));
    assert.match(real.redirect ?? "", /^\/login\/two-factor/, "DEMO_MODE with a real database is not the demo");
  });
});

test("an expired pending session cannot be promoted", async () => {
  const staff = await createUser({ role: "staff", password: null });
  const { secret } = await markTotpEnrolled(staff.id);
  const pending = await signInAs(staff, { mfaPending: true, expiresAt: Date.now() - 1 });
  const late = await runAs(pending, () =>
    outcome(() => verifyTwoFactorAction(EMPTY, form({ code: totpCode(base32Decode(secret), Date.now()) }))),
  );
  assert.equal(late.redirect, "/login");
  assert.equal((await db.select().from(sessions).where(eq(sessions.userId, staff.id))).length, 0, "deleted on sight");
});
