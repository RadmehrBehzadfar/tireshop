/**
 * The rack (P-029): counter intake, one set per shelf, moving a set, swap and
 * renew, status moves, and the swap reminder as a real queued email. Driven
 * as real requests from real sessions against the migrated schema.
 */

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import "../../../test/setup.mjs";
import {
  createUser,
  outcome,
  rowOf,
  rowsOf,
  runAs,
  seedProduct,
  seedStorageContract,
  seedVehicle,
  setupTestDatabase,
  signInAs,
  snapshotTables,
  withEnv,
} from "../../../test/index.mjs";

setupTestDatabase();

const { sql } = await import("drizzle-orm");
const { db, auditLog, consentEvents, emailOutbox, storageContracts, users, vehicles } = await import("@/db");
const actions = await import("@/lib/admin/storage-actions");
const {
  createStorageContract,
  findIntakeCustomers,
  logStorageReminderCall,
  reassignStorageBay,
  renewStorageContract,
  sendStorageReminder,
  updateStorageDetails,
  updateStorageStatus,
} = actions;
const { storageSeasonOptions } = await import("@/components/shop/scheduling");
const { recordConsent, SERVICE_REMINDER_WORDING_V1 } = await import("@/lib/compliance/consent");

const IDLE = { ok: false, message: null, error: null };
const FIELD_IDLE = { ok: false, errors: {}, message: null };
const LINKS = { APP_ENCRYPTION_KEY: "ab".repeat(32), SITE_ORIGIN: "https://shop.example.test" };
const DAY = 86_400_000;

function form(fields) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) data.append(key, String(value));
  }
  return data;
}

let owner;
let staff;
let customer;

beforeEach(async () => {
  const privileged = { totpEnabledAt: Date.now(), password: null };
  owner = await createUser({ role: "owner", ...privileged });
  staff = await createUser({ role: "staff", ...privileged });
  customer = await createUser({ password: null, name: "Priya Shah", email: "priya@example.test", phone: "905-555-0199" });
  // The catalogue's standard season storage fee: what counter intake defaults to (owner decision D1).
  await seedProduct({ kind: "service", sku: "SVC-STORAGE-SEASON", category: "storage", priceCents: 12_000 });
});

function intake(fields = {}) {
  const season = storageSeasonOptions()[0];
  return form({
    customerMode: "existing",
    customerId: customer.id,
    vehicleMode: "none",
    tireCount: "4",
    sizeCode: "225/65r17",
    tireDescription: "Winter set on steel wheels",
    treadDepths: "9, 9, 8.5, 8",
    season: season.key,
    status: "active",
    bay: "b-14-03",
    price: "120.00",
    ...fields,
  });
}

async function auditFor(entityId) {
  return db
    .select()
    .from(auditLog)
    .where(sql`${auditLog.entity} = 'storage_contract' and ${auditLog.entityId} = ${entityId}`);
}

/* ════════════════════════════════════════════════════════════════════════════ */

describe("who may touch the rack", () => {
  test("anonymous and customer callers are turned away by every storage action", async () => {
    const contract = await seedStorageContract({ userId: customer.id });
    const customerBrowser = await signInAs(customer);
    const before = await snapshotTables(["storage_contracts", "users", "email_outbox", "audit_log"]);
    const calls = [
      () => createStorageContract(FIELD_IDLE, intake()),
      () => updateStorageStatus(IDLE, form({ contractId: contract.id, status: "ready_for_swap" })),
      () => reassignStorageBay(IDLE, form({ contractId: contract.id, bay: "C-01-01" })),
      () => updateStorageDetails(IDLE, form({ contractId: contract.id, tireCount: "4" })),
      () => renewStorageContract(IDLE, form({ contractId: contract.id, tireCount: "4", price: "120.00" })),
      () => sendStorageReminder(IDLE, form({ contractId: contract.id })),
      () => logStorageReminderCall(IDLE, form({ contractId: contract.id })),
      () => findIntakeCustomers("pri"),
    ];
    for (const call of calls) {
      assert.ok((await outcome(() => runAs(null, call))).redirect, "anonymous is redirected");
      assert.ok((await outcome(() => runAs(customerBrowser, call))).redirect?.startsWith("/account"), "a customer is redirected");
    }
    assert.deepEqual(await snapshotTables(["storage_contracts", "users", "email_outbox", "audit_log"]), before);
  });

  test("the season fee is the owner's: staff cannot change it in an edit or a renewal", async () => {
    const contract = await seedStorageContract({ userId: customer.id, priceCents: 12_000 });
    const edit = await runAs(staff, () =>
      updateStorageDetails(IDLE, form({ contractId: contract.id, tireCount: "4", price: "1.00" })),
    );
    assert.equal(edit.ok, false);
    const renew = await runAs(staff, () =>
      renewStorageContract(IDLE, form({ contractId: contract.id, tireCount: "4", price: "1.00" })),
    );
    assert.equal(renew.ok, false);
    assert.equal((await rowOf(storageContracts, contract.id)).priceCents, 12_000);
    assert.equal((await rowsOf(storageContracts)).length, 1);
  });
});

describe("counter intake", () => {
  test("an existing customer's set goes on a shelf with tread depths, and the counter lands on the contract", async () => {
    const vehicle = await seedVehicle({ userId: customer.id });
    const result = await outcome(() =>
      runAs(staff, () => createStorageContract(FIELD_IDLE, intake({ vehicleMode: "existing", vehicleId: vehicle.id }))),
    );
    const [contract] = await rowsOf(storageContracts);
    assert.equal(result.redirect, `/admin/storage/${contract.id}?created=1`);
    assert.equal(contract.userId, customer.id);
    assert.equal(contract.vehicleId, vehicle.id);
    assert.equal(contract.bay, "B-14-03", "the rack code is normalised");
    assert.equal(contract.sizeCode, "225/65R17");
    assert.deepEqual(JSON.parse(contract.treadDepths), [9, 9, 8.5, 8]);
    assert.equal(contract.status, "active");
    assert.equal(contract.priceCents, 12_000);
    assert.match(contract.reference, /^STG-\d{4}-\d{4}$/);
    const [entry] = await auditFor(contract.id);
    assert.equal(entry.action, "create");
    assert.equal(entry.userId, staff.id);
  });

  test("a walk-in becomes a customer account with no usable password, and their reminder choice is evidence", async () => {
    const result = await outcome(() =>
      runAs(staff, () =>
        createStorageContract(
          FIELD_IDLE,
          intake({
            customerMode: "new",
            customerId: undefined,
            newName: "Walk In",
            newEmail: "Walk.In@Example.test",
            newPhone: "416-555-0101",
            reminders: "1",
            vehicleMode: "new",
            vehicleYear: "2019",
            vehicleMake: "Honda",
            vehicleModel: "CR-V",
            vehiclePlate: "abcd123",
          }),
        ),
      ),
    );
    assert.ok(result.redirect?.startsWith("/admin/storage/"));
    const [account] = await db.select().from(users).where(sql`lower(${users.email}) = 'walk.in@example.test'`);
    assert.equal(account.role, "customer");
    assert.equal(account.marketingOptIn, true, "the reminder flag follows the consent event");
    const events = await db.select().from(consentEvents).where(sql`${consentEvents.userId} = ${account.id}`);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "service_reminders");
    assert.equal(events[0].action, "granted");
    assert.equal(events[0].source, "staff");
    assert.equal(events[0].recordedBy, staff.id);
    assert.equal(events[0].wording, SERVICE_REMINDER_WORDING_V1);
    const [vehicle] = await db.select().from(vehicles).where(sql`${vehicles.userId} = ${account.id}`);
    assert.equal(vehicle.plate, "ABCD123");
  });

  test("a phone-only walk-in gets a placeholder address that is never mailed", async () => {
    await outcome(() =>
      runAs(staff, () =>
        createStorageContract(
          FIELD_IDLE,
          intake({ customerMode: "new", customerId: undefined, newName: "No Email", newPhone: "647-555-0000" }),
        ),
      ),
    );
    const [account] = await db.select().from(users).where(sql`${users.name} = 'No Email'`);
    assert.match(account.email, /@counter\.invalid$/);
    assert.equal((await rowsOf(consentEvents)).length, 0);
  });

  test("bad fields come back per field and write nothing", async () => {
    const before = await snapshotTables(["storage_contracts", "users", "vehicles"]);
    const result = await runAs(staff, () =>
      createStorageContract(
        FIELD_IDLE,
        intake({ bay: "shelf 3", treadDepths: "9, 9", price: "12.345", tireCount: "12", season: "winter-1999" }),
      ),
    );
    assert.equal(result.ok, false);
    for (const field of ["bay", "price", "tireCount", "season"]) assert.ok(result.errors[field], `error on ${field}`);
    const newWithoutContact = await runAs(staff, () =>
      createStorageContract(FIELD_IDLE, intake({ customerMode: "new", customerId: undefined, newName: "X" })),
    );
    assert.ok(newWithoutContact.errors.newPhone);
    assert.deepEqual(await snapshotTables(["storage_contracts", "users", "vehicles"]), before);
  });

  test("an account that is not an open customer cannot be given a contract", async () => {
    const result = await runAs(staff, () => createStorageContract(FIELD_IDLE, intake({ customerId: staff.id })));
    assert.equal(result.ok, false);
    assert.equal((await rowsOf(storageContracts)).length, 0);
  });

  test("two counters racing for one shelf: one contract, the other refused", async () => {
    const other = await createUser({ password: null });
    const a = await signInAs(staff);
    const b = await signInAs(owner);
    const results = await Promise.all([
      outcome(() => runAs(a, () => createStorageContract(FIELD_IDLE, intake({ bay: "A-01-01" })))),
      outcome(() => runAs(b, () => createStorageContract(FIELD_IDLE, intake({ bay: "A-01-01", customerId: other.id })))),
    ]);
    const landed = results.filter((result) => result.redirect != null);
    const refused = results.filter((result) => result.value?.ok === false);
    assert.equal(landed.length, 1);
    assert.equal(refused.length, 1);
    assert.match(refused[0].value.message, /A-01-01/);
    const live = (await rowsOf(storageContracts)).filter((row) => row.bay === "A-01-01");
    assert.equal(live.length, 1);
  });

  test("the customer picker finds open customer accounts by name or phone digits, never staff", async () => {
    const byName = await runAs(staff, () => findIntakeCustomers("priya"));
    assert.deepEqual(byName.map((row) => row.id), [customer.id]);
    const byDigits = await runAs(staff, () => findIntakeCustomers("5550199"));
    assert.deepEqual(byDigits.map((row) => row.id), [customer.id]);
    const staffHit = await runAs(staff, () => findIntakeCustomers(staff.name));
    assert.equal(staffHit.length, 0);
    assert.deepEqual(await runAs(staff, () => findIntakeCustomers("p")), []);
  });
});

describe("one set per shelf", () => {
  test("moving a set to a shelf that is holding another set is refused; to a free one, audited", async () => {
    const a = await seedStorageContract({ userId: customer.id, bay: "A-01-01" });
    await seedStorageContract({ userId: customer.id, bay: "A-01-02" });

    const taken = await runAs(staff, () => reassignStorageBay(IDLE, form({ contractId: a.id, bay: "A-01-02" })));
    assert.equal(taken.ok, false);
    assert.match(taken.error, /A-01-02/);
    assert.equal((await rowOf(storageContracts, a.id)).bay, "A-01-01");

    const moved = await runAs(staff, () => reassignStorageBay(IDLE, form({ contractId: a.id, bay: "c-05-04" })));
    assert.equal(moved.ok, true, moved.error);
    assert.equal((await rowOf(storageContracts, a.id)).bay, "C-05-04");
    const [entry] = await auditFor(a.id);
    assert.deepEqual(JSON.parse(entry.before), { bay: "A-01-01" });
  });

  test("an expired contract cannot go back in the rack while its shelf holds another set", async () => {
    const old = await seedStorageContract({ userId: customer.id, bay: "B-02-02", status: "expired" });
    await seedStorageContract({ userId: customer.id, bay: "B-02-02", status: "active" });
    const result = await runAs(staff, () => updateStorageStatus(IDLE, form({ contractId: old.id, status: "active" })));
    assert.equal(result.ok, false);
    assert.match(result.error, /B-02-02/);
    assert.equal((await rowOf(storageContracts, old.id)).status, "expired");
  });

  test("status moves follow the map and are audited", async () => {
    const contract = await seedStorageContract({ userId: customer.id });
    const swap = await runAs(staff, () => updateStorageStatus(IDLE, form({ contractId: contract.id, status: "ready_for_swap" })));
    assert.equal(swap.ok, true, swap.error);
    const illegal = await runAs(staff, () => updateStorageStatus(IDLE, form({ contractId: contract.id, status: "awaiting_dropoff" })));
    assert.equal(illegal.ok, false);
    assert.equal((await rowOf(storageContracts, contract.id)).status, "ready_for_swap");
    assert.equal((await auditFor(contract.id)).length, 1);
  });
});

describe("swap and renew", () => {
  test("closes the stored set's contract and opens next season's for the other set, on the same shelf", async () => {
    const endsAt = Date.now() + 10 * DAY;
    const contract = await seedStorageContract({ userId: customer.id, bay: "A-03-01", season: "summer", endsAt, priceCents: 12_000 });
    const result = await outcome(() =>
      runAs(staff, () =>
        renewStorageContract(
          IDLE,
          form({ contractId: contract.id, tireCount: "4", treadDepths: "10 10 10 9.5", price: "120.00", tireDescription: "Winter set" }),
        ),
      ),
    );
    const all = await rowsOf(storageContracts);
    assert.equal(all.length, 2);
    const next = all.find((row) => row.id !== contract.id);
    assert.equal(result.redirect, `/admin/storage/${next.id}?renewed=1`);
    assert.equal((await rowOf(storageContracts, contract.id)).status, "completed");
    assert.equal(next.bay, "A-03-01");
    assert.equal(next.season, "winter", "the other set goes on the rack");
    assert.equal(next.status, "active");
    assert.ok(next.startsAt > Date.now() - 400 * DAY && next.endsAt > next.startsAt);
    assert.equal(next.reminderSentAt, null, "the new season starts un-reminded");
    assert.equal((await auditFor(next.id)).length, 1);
    assert.equal((await auditFor(contract.id)).length, 1);
  });

  test("renewing onto another set's shelf is refused and leaves the old contract open", async () => {
    const contract = await seedStorageContract({ userId: customer.id, bay: "A-03-01" });
    await seedStorageContract({ userId: customer.id, bay: "A-03-02" });
    const result = await runAs(staff, () =>
      renewStorageContract(IDLE, form({ contractId: contract.id, tireCount: "4", price: "120.00", bay: "A-03-02" })),
    );
    assert.equal(result.ok, false);
    assert.equal((await rowOf(storageContracts, contract.id)).status, "active");
    assert.equal((await rowsOf(storageContracts)).length, 2);
  });
});

describe("the swap reminder", () => {
  async function remindable(overrides = {}) {
    await db
      .update(users)
      .set({ marketingOptIn: true, emailVerifiedAt: Date.now() })
      .where(sql`${users.id} = ${customer.id}`);
    return seedStorageContract({ userId: customer.id, endsAt: Date.now() + 7 * DAY, ...overrides });
  }

  test("queues a real storage_reminder email in the same step as the stamp, once a season", async () => {
    const contract = await remindable();
    await withEnv(LINKS, async () => {
      const result = await runAs(staff, () => sendStorageReminder(IDLE, form({ contractId: contract.id })));
      assert.equal(result.ok, true, result.error);
      const again = await runAs(staff, () => sendStorageReminder(IDLE, form({ contractId: contract.id })));
      assert.equal(again.ok, false, "already reminded this season");
    });
    const mail = await rowsOf(emailOutbox);
    assert.equal(mail.length, 1);
    assert.equal(mail[0].kind, "storage_reminder");
    assert.equal(mail[0].toAddress, "priya@example.test");
    assert.equal(mail[0].relatedRef, contract.reference, "shop email about a customer is findable by reference");
    assert.match(mail[0].dedupeKey, new RegExp(`^storage_reminder:${contract.id}:`));
    assert.equal(typeof (await rowOf(storageContracts, contract.id)).reminderSentAt, "number");
    const [entry] = await auditFor(contract.id);
    assert.equal(entry.action, "email");
  });

  test("a customer who turned reminders off is not emailed, and nothing is stamped", async () => {
    const contract = await remindable();
    await recordConsent({
      userId: customer.id,
      email: customer.email,
      kind: "service_reminders",
      action: "withdrawn",
      source: "unsubscribe_link",
      wording: "unsubscribed",
    });
    await withEnv(LINKS, async () => {
      const result = await runAs(staff, () => sendStorageReminder(IDLE, form({ contractId: contract.id })));
      assert.equal(result.ok, false);
    });
    assert.equal((await rowsOf(emailOutbox)).length, 0);
    assert.equal((await rowOf(storageContracts, contract.id)).reminderSentAt, null);
  });

  test("with no unsubscribe link possible, nothing is sent and nothing stamped", async () => {
    const contract = await remindable();
    await withEnv({ APP_ENCRYPTION_KEY: undefined, SITE_ORIGIN: LINKS.SITE_ORIGIN }, async () => {
      const result = await runAs(staff, () => sendStorageReminder(IDLE, form({ contractId: contract.id })));
      assert.equal(result.ok, false);
    });
    assert.equal((await rowsOf(emailOutbox)).length, 0);
    assert.equal((await rowOf(storageContracts, contract.id)).reminderSentAt, null);
  });

  test("logging a call stamps the season honestly and sends nothing", async () => {
    const contract = await seedStorageContract({ userId: customer.id });
    const result = await runAs(staff, () => logStorageReminderCall(IDLE, form({ contractId: contract.id })));
    assert.equal(result.ok, true, result.error);
    assert.equal((await rowsOf(emailOutbox)).length, 0);
    const [entry] = await auditFor(contract.id);
    assert.match(entry.summary, /no email sent/);
    const again = await runAs(staff, () => logStorageReminderCall(IDLE, form({ contractId: contract.id })));
    assert.equal(again.ok, false);
  });
});

describe("what is stored", () => {
  test("edits are audited field by field, and tread depths must match the tire count", async () => {
    const contract = await seedStorageContract({ userId: customer.id, tireDescription: "Old text" });
    const bad = await runAs(staff, () =>
      updateStorageDetails(IDLE, form({ contractId: contract.id, tireCount: "4", treadDepths: "9 9 9" })),
    );
    assert.equal(bad.ok, false);
    const good = await runAs(staff, () =>
      updateStorageDetails(
        IDLE,
        form({ contractId: contract.id, tireCount: "4", sizeCode: "225/65R17", tireDescription: "Winter set, alloys", treadDepths: "8 8 8 8" }),
      ),
    );
    assert.equal(good.ok, true, good.error);
    const row = await rowOf(storageContracts, contract.id);
    assert.equal(row.tireDescription, "Winter set, alloys");
    const [entry] = await auditFor(contract.id);
    assert.equal(JSON.parse(entry.before).tireDescription, "Old text");
    assert.equal(JSON.parse(entry.after).tireDescription, "Winter set, alloys");
  });
});
