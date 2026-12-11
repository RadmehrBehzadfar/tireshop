/**
 * src/lib/promotions/repository.ts — the redemption ledger, against Postgres.
 *
 * Pricing checks a coupon's caps against counters read when the cart was
 * priced. Those can be stale by the time the customer presses Place order, so
 * recordRedemptions checks every cap again inside the order's transaction and
 * refuses — aborting the order — when one no longer holds (P-036). Guests
 * cannot use first-order or per-customer offers at all (P-020, decision 10a).
 * A cancelled order gives its uses back.
 *
 * Runs against the shared harness (src/test): a migrated in-memory Postgres,
 * emptied before every test. The harness also fails any test in which code
 * used the global `db` inside a transaction.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import "../../../test/setup.mjs";
import { createUser, rowOf, rowsOf, seedOrder, seedPromotion, setupTestDatabase } from "../../../test/index.mjs";

setupTestDatabase();

const { db, coupons, orders, promotionRedemptions, promotions } = await import("@/db");
const { eq, sql } = await import("drizzle-orm");
const { PromotionRedemptionError, loadPricingCatalog, recordRedemptions, reverseRedemptions } = await import(
  "@/lib/promotions/repository"
);
const { priceCart } = await import("@/lib/promotions/engine");

const DAY = 86_400_000;

/** What priceCart hands checkout for one promotion's discount. */
function discountFor(promotionId, code, amountCents = 2500) {
  return { promotionId, code, label: code ?? "Offer", amountCents, scope: "order", sku: null };
}

/** Place an order row and redeem in ONE transaction, as checkout does. */
async function placeWith({ userId = null, email = "sarah@example.test", discounts }) {
  return db.transaction(async (tx) => {
    const [order] = await tx
      .insert(orders)
      .values({
        reference: `FT-T${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
        userId,
        email,
        name: "Sarah Brown",
        status: "pending",
        paymentStatus: "unpaid",
        fulfilment: "pickup",
        placedAt: Date.now(),
      })
      .returning({ id: orders.id });
    await recordRedemptions(tx, { orderId: order.id, userId, discounts });
    return order.id;
  });
}

const refusedWith = (reason) => (error) => {
  assert.ok(error instanceof PromotionRedemptionError, `expected a PromotionRedemptionError, got ${error}`);
  assert.equal(error.reason, reason);
  return true;
};

async function counts(promotionId, couponId) {
  const promotion = await rowOf(promotions, promotionId);
  const coupon = couponId ? await rowOf(coupons, couponId) : null;
  return { promotion: promotion.usageCount, coupon: coupon?.usageCount ?? null };
}

/* ────────────────────────────────────────────────────────────────────────────
   Global caps
   ──────────────────────────────────────────────────────────────────────────*/

describe("the global usage limit", () => {
  test("usage_limit = 1: the first order takes it, the second is refused and writes nothing", async () => {
    const { promotionId, couponId, code } = await seedPromotion({ usageLimit: 1, coupon: "LASTONE" });
    const buyer = await createUser({ password: null });

    const firstOrder = await placeWith({ userId: buyer.id, discounts: [discountFor(promotionId, code)] });
    assert.deepEqual(await counts(promotionId, couponId), { promotion: 1, coupon: 1 });
    const [ledger] = await rowsOf(promotionRedemptions);
    assert.equal(ledger.orderId, firstOrder);
    assert.equal(ledger.userId, buyer.id);
    assert.equal(ledger.couponId, couponId);
    assert.equal(ledger.code, "LASTONE");
    assert.equal(ledger.amountCents, 2500);

    const other = await createUser({ password: null });
    const ordersBefore = (await rowsOf(orders)).length;
    await assert.rejects(
      placeWith({ userId: other.id, discounts: [discountFor(promotionId, code)] }),
      refusedWith("limit_reached"),
    );
    assert.equal((await rowsOf(orders)).length, ordersBefore, "the refused order rolled back with it");
    assert.equal((await rowsOf(promotionRedemptions)).length, 1);
    assert.deepEqual(await counts(promotionId, couponId), { promotion: 1, coupon: 1 });
  });

  test("recording the same order twice takes one use: repeats and racing retries are no-ops", async () => {
    const { promotionId, couponId, code } = await seedPromotion({ usageLimit: 5, coupon: "TWICE10" });
    const { promotionId: autoId } = await seedPromotion({ usageLimit: 5 });
    const buyer = await createUser({ password: null });
    const { id: orderId } = await seedOrder({ userId: buyer.id, subtotalCents: 10_000, taxCents: 1_300, totalCents: 11_300 });
    const discounts = [discountFor(promotionId, code, 1000), discountFor(autoId, null, 500)];

    await db.transaction((tx) => recordRedemptions(tx, { orderId, userId: buyer.id, discounts }));
    await db.transaction((tx) => recordRedemptions(tx, { orderId, userId: buyer.id, discounts }));
    await Promise.all([
      db.transaction((tx) => recordRedemptions(tx, { orderId, userId: buyer.id, discounts })),
      db.transaction((tx) => recordRedemptions(tx, { orderId, userId: buyer.id, discounts })),
    ]);

    assert.deepEqual(await counts(promotionId, couponId), { promotion: 1, coupon: 1 });
    assert.equal((await rowOf(promotions, autoId)).usageCount, 1);
    const ledger = (await rowsOf(promotionRedemptions)).filter((row) => row.orderId === orderId);
    assert.equal(ledger.length, 2, "one ledger row per promotion, however often it was called");

    // A reversed order that is recorded again takes its uses again: the ledger was emptied.
    await db.transaction((tx) => reverseRedemptions(tx, orderId));
    await db.transaction((tx) => recordRedemptions(tx, { orderId, userId: buyer.id, discounts }));
    assert.deepEqual(await counts(promotionId, couponId), { promotion: 1, coupon: 1 });
    assert.equal((await rowsOf(promotionRedemptions)).length, 2);
  });

  test("recording redemptions for an order that does not exist is a bug, not a no-op", async () => {
    const { promotionId, code } = await seedPromotion({ coupon: "NOWHERE" });
    await assert.rejects(
      db.transaction((tx) => recordRedemptions(tx, { orderId: 999_999, userId: null, discounts: [discountFor(promotionId, code)] })),
      /no order 999999/,
    );
    assert.equal((await rowOf(promotions, promotionId)).usageCount, 0);
  });

  test("two checkouts racing for the last use: exactly one wins", async () => {
    const { promotionId, couponId, code } = await seedPromotion({ usageLimit: 1, coupon: "RACE" });
    const [a, b] = [await createUser({ password: null }), await createUser({ password: null })];

    const results = await Promise.allSettled([
      placeWith({ userId: a.id, discounts: [discountFor(promotionId, code)] }),
      placeWith({ userId: b.id, discounts: [discountFor(promotionId, code)] }),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const loser = results.find((r) => r.status === "rejected");
    assert.ok(loser.reason instanceof PromotionRedemptionError);
    assert.equal(loser.reason.reason, "limit_reached");
    assert.deepEqual(await counts(promotionId, couponId), { promotion: 1, coupon: 1 });
    assert.equal((await rowsOf(promotionRedemptions)).length, 1);
  });

  test("a coupon's own cap is enforced even when the promotion is uncapped", async () => {
    const { promotionId, couponId, code } = await seedPromotion({ coupon: { code: "INFLUENCER", usageLimit: 1 } });
    await placeWith({ discounts: [discountFor(promotionId, code)] });
    await assert.rejects(placeWith({ discounts: [discountFor(promotionId, code)] }), refusedWith("limit_reached"));
    assert.deepEqual(await counts(promotionId, couponId), { promotion: 1, coupon: 1 }, "the promotion's +1 rolled back too");
  });

  test("the database refuses a counter past its limit even without this code", async () => {
    const { promotionId } = await seedPromotion({ usageLimit: 1, usageCount: 1 });
    await assert.rejects(
      db.update(promotions).set({ usageCount: sql`${promotions.usageCount} + 1` }).where(eq(promotions.id, promotionId)),
      (error) => /promotions_usage_within_limit/.test(`${error.message} ${error.cause?.message ?? ""}`),
    );
  });

  test("an offer paused or expired after the cart was priced is refused at the order", async () => {
    const paused = await seedPromotion({ coupon: "PAUSEDNOW", status: "paused" });
    await assert.rejects(placeWith({ discounts: [discountFor(paused.promotionId, paused.code)] }), refusedWith("unavailable"));

    const expired = await seedPromotion({ endsAt: Date.now() - DAY });
    await assert.rejects(placeWith({ discounts: [discountFor(expired.promotionId, null)] }), refusedWith("unavailable"));

    const deactivated = await seedPromotion({ coupon: { code: "OFFNOW", active: false } });
    await assert.rejects(
      placeWith({ discounts: [discountFor(deactivated.promotionId, deactivated.code)] }),
      refusedWith("unavailable"),
    );
  });

  test("one refused offer rolls back every other offer on the same order", async () => {
    const open = await seedPromotion({});
    const capped = await seedPromotion({ usageLimit: 0 });
    await assert.rejects(
      placeWith({ discounts: [discountFor(open.promotionId, null), discountFor(capped.promotionId, null)] }),
      refusedWith("limit_reached"),
    );
    assert.equal((await rowOf(promotions, open.promotionId)).usageCount, 0);
    assert.equal((await rowsOf(promotionRedemptions)).length, 0);
  });

  test("three discount lines from one promotion are one redemption", async () => {
    const { promotionId, code } = await seedPromotion({ usageLimit: 1, coupon: "SET" });
    await placeWith({
      discounts: [discountFor(promotionId, code, 1000), discountFor(promotionId, code, 1000), discountFor(promotionId, code, 500)],
    });
    const ledger = await rowsOf(promotionRedemptions);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].amountCents, 2500);
    assert.equal((await rowOf(promotions, promotionId)).usageCount, 1);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Per customer, first order, guests
   ──────────────────────────────────────────────────────────────────────────*/

describe("per-customer offers", () => {
  test("once per customer: the same customer is refused the second time, another customer is not", async () => {
    const { promotionId, code } = await seedPromotion({ perCustomerLimit: 1, coupon: "TORCH15" });
    const sarah = await createUser({ password: null });
    const omar = await createUser({ password: null });

    await placeWith({ userId: sarah.id, discounts: [discountFor(promotionId, code)] });
    await assert.rejects(
      placeWith({ userId: sarah.id, discounts: [discountFor(promotionId, code)] }),
      refusedWith("customer_limit_reached"),
    );
    await placeWith({ userId: omar.id, discounts: [discountFor(promotionId, code)] });
    assert.equal((await rowOf(promotions, promotionId)).usageCount, 2);
  });

  test("a coupon's own per-customer cap counts that coupon", async () => {
    const { promotionId, code } = await seedPromotion({ coupon: { code: "FLEET", perCustomerLimit: 1 } });
    const fleet = await createUser({ password: null });
    await placeWith({ userId: fleet.id, discounts: [discountFor(promotionId, code)] });
    await assert.rejects(
      placeWith({ userId: fleet.id, discounts: [discountFor(promotionId, code)] }),
      refusedWith("customer_limit_reached"),
    );
  });

  test("guests are refused first-order, per-customer and account-bound offers, and nothing moves", async () => {
    const welcome = await seedPromotion({ audience: "first_order", coupon: "WELCOME25" });
    const once = await seedPromotion({ perCustomerLimit: 1, coupon: "ONCE" });
    const owner = await createUser({ password: null });
    const personal = await seedPromotion({ coupon: { code: "SORRY", restrictedToUserId: owner.id } });

    for (const { promotionId, code } of [welcome, once, personal]) {
      await assert.rejects(placeWith({ discounts: [discountFor(promotionId, code)] }), refusedWith("sign_in_required"));
      assert.equal((await rowOf(promotions, promotionId)).usageCount, 0);
    }
    assert.equal((await rowsOf(orders)).length, 0);
  });

  test("a guest may still use an ordinary public code, recorded with no user", async () => {
    const { promotionId, code } = await seedPromotion({ coupon: "SPRING" });
    await placeWith({ discounts: [discountFor(promotionId, code)] });
    const [ledger] = await rowsOf(promotionRedemptions);
    assert.equal(ledger.userId, null);
  });

  test("a code registered to one account is refused on another's order", async () => {
    const owner = await createUser({ password: null });
    const other = await createUser({ password: null });
    const { promotionId, code } = await seedPromotion({ coupon: { code: "SORRY", restrictedToUserId: owner.id } });
    await assert.rejects(
      placeWith({ userId: other.id, discounts: [discountFor(promotionId, code)] }),
      refusedWith("wrong_account"),
    );
    await placeWith({ userId: owner.id, discounts: [discountFor(promotionId, code)] });
  });

  test("first order: refused once the customer has an order that stands, including a guest one under their email", async () => {
    const { promotionId, code } = await seedPromotion({ audience: "first_order", coupon: "WELCOME25" });

    const fresh = await createUser({ password: null });
    await placeWith({ userId: fresh.id, discounts: [discountFor(promotionId, code)] });

    const returning = await createUser({ password: null });
    await seedOrder({ userId: returning.id, status: "fulfilled" });
    await assert.rejects(
      placeWith({ userId: returning.id, discounts: [discountFor(promotionId, code)] }),
      refusedWith("not_first_order"),
    );

    // Ordered as a guest first, then registered: still not a first order.
    const registeredLater = await createUser({ password: null, email: "Amara.Osei@example.test" });
    await seedOrder({ userId: null, email: "amara.osei@EXAMPLE.test", status: "fulfilled" });
    await assert.rejects(
      placeWith({ userId: registeredLater.id, email: registeredLater.email, discounts: [discountFor(promotionId, code)] }),
      refusedWith("not_first_order"),
    );

    // A cancelled order never happened, for this purpose.
    const cancelledBefore = await createUser({ password: null });
    await seedOrder({ userId: cancelledBefore.id, status: "cancelled" });
    await placeWith({ userId: cancelledBefore.id, discounts: [discountFor(promotionId, code)] });
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Giving a use back
   ──────────────────────────────────────────────────────────────────────────*/

describe("reversing an order's redemptions", () => {
  test("a cancelled order gives its use back, once, and the code works again", async () => {
    const { promotionId, couponId, code } = await seedPromotion({ usageLimit: 1, perCustomerLimit: 1, coupon: "ONEUSE" });
    const buyer = await createUser({ password: null });
    const orderId = await placeWith({ userId: buyer.id, discounts: [discountFor(promotionId, code)] });

    const reversed = await db.transaction(async (tx) => {
      await tx.update(orders).set({ status: "cancelled" }).where(eq(orders.id, orderId));
      return reverseRedemptions(tx, orderId);
    });
    assert.equal(reversed, 1);
    assert.deepEqual(await counts(promotionId, couponId), { promotion: 0, coupon: 0 });
    assert.equal((await rowsOf(promotionRedemptions)).length, 0);

    assert.equal(await db.transaction((tx) => reverseRedemptions(tx, orderId)), 0, "a second reversal changes nothing");
    assert.deepEqual(await counts(promotionId, couponId), { promotion: 0, coupon: 0 });

    // The customer's one-time code is theirs to use again.
    await placeWith({ userId: buyer.id, discounts: [discountFor(promotionId, code)] });
    assert.deepEqual(await counts(promotionId, couponId), { promotion: 1, coupon: 1 });
  });

  test("an order with no redemptions reverses to nothing", async () => {
    const { id } = await seedOrder({});
    assert.equal(await db.transaction((tx) => reverseRedemptions(tx, id)), 0);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
   Pricing from the database, end to end
   ──────────────────────────────────────────────────────────────────────────*/

describe("pricing against the live catalogue", () => {
  const line = { productId: 1, sku: "W-1", qty: 1, unitPriceCents: 20_000, category: "winter", brand: "torch", kind: "tire" };
  const amountOff = [
    { ruleType: "target", scope: "order", selectorKind: "any" },
    { ruleType: "benefit", benefitKind: "amount", amountCents: 2500, applyTo: "order" },
  ];

  test("a guest is told to sign in for WELCOME25; a new account gets it; after using it, it is spent", async () => {
    const { promotionId, code } = await seedPromotion({
      audience: "first_order",
      perCustomerLimit: 1,
      rules: amountOff,
      coupon: "WELCOME25",
    });

    const guest = await priceCart({ lines: [line], couponCodes: [code], customerId: null, ecoFee: "in_store" });
    assert.equal(guest.discountTotalCents, 0);
    assert.match(guest.rejectedCodes[0].reason, /sign in/i);

    const newcomer = await createUser({ password: null });
    const signedIn = await priceCart({ lines: [line], couponCodes: [code], customerId: newcomer.id, ecoFee: "in_store" });
    assert.equal(signedIn.discountTotalCents, 2500);

    const orderId = await placeWith({ userId: newcomer.id, discounts: signedIn.discounts });
    const again = await priceCart({ lines: [line], couponCodes: [code], customerId: newcomer.id, ecoFee: "in_store" });
    assert.equal(again.discountTotalCents, 0);

    // Cancelled: the first order never stood, and the use comes back.
    await db.transaction(async (tx) => {
      await tx.update(orders).set({ status: "cancelled" }).where(eq(orders.id, orderId));
      await reverseRedemptions(tx, orderId);
    });
    const restored = await priceCart({ lines: [line], couponCodes: [code], customerId: newcomer.id, ecoFee: "in_store" });
    assert.equal(restored.discountTotalCents, 2500);
    assert.equal((await rowOf(promotions, promotionId)).usageCount, 0);
  });

  test("loadPricingCatalog counts a customer's history from Postgres as numbers", async () => {
    const customer = await createUser({ password: null });
    await seedOrder({ userId: customer.id, status: "fulfilled" });
    await seedOrder({ userId: customer.id, status: "cancelled" });
    const catalog = await loadPricingCatalog({ customerId: customer.id });
    assert.strictEqual(catalog.customer.priorOrderCount, 1);
    assert.equal(catalog.customer.id, customer.id);
    assert.equal(await loadPricingCatalog({ customerId: null }).then((c) => c.customer), null);
  });
});
