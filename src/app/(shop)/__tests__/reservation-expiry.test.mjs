/**
 * src/lib/jobs/reservation-expiry.ts — releasing reservations nobody came for
 * (review finding J).
 *
 * Pay in store costs nothing until the customer turns up, so a no-show (or a
 * script) holds a bay and a set of tires until something lets them go. The
 * job releases exactly the unpaid reservations whose appointment is more than
 * a day past and was never checked in, or which have waited a week at the
 * counter — with the same transaction a customer's own cancel uses — and
 * leaves alone anything a person has touched.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import "../../../test/setup.mjs";
import {
  CART_COOKIE,
  newBrowser,
  outcome,
  rowOf,
  rowsOf,
  runAs,
  seedCart,
  seedProduct,
  seedPromotion,
  setupTestDatabase,
} from "../../../test/index.mjs";

process.env.SALES_MODE = "standalone";
process.env.SHOP_NOTIFY_EMAIL = "shop@example.test";

setupTestDatabase();

const { eq } = await import("drizzle-orm");
const { db, appointments, emailOutbox, inventoryMovements, orders, products, promotions } = await import("@/db");
const { placeOrder } = await import("@/app/(shop)/actions");
const { cartFingerprint } = await import("@/app/(shop)/checkout/policy");
const { readCart } = await import("@/components/shop/cart");
const { availableSlots } = await import("@/components/shop/scheduling");
const { expireReservations } = await import("@/lib/jobs/reservation-expiry");

const DAY = 86_400_000;
let sequence = 0;

/** Places a real order: four tires, fitted (with a bay) or collected. */
async function reservation({ install = true, coupon = null } = {}) {
  sequence += 1;
  const tire = await seedProduct({ stock: 20 });
  const lines = [{ product: tire, qty: 4 }];
  if (install) {
    lines.push({
      product: await seedProduct({
        kind: "service",
        sku: `SVC-MOUNT-${sequence}`,
        slug: `mount-${sequence}`,
        category: "install",
        unit: "per tire",
      }),
      qty: 4,
    });
  }
  const browser = newBrowser();
  const { token } = await seedCart({
    cookie: false,
    lines,
    fulfilment: install ? "install" : "pickup",
    couponCodes: coupon ? JSON.stringify([coupon]) : null,
  });
  browser.setCookie(CART_COOKIE, token);
  const slot = install ? (await availableSlots())[0].slots[0].startsAt : null;
  const result = await runAs(browser, async () => {
    const cart = await readCart();
    const form = new FormData();
    form.set("name", "Jordan Lee");
    form.set("email", `jordan${sequence}@example.test`);
    form.set("phone", `416-555-02${String(sequence).padStart(2, "0")}`);
    form.set("terms", "accepted");
    form.set("fingerprint", cartFingerprint(cart));
    form.set("seenTotalCents", String(cart.price.totalCents));
    if (slot) form.set("slot", String(slot));
    return outcome(() => placeOrder({ ok: false }, form));
  });
  assert.ok(result.redirect, `setup order failed: ${result.value?.message}`);
  const placed = await rowsOf(orders);
  const order = placed[placed.length - 1];
  const [booking] = await db.select().from(appointments).where(eq(appointments.orderId, order.id));
  return { order, tire, booking: booking ?? null };
}

/** Moves a booking to `startsAt`, as if time had passed since it was made. */
async function moveBooking(booking, startsAt) {
  await db
    .update(appointments)
    .set({ startsAt, endsAt: startsAt + 60 * 60_000 })
    .where(eq(appointments.id, booking.id));
}

test("a missed appointment, two days ago, never checked in: released, restocked, the bay freed, the customer told", async () => {
  const { code, promotionId } = await seedPromotion({ coupon: "TENOFF", percentBps: 1000 });
  const { order, tire, booking } = await reservation({ coupon: code });
  await moveBooking(booking, Date.now() - 2 * DAY);
  assert.equal((await rowOf(promotions, promotionId)).usageCount, 1);

  const report = await expireReservations();

  assert.equal(report.expired, 1);
  assert.equal((await rowOf(orders, order.id)).status, "cancelled");
  assert.equal((await rowOf(appointments, booking.id)).status, "cancelled");
  assert.equal((await rowOf(products, tire.id)).stock, 20, "the unfitted tires are back on the shelf");
  assert.equal((await rowsOf(inventoryMovements)).filter((row) => row.reason === "return").length, 1);
  assert.equal((await rowOf(promotions, promotionId)).usageCount, 0, "the coupon use is given back");
  const notes = (await rowsOf(emailOutbox)).filter((row) => row.dedupeKey === `reservation-expired:${order.id}`);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].toAddress, order.email);
  assert.match(notes[0].bodyText, /Nothing was charged/);
});

test("a pickup reservation a week old is released; one three days old is not", async () => {
  const old = await reservation({ install: false });
  const recent = await reservation({ install: false });
  await db.update(orders).set({ placedAt: Date.now() - 8 * DAY }).where(eq(orders.id, old.order.id));
  await db.update(orders).set({ placedAt: Date.now() - 3 * DAY }).where(eq(orders.id, recent.order.id));

  const report = await expireReservations();

  assert.equal(report.expired, 1);
  assert.equal((await rowOf(orders, old.order.id)).status, "cancelled");
  assert.equal((await rowOf(orders, recent.order.id)).status, "pending");
  assert.equal((await rowOf(products, old.tire.id)).stock, 20);
  assert.equal((await rowOf(products, recent.tire.id)).stock, 16);
});

test("anything a person has touched, or that is not yet a day late, is left alone", async () => {
  const lateToday = await reservation();
  await moveBooking(lateToday.booking, Date.now() - 6 * 60 * 60_000);
  const checkedIn = await reservation();
  await moveBooking(checkedIn.booking, Date.now() - 2 * DAY);
  await db.update(appointments).set({ status: "in_service" }).where(eq(appointments.id, checkedIn.booking.id));
  const done = await reservation();
  await moveBooking(done.booking, Date.now() - 3 * DAY);
  await db.update(appointments).set({ status: "completed" }).where(eq(appointments.id, done.booking.id));
  const paid = await reservation();
  await moveBooking(paid.booking, Date.now() - 2 * DAY);
  await db.update(orders).set({ paymentStatus: "paid", paidAt: Date.now() }).where(eq(orders.id, paid.order.id));

  const report = await expireReservations();

  assert.equal(report.expired, 0);
  for (const { order } of [lateToday, checkedIn, done, paid]) {
    assert.equal((await rowOf(orders, order.id)).status, "scheduled");
  }
  assert.equal((await rowsOf(inventoryMovements)).filter((row) => row.reason === "return").length, 0);
});

test("a no-show marked by staff is released too, and a second run changes nothing", async () => {
  const { order, booking } = await reservation();
  await moveBooking(booking, Date.now() - 2 * DAY);
  await db.update(appointments).set({ status: "no_show" }).where(eq(appointments.id, booking.id));

  assert.equal((await expireReservations()).expired, 1);
  const again = await expireReservations();

  assert.equal(again.due, 0);
  assert.equal((await rowOf(orders, order.id)).status, "cancelled");
  assert.equal((await rowsOf(emailOutbox)).filter((row) => row.dedupeKey === `reservation-expired:${order.id}`).length, 1);
  assert.equal((await rowsOf(inventoryMovements)).filter((row) => row.reason === "return").length, 1, "restocked once");
});

test("the job stops taking work at its deadline", async () => {
  const { booking } = await reservation();
  await moveBooking(booking, Date.now() - 2 * DAY);

  const report = await expireReservations({ deadline: Date.now() - 1 });

  assert.equal(report.stoppedEarly, true);
  assert.equal(report.expired, 0);
});
