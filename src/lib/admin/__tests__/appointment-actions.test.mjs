/**
 * The bay book: status moves (a cancelled slot is given back, a re-booking
 * takes it only if still free), moving a booking to an offered slot, and the
 * tech's note. Real sessions, the migrated schema.
 */

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import "../../../test/setup.mjs";
import {
  createUser,
  outcome,
  rowOf,
  runAs,
  seedAppointment,
  setupTestDatabase,
  signInAs,
  snapshotTables,
} from "../../../test/index.mjs";

setupTestDatabase();

const { sql } = await import("drizzle-orm");
const { db, appointments, auditLog } = await import("@/db");
const { rescheduleAppointment, updateAppointmentNote, updateAppointmentStatus } = await import(
  "@/lib/admin/appointment-actions"
);
const { availableSlots } = await import("@/components/shop/scheduling");
const { RESCHEDULE_DAYS } = await import("@/lib/admin/order-reads");

const IDLE = { ok: false, message: null, error: null };

function form(fields) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) data.append(key, String(value));
  }
  return data;
}

let staff;
let customer;

beforeEach(async () => {
  staff = await createUser({ role: "staff", totpEnabledAt: Date.now(), password: null });
  customer = await createUser({ password: null });
});

async function firstOfferedSlot() {
  const days = await availableSlots(RESCHEDULE_DAYS);
  return days[0].slots[0];
}

async function auditFor(id) {
  return db.select().from(auditLog).where(sql`${auditLog.entity} = 'appointment' and ${auditLog.entityId} = ${id}`);
}

describe("who may touch the book", () => {
  test("anonymous and customer callers are refused by every appointment action", async () => {
    const appointment = await seedAppointment({ userId: customer.id });
    const slot = await firstOfferedSlot();
    const customerBrowser = await signInAs(customer);
    const before = await snapshotTables(["appointments", "audit_log"]);
    const calls = [
      () => updateAppointmentStatus(IDLE, form({ appointmentId: appointment.id, status: "confirmed" })),
      () => rescheduleAppointment(IDLE, form({ appointmentId: appointment.id, startsAt: slot.startsAt })),
      () => updateAppointmentNote(IDLE, form({ appointmentId: appointment.id, techNote: "x" })),
    ];
    for (const call of calls) {
      assert.ok((await outcome(() => runAs(null, call))).redirect);
      assert.ok((await outcome(() => runAs(customerBrowser, call))).redirect?.startsWith("/account"));
    }
    assert.deepEqual(await snapshotTables(["appointments", "audit_log"]), before);
  });
});

describe("status moves", () => {
  test("booked → confirmed → checked in → completed, each audited; a finished job stays finished", async () => {
    const appointment = await seedAppointment({ userId: customer.id });
    for (const status of ["confirmed", "in_service", "completed"]) {
      const result = await runAs(staff, () => updateAppointmentStatus(IDLE, form({ appointmentId: appointment.id, status })));
      assert.equal(result.ok, true, result.error);
    }
    const reopen = await runAs(staff, () => updateAppointmentStatus(IDLE, form({ appointmentId: appointment.id, status: "booked" })));
    assert.equal(reopen.ok, false);
    assert.equal((await rowOf(appointments, appointment.id)).status, "completed");
    assert.equal((await auditFor(appointment.id)).length, 3);
  });

  test("a booking can be marked a no-show straight from booked", async () => {
    const appointment = await seedAppointment({ userId: customer.id });
    const result = await runAs(staff, () => updateAppointmentStatus(IDLE, form({ appointmentId: appointment.id, status: "no_show" })));
    assert.equal(result.ok, true, result.error);
  });

  test("cancelling frees the slot; re-booking is refused once someone else has it", async () => {
    const first = await seedAppointment({ userId: customer.id, bay: 2 });
    const cancel = await runAs(staff, () => updateAppointmentStatus(IDLE, form({ appointmentId: first.id, status: "cancelled" })));
    assert.equal(cancel.ok, true, cancel.error);
    // The freed bay/slot can now be booked by another customer.
    const taker = await seedAppointment({ bay: 2, startsAt: first.startsAt });
    assert.equal(taker.status, "booked");

    const rebook = await runAs(staff, () => updateAppointmentStatus(IDLE, form({ appointmentId: first.id, status: "booked" })));
    assert.equal(rebook.ok, false);
    assert.match(rebook.error, /given to another booking/);
    assert.equal((await rowOf(appointments, first.id)).status, "cancelled");
  });
});

describe("moving a booking", () => {
  test("to an offered slot: a free bay is picked and the move is audited", async () => {
    const appointment = await seedAppointment({ userId: customer.id, startsAt: Date.now() + 40 * 86_400_000 });
    const slot = await firstOfferedSlot();
    const result = await runAs(staff, () =>
      rescheduleAppointment(IDLE, form({ appointmentId: appointment.id, startsAt: slot.startsAt })),
    );
    assert.equal(result.ok, true, result.error);
    const row = await rowOf(appointments, appointment.id);
    assert.equal(row.startsAt, slot.startsAt);
    assert.equal(row.endsAt - row.startsAt, appointment.endsAt - appointment.startsAt, "the job keeps its length");
    const [entry] = await auditFor(appointment.id);
    assert.equal(JSON.parse(entry.before).startsAt, appointment.startsAt);
  });

  test("a slot the shop does not offer — off the grid, in the past, or full — is refused", async () => {
    const slot = await firstOfferedSlot();
    /* A week away from the slot this test fills: the fixture's default time can
       land on the first offered slot at some times of day, and then the bays
       filled below would collide with the booking being moved. */
    const appointment = await seedAppointment({ userId: customer.id, startsAt: slot.startsAt + 7 * 86_400_000 });
    for (const startsAt of [slot.startsAt + 1, Date.now() - 86_400_000, "garbage"]) {
      const result = await runAs(staff, () => rescheduleAppointment(IDLE, form({ appointmentId: appointment.id, startsAt })));
      assert.equal(result.ok, false, `refused ${startsAt}`);
    }
    // Fill every bay at the slot, then try it.
    for (const bay of [1, 2, 3, 4]) await seedAppointment({ bay, startsAt: slot.startsAt });
    const full = await runAs(staff, () => rescheduleAppointment(IDLE, form({ appointmentId: appointment.id, startsAt: slot.startsAt })));
    assert.equal(full.ok, false);
    assert.equal((await rowOf(appointments, appointment.id)).startsAt, appointment.startsAt);
  });

  test("a job already on the ramp cannot be moved", async () => {
    const appointment = await seedAppointment({ userId: customer.id, status: "in_service" });
    const slot = await firstOfferedSlot();
    const result = await runAs(staff, () => rescheduleAppointment(IDLE, form({ appointmentId: appointment.id, startsAt: slot.startsAt })));
    assert.equal(result.ok, false);
  });
});

describe("the tech note", () => {
  test("is saved and audited", async () => {
    const appointment = await seedAppointment({ userId: customer.id });
    const result = await runAs(staff, () =>
      updateAppointmentNote(IDLE, form({ appointmentId: appointment.id, techNote: "Torqued to 110 ft-lb." })),
    );
    assert.equal(result.ok, true, result.error);
    assert.equal((await rowOf(appointments, appointment.id)).techNote, "Torqued to 110 ft-lb.");
    assert.equal((await auditFor(appointment.id)).length, 1);
  });
});
