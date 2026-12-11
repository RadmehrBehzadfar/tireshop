/**
 * The shop's particulars and the check that stops a live site showing the
 * development placeholders (P-008). This file runs with NO NEXT_PUBLIC_SHOP_*
 * set, so SHOP holds the development values; boot.test.mjs covers a
 * configured build.
 */

import "../../../test/setup.mjs";

import assert from "node:assert/strict";
import { test } from "node:test";

const { ADDRESS_LINES, SHOP, shopParticularsProblems } = await import("@/components/shop/shop-info");

const REAL = {
  privacyOfficer: "Jane Example, Owner",
  privacyEmail: "privacy@example-tire.ca",
  legalName: "Example Tire Service Inc.",
  street: "12 Example Road",
  city: "Markham",
  postalCode: "L3R 1A1",
  phone: "905-477-2210",
  email: "hello@example-tire.ca",
  hstNumber: "123456789 RT0001",
};

test("with nothing configured, SHOP carries the development values it always had", () => {
  assert.equal(SHOP.legalName, "BandB");
  assert.equal(SHOP.operatingName, "BandB");
  assert.equal(SHOP.phone, "905-555-0100");
  assert.equal(SHOP.phoneHref, "tel:+19055550100");
  assert.equal(SHOP.email, "shop@bandbtire.ca");
  assert.equal(SHOP.hstNumber, null);
  assert.deepEqual([...ADDRESS_LINES], ["1180 Rodick Road, Unit 4", "Markham, ON L3R 8E1"]);
});

test("the development build is reported: every unset particular, and the missing HST number", () => {
  const problems = shopParticularsProblems();
  const joined = problems.join("\n");
  for (const name of [
    "NEXT_PUBLIC_SHOP_LEGAL_NAME",
    "NEXT_PUBLIC_SHOP_STREET",
    "NEXT_PUBLIC_SHOP_PHONE",
    "NEXT_PUBLIC_SHOP_EMAIL",
    "NEXT_PUBLIC_SHOP_HST_NUMBER",
  ]) {
    assert.match(joined, new RegExp(name), `${name} is named`);
  }
});

test("real particulars pass", () => {
  assert.deepEqual(shopParticularsProblems(REAL), []);
});

test("a fictional 555-01xx phone is refused, even when set explicitly", () => {
  for (const phone of ["905-555-0100", "(416) 555-0199", "+1 905 555 0142"]) {
    const problems = shopParticularsProblems({ ...REAL, phone });
    assert.ok(problems.some((p) => /fictional 555-01xx/.test(p)), phone);
  }
  // 555 outside the reserved 01xx block is a real exchange in some areas.
  assert.deepEqual(shopParticularsProblems({ ...REAL, phone: "905-555-1234" }), []);
});

test("the retired domain is refused", () => {
  const problems = shopParticularsProblems({ ...REAL, email: "shop@fahrenheittire.ca" });
  assert.ok(problems.some((p) => /fahrenheittire\.ca/.test(p)));
});

test("the HST number must be present and well formed; the server-side spelling counts", () => {
  assert.ok(shopParticularsProblems({ ...REAL, hstNumber: null }).some((p) => /HST_NUMBER is not set/.test(p)));
  assert.ok(shopParticularsProblems({ ...REAL, hstNumber: "12345" }).some((p) => /not in the form/.test(p)));
  assert.deepEqual(shopParticularsProblems({ ...REAL, hstNumber: null }, "123456789RT0001"), []);
});

test("a phone that is not ten digits is refused", () => {
  assert.ok(shopParticularsProblems({ ...REAL, phone: "477-2210" }).some((p) => /ten-digit/.test(p)));
});
