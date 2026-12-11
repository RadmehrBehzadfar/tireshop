/**
 * The customer letters. The order confirmation is the customer's written copy
 * of an internet agreement (Ontario CPA 2002 s.39), so these check that every
 * particular the code can supply is actually in it — and that a pay-in-store
 * reservation never reads as if money was taken.
 */

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import "./setup.mjs";

const { orderConfirmationEmail, customerOrderNotPlacedEmail, sellerParticulars } = await import("@/lib/email/templates");
const { KIND_CATEGORY } = await import("@/lib/email/kinds");
const { EMAIL_KINDS } = await import("@/db/enums");
const { SHOP } = await import("@/components/shop/shop-info");

const savedHst = process.env.SHOP_HST_NUMBER;
afterEach(() => {
  if (savedHst === undefined) delete process.env.SHOP_HST_NUMBER;
  else process.env.SHOP_HST_NUMBER = savedHst;
});

// 2026-10-01 13:00 UTC = 9:00 a.m. in Toronto (EDT).
const APPOINTMENT_AT = Date.UTC(2026, 9, 1, 13, 0);
// 2026-09-24 18:14 UTC = 2:14 p.m. in Toronto.
const PLACED_AT = Date.UTC(2026, 8, 24, 18, 14);

function order(overrides = {}) {
  return {
    orderId: 17,
    reference: "FT-7K2M9Q",
    placedAt: PLACED_AT,
    customerName: "Amara Osei",
    lines: [
      {
        name: "TORCH AT-4 all-season",
        sku: "FT-AT4-2256517",
        sizeCode: "225/65R17",
        loadIndex: "102",
        speedRating: "H",
        qty: 4,
        unitPriceCents: 18999,
        lineTotalCents: 75996,
      },
      { name: "Mount and balance", sku: "SVC-INSTALL", qty: 1, unitPriceCents: 9900, lineTotalCents: 9900 },
    ],
    discounts: [{ label: "Fall changeover", code: "FALL25", amountCents: -2500 }],
    subtotalCents: 85896,
    installationCents: 9900,
    ecoFeeCents: 0,
    tireCount: 4,
    taxCents: 10841,
    taxRateBps: 1300,
    totalCents: 94237,
    payment: { method: "pay_in_store" },
    fulfilment: {
      mode: "install",
      appointment: { reference: "A-2026-0012", type: "install", startsAt: APPOINTMENT_AT, endsAt: APPOINTMENT_AT + 3_600_000, bay: 2 },
    },
    orderUrl: "https://shop.example.ca/account/orders/17",
    termsVersion: "2026-09",
    ...overrides,
  };
}

test("every kind has a category, and identity mail is auth", () => {
  for (const kind of EMAIL_KINDS) assert.ok(KIND_CATEGORY[kind], `${kind} has a category`);
  for (const kind of ["password_reset", "password_changed", "verify_email", "staff_invite", "email_change", "email_changed_notice", "account_closed"]) {
    assert.equal(KIND_CATEGORY[kind], "auth", kind);
  }
  assert.equal(KIND_CATEGORY.customer_order_not_placed, "transactional");
  assert.equal(KIND_CATEGORY.order_refused, "operational");
});

test("order confirmation: the agreement's particulars are all there", () => {
  process.env.SHOP_HST_NUMBER = "123456789 RT0001";
  const email = orderConfirmationEmail(order());
  const text = email.text;

  assert.equal(email.kind, "order_confirmation");
  assert.equal(email.orderId, 17);
  assert.equal(email.relatedRef, "FT-7K2M9Q");
  assert.equal(email.dedupeKey, "order_confirmation:17");
  assert.match(email.subject, /FT-7K2M9Q/);

  // Reference, the consumer's full name (O. Reg. 17/05), and date in Toronto time.
  assert.match(text, /Order reference\s+FT-7K2M9Q/);
  assert.match(text, /^Customer\s+Amara Osei$/m);
  assert.match(text, /Placed\s+Thursday, September 24, 2026, 2:14 p\.m\. \(Toronto time\)/);
  // Every line with quantity and price; a tire size in full.
  assert.match(text, /4 x TORCH AT-4 all-season 225\/65R17 102H/);
  assert.match(text, /FT-AT4-2256517 · \$189\.99 each · \$759\.96/);
  assert.match(text, /1 x Mount and balance/);
  // Discounts, subtotal, HST with its rate, total.
  assert.match(text, /Subtotal\s+\$858\.96/);
  assert.match(text, /of which installation\s+\$99\.00/);
  assert.match(text, /Fall changeover \(FALL25\)\s+-\$25\.00/);
  assert.match(text, /HST 13%\s+\$108\.41/);
  assert.match(text, /Total to pay in store\s+\$942\.37/);
  // The recycling fee, collected in store, spelled out.
  assert.match(text, /recycling fee, payable in store: 4 x \$5\.85 = \$23\.40, plus HST/);
  assert.match(text, /not included in the total above/);
  // Fulfilment and appointment.
  assert.match(text, /Installed at the shop/);
  assert.match(text, /Date\s+Thursday, October 1, 2026/);
  assert.match(text, /Time\s+9:00 a\.m\. – 10:00 a\.m\./);
  assert.match(text, /Booking reference\s+A-2026-0012/);
  // Cancellation, terms, link.
  assert.match(text, /CANCELLING OR CHANGING YOUR ORDER/);
  assert.match(text, new RegExp(`call the shop on ${SHOP.phone.replace(/[-]/g, "\\-")}`));
  assert.match(text, /Terms of sale\s+version 2026-09/);
  assert.match(text, /https:\/\/shop\.example\.ca\/account\/orders\/17/);
  // Seller particulars.
  assert.match(text, new RegExp(SHOP.legalName));
  assert.match(text, new RegExp(SHOP.street));
  assert.match(text, /HST registration\s+123456789 RT0001/);
});

test("order confirmation: pay in store says plainly that nothing was charged", () => {
  const email = orderConfirmationEmail(order());
  assert.match(email.subject, /nothing charged, pay in store/);
  assert.match(email.text, /Payment\s+Pay in store/);
  assert.match(email.text, /Charged today\s+\$0\.00/);
  assert.match(email.text, /Nothing has been charged\./);
  assert.match(email.text, /cancelling costs you nothing/);
  assert.doesNotMatch(email.text, /Total charged|has been charged to/);
});

test("order confirmation: a card payment shows the card and the amount taken", () => {
  const email = orderConfirmationEmail(
    order({ payment: { method: "card", brand: "Visa", last4: "4242", capturedCents: 94237 }, ecoFeeCents: 2644 }),
  );
  assert.match(email.subject, /your receipt/);
  assert.match(email.text, /Payment\s+Visa ending 4242/);
  assert.match(email.text, /Charged\s+\$942\.37/);
  assert.match(email.text, /Recycling fee \(4 tires\) \$26\.44/);
  assert.doesNotMatch(email.text, /payable in store/);
  assert.match(email.text, /^Total\s+\$942\.37$/m);
});

test("order confirmation: without an HST number the line is left out, not faked", () => {
  delete process.env.SHOP_HST_NUMBER;
  assert.equal(sellerParticulars().hstNumber, null);
  assert.doesNotMatch(orderConfirmationEmail(order()).text, /HST registration/);
});

test("order confirmation: typed text cannot break a line or the header", () => {
  const email = orderConfirmationEmail(
    order({
      reference: "FT-1\r\nBcc: x@y.z",
      lines: [{ name: "Tire\nInjected: line", sku: "S", qty: 1, unitPriceCents: 100, lineTotalCents: 100 }],
    }),
  );
  assert.doesNotMatch(email.subject, /[\r\n]/);
  assert.match(email.text, /1 x Tire Injected: line/);
});

test("order confirmation: lawyer-approved terms replace the default wording", () => {
  const email = orderConfirmationEmail(order({ cancellationTerms: ["Cancel within 48 hours for a full refund."] }));
  assert.match(email.text, /Cancel within 48 hours for a full refund\./);
  assert.doesNotMatch(email.text, /Please tell us before your appointment/);
});

test("order not placed: its own kind, and the money wording follows the hold", () => {
  const refused = customerOrderNotPlacedEmail({
    orderId: 17,
    reference: "FT-7K2M9Q",
    customerName: "Amara Osei",
    reason: "refused",
    shopMessage: "Only 2 in stock\nsorry",
    heldCard: false,
  });
  assert.equal(refused.kind, "customer_order_not_placed");
  assert.equal(refused.dedupeKey, "customer_order_not_placed:17");
  assert.match(refused.subject, /could not be filled — nothing has been charged/);
  assert.match(refused.text, /^Hello Amara,/);
  assert.match(refused.text, /The shop's system said: Only 2 in stock sorry/);
  assert.match(refused.text, /Nothing has been charged\./);
  assert.match(refused.text, /Your order\s+FT-7K2M9Q/);
  assert.doesNotMatch(refused.text, /urgent/i);

  const held = customerOrderNotPlacedEmail({ orderId: 18, reference: "FT-2", reason: "abandoned", heldCard: true });
  assert.match(held.text, /hold has been\s+released/);
  assert.doesNotMatch(held.text, /The shop's system said/);
});
