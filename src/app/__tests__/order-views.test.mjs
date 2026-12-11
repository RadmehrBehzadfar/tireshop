/**
 * What the two order screens are allowed to say.
 *
 * Two findings sit behind this file:
 *
 *  1. The confirmation page rendered the customer's name, email and phone to
 *     anyone holding the order reference. The website is the only holder of
 *     that phone number — the Kaissa spec (section 8) deliberately keeps it
 *     out of the POS — so a reference must buy the order and nothing about
 *     the person who placed it.
 *  2. The admin order screen printed "Tire recycling fee $0.00" on every web
 *     order, because web orders carry `eco_fee_cents` 0 by client decision:
 *     the Ontario fee is collected at the counter. The screen counter staff
 *     work from was telling them there was nothing to take.
 *
 * Both are rendering rules inside Next server components, and a `.tsx` module
 * cannot be imported here: `node --test` strips types but does not transform
 * JSX. So the arithmetic is tested against the real money module, and the two
 * rendering rules are asserted against the page source — enough to catch
 * exactly these two mistakes returning. The end-to-end proof (signed out,
 * signed in as the owning customer, and as the owner in admin) is a Playwright
 * run against the dev server; it cannot live in `node --test` because it needs
 * a server and a browser.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import "../../lib/admin/__tests__/setup.mjs";

const money = await import("@/lib/money");

const CONFIRMATION = new URL(
  "../(shop)/checkout/confirmation/[ref]/page.tsx",
  import.meta.url,
);
const ADMIN_ORDER = new URL("../admin/orders/[id]/page.tsx", import.meta.url);

const confirmation = readFileSync(CONFIRMATION, "utf8");
const adminOrder = readFileSync(ADMIN_ORDER, "utf8");

/** The `db.select({...})` a bare reference is allowed to run. */
const baseSelect = /const \[order\] = await db\s*\.select\(\{([\s\S]*?)\}\)/.exec(confirmation);
/** The one query that may read personal columns. */
const ownedSelect = /const \[owned\] =([\s\S]*?)\.limit\(1\);/.exec(confirmation);

describe("confirmation page: a reference buys the order, not the customer", () => {
  test("the read a bare reference performs selects no personal column", () => {
    assert.ok(baseSelect, "the order read is no longer a select with an explicit column list");
    const columns = baseSelect[1];
    for (const column of ["name", "email", "phone", "userId", "vehicleId", "addressId"]) {
      assert.ok(
        !new RegExp(`orders\\.${column}\\b`).test(columns),
        `orders.${column} is selected by the read that any reference can make`,
      );
    }
    // And it still fetches what the page owes a guest who just checked out.
    for (const column of ["reference", "status", "placedAt", "subtotalCents", "totalCents"]) {
      assert.match(columns, new RegExp(`orders\\.${column}\\b`));
    }
  });

  test("personal columns come back only from a query filtered by the session's user id", () => {
    assert.ok(ownedSelect, "the ownership-scoped query is gone");
    const query = ownedSelect[1];
    assert.match(query, /orders\.name/);
    assert.match(query, /orders\.email/);
    assert.match(query, /orders\.phone/);
    // The ownership test is in the WHERE clause, not a comparison afterwards.
    assert.match(query, /eq\(orders\.userId, session\.id\)/);
    assert.match(query, /and\(/);
    assert.match(query, /session == null/, "a signed-out visitor must not run the personal query");
  });

  test("no personal field is rendered from the unscoped row", () => {
    assert.ok(
      !/\border\.(name|email|phone)\b/.test(confirmation),
      "the page still reads a personal field off the reference-only order row",
    );
  });

  test("hidden details are explained, with a sign-in link back to this page", () => {
    assert.match(confirmation, /Name, email and phone are hidden here\./);
    assert.match(confirmation, /\/login\?next=\$\{encodeURIComponent\(/);
    assert.match(confirmation, /Sign in/);
  });

  test("a reference the storefront did not issue still opens only for its own customer", () => {
    // P-080: a reference alone opens nothing. A guest needs the token from their own link.
    assert.match(confirmation, /await confirmationPermission\(\{ reference, key, session \}\)/);
    assert.doesNotMatch(confirmation, /startsWith\("F[HT]-"\)/);
    assert.match(confirmation, /if \(!permitted\) notFound\(\);/);
  });
});

describe("admin order page: the recycling fee is money to collect", () => {
  const bill = /<Section title="The bill"([\s\S]*?)<\/Section>/.exec(adminOrder);

  test("the fee row that says a figure was charged is guarded by a real charge", () => {
    assert.ok(bill, "the bill section is gone");
    assert.match(bill[1], /order\.ecoFeeCents > 0 \?/);
    assert.match(bill[1], /hint="Charged per tire, itself taxable\."/);
  });

  test("a web order shows what is still to collect, from the per-tire rate", () => {
    assert.match(
      adminOrder,
      /const ecoFeeToCollectCents = order\.ecoFeeCents === 0 \? ecoFeeFor\(tireCount\) : 0;/,
    );
    assert.match(adminOrder, /line\.kind === "tire"/);
    assert.match(bill[1], /ecoFeeToCollectCents > 0 \?/);
    assert.match(bill[1], /to collect in store/);
    // formatStoredCents: the admin's uncapped formatter (src/lib/admin/status.ts).
    assert.match(bill[1], /format(Stored)?Cents\(ecoFeeToCollectCents\)/);
    assert.match(bill[1], /format(Stored)?Cents\(ECO_FEE_CENTS_PER_TIRE\)/);
    assert.match(bill[1], /plus HST/);
  });

  test("an order with no tires shows no recycling fee row at all", () => {
    // Both branches are conditional and the chain ends in null, so a
    // storage-only order (eco fee 0, no tires) renders nothing.
    assert.match(bill[1], /\) : null\}/);
    assert.equal(money.ecoFeeFor(0), 0);
  });
});

describe("the figure on the screen", () => {
  test("a set of four is $23.40 plus HST", () => {
    assert.equal(money.ECO_FEE_CENTS_PER_TIRE, 585);
    assert.equal(money.ecoFeeFor(4), 2340);
    assert.equal(money.formatCents(money.ecoFeeFor(4)), "$23.40");
    assert.equal(money.formatCents(money.ECO_FEE_CENTS_PER_TIRE), "$5.85");
  });

  test("it is integer cents, never a float", () => {
    assert.equal(money.ecoFeeFor(1), 585);
    assert.equal(money.ecoFeeFor(6), 3510);
    assert.throws(() => money.ecoFeeFor(2.5), TypeError);
  });
});
