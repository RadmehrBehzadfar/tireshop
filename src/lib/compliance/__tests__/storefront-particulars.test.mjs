/**
 * What every storefront page must show or must not say, checked on the
 * source (the components are TSX, which plain `node --test` cannot run), and
 * the privacy-officer half of the particulars check, run for real.
 *
 *   node --test src/lib/compliance/__tests__/storefront-particulars.test.mjs
 *
 * P-009  the legal documents are linked from every storefront page, and the
 *        privacy officer is configured before production boots
 * P-008  no hard-coded phone number is left on a customer page
 * P-069  a tire with no brand is never shown as the shop's own brand
 * P-059  the storefront layout's own reads fail soft
 */

import "../../../test/setup.mjs";

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const { SHOP, shopParticularsProblems } = await import("@/components/shop/shop-info");
const { LEGAL_DOCUMENTS } = await import("@/lib/compliance/legal");

const source = (relative) => readFileSync(new URL(`../../../${relative}`, import.meta.url), "utf8");

const COMPLETE = {
  legalName: "Example Tire Service Inc.",
  street: "12 Example Road",
  city: "Markham",
  postalCode: "L3R 1A1",
  phone: "905-477-2210",
  email: "hello@example-tire.ca",
  hstNumber: "123456789 RT0001",
  privacyOfficer: "Jane Example, Owner",
  privacyEmail: "privacy@example-tire.ca",
};

test("the footer links every legal document at the path it is served from", () => {
  const footer = source("components/shop/Footer.tsx");
  for (const document of Object.values(LEGAL_DOCUMENTS)) {
    assert.ok(footer.includes(`href: "${document.path}"`), `the footer links ${document.path}`);
  }
});

test("the footer says 'demo' only on a demo, links the demo inbox there, and never claims no payment is processed", () => {
  const footer = source("components/shop/Footer.tsx");
  assert.doesNotMatch(footer, /no payment is processed/i);
  assert.match(footer, /pay in store/i);
  // The demo line and its inbox link sit inside the `demo ?` branch, and nowhere else.
  const demoBranch = /\{demo \? \(([\s\S]*?)\) : null\}/.exec(footer)?.[1];
  assert.ok(demoBranch, "the demo line is conditional");
  assert.match(demoBranch, /href="\/demo\/inbox"/);
  assert.equal(footer.split("/demo/inbox").length - 1, 1, "the inbox is linked only from the demo line");
  assert.equal((footer.match(/Demo shop/g) ?? []).length, 1);
  // The server layout decides, because isDemo() is server-only.
  assert.match(source("app/(shop)/layout.tsx"), /<Footer demo=\{isDemo\(\)\} \/>/);
});

test("the storefront layout's cart count, menu and session reads fail soft, rethrowing Next's own control flow", () => {
  const layout = source("app/(shop)/layout.tsx");
  for (const event of ["shop.layout.cart_count_failed", "shop.layout.categories_failed", "shop.layout.session_failed"]) {
    assert.ok(layout.includes(`softly("${event}"`), event);
  }
  assert.match(layout, /unstable_rethrow\(error\);\s*log\.error/);
});

test("no customer page carries a hard-coded shop phone number or the retired brand as a fallback", () => {
  const storage = source("app/account/storage/page.tsx");
  assert.doesNotMatch(storage, /555-01\d\d/);
  assert.match(storage, /SHOP\.phoneHref/);
  assert.match(storage, /\{SHOP\.phone\}/);
  for (const file of ["components/shop/ProductCard.tsx", "app/(shop)/page.tsx", "app/(shop)/tires/[sku]/page.tsx"]) {
    assert.doesNotMatch(source(file), /brandName \?\? "Fahrenheit"/, file);
  }
});

test("the privacy officer and their email are required before production boots", () => {
  assert.deepEqual(shopParticularsProblems(COMPLETE), []);
  const withoutPrivacy = { ...COMPLETE };
  delete withoutPrivacy.privacyOfficer;
  delete withoutPrivacy.privacyEmail;
  const missing = shopParticularsProblems(withoutPrivacy).join("\n");
  assert.match(missing, /NEXT_PUBLIC_SHOP_PRIVACY_OFFICER and NEXT_PUBLIC_SHOP_PRIVACY_EMAIL are not set/);
  assert.match(shopParticularsProblems({ ...COMPLETE, privacyOfficer: null }).join("\n"), /NEXT_PUBLIC_SHOP_PRIVACY_OFFICER is not set/);
  assert.match(shopParticularsProblems({ ...COMPLETE, privacyEmail: "not an address" }).join("\n"), /PRIVACY_EMAIL is not an email address/);
  assert.match(shopParticularsProblems({ ...COMPLETE, privacyEmail: "privacy@fahrenheittire.ca" }).join("\n"), /retired business name/);
  // The development build (nothing configured) names them too.
  assert.match(shopParticularsProblems().join("\n"), /NEXT_PUBLIC_SHOP_PRIVACY_OFFICER/);
  // Unset, SHOP has no officer to show, and privacy mail falls back to the shop's address.
  assert.equal(SHOP.privacyOfficer, null);
  assert.equal(SHOP.privacyEmail, SHOP.email);
});

test("P-059: a failing shop or account page keeps its chrome: each has its own boundary, with a retry and the shop's phone", () => {
  for (const [file, home] of [["app/(shop)/error.tsx", 'href="/"'], ["app/account/error.tsx", 'href="/account"']]) {
    const boundary = source(file);
    assert.match(boundary, /^"use client";/, `${file} is a client error boundary`);
    assert.match(boundary, /onClick=\{\(\) => retry\(\)\}/, `${file} retries (refresh, then re-render)`);
    assert.ok(boundary.includes(home), `${file} offers a way out`);
    assert.match(boundary, /SHOP\.phoneHref/, `${file} gives the phone number`);
    assert.match(boundary, /error\.digest/, `${file} shows the log reference`);
    // Rendered inside the segment's layout, so it draws no page shell of its own.
    assert.doesNotMatch(boundary, /<html|<body|min-h-screen|<Logo/, `${file} relies on the layout around it`);
    assert.equal((boundary.match(/<Button(?![^>]*variant="secondary")/g) ?? []).length, 1, `${file}: one primary button`);
  }
});

test("the register form's small print lines up on spacing tokens, not a pixel value", () => {
  const form = source("components/auth/RegisterForm.tsx");
  assert.doesNotMatch(form, /ml-\[28px\]/);
  assert.match(form, /<span aria-hidden="true" className="w-s-4 shrink-0" \/>/);
});
