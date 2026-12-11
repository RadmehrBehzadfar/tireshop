import type { Metadata } from "next";
import Link from "next/link";
import { and, eq } from "drizzle-orm";

import { restoreStrandedCart } from "@/app/(shop)/actions";
import { Button, Card } from "@/components/ui";
import { CartLineRow } from "@/components/shop/CartLineRow";
import { CouponForm, type CouponView } from "@/components/shop/CouponForm";
import { FulfilmentPicker } from "@/components/shop/FulfilmentPicker";
import { KaissaNotice } from "@/components/shop/KaissaNotice";
import { Container, PageHeader } from "@/components/shop/PageHeader";
import { PriceSummary } from "@/components/shop/PriceSummary";
import {
  cartIdentityFilter,
  needsAppointment,
  needsStorageSeason,
  readCart,
  readCartToken,
} from "@/components/shop/cart";
import { getSession } from "@/components/shop/integrations";
import { appliedDiscounts } from "@/components/shop/pricing-view";
import { carts, db, orders } from "@/db";
import { retentionPolicy } from "@/lib/jobs/retention-policy";

import { checkoutPaysInStore } from "../checkout/policy";

export const metadata: Metadata = {
  title: "Your cart",
  description: "Review your tires, fitting and storage before you book a slot.",
};

/**
 * A basket this browser cannot see because a checkout claimed it (P-035):
 *   placed    the checkout died, but the order it made stands — say so, with
 *             its reference, and never offer the basket for a second order (G)
 *   running   that checkout may still be going
 *   stranded  the claim is older than any checkout can run and nothing was
 *             ordered: the basket can be handed back
 */
type ClaimedBasket = { kind: "placed"; reference: string } | { kind: "running" } | { kind: "stranded" };

async function claimedBasket(): Promise<ClaimedBasket | null> {
  const token = await readCartToken();
  if (!token) return null;
  const session = await getSession();
  const [row] = await db
    .select({
      status: carts.status,
      claimedAt: carts.checkoutClaimedAt,
      updatedAt: carts.updatedAt,
      reference: orders.reference,
      orderStatus: orders.status,
    })
    .from(carts)
    .leftJoin(orders, eq(orders.id, carts.convertedOrderId))
    .where(and(eq(carts.token, token), cartIdentityFilter(session?.id ?? null)))
    .limit(1);
  if (row?.status !== "checking_out") return null;
  const stale = Date.now() - (row.claimedAt ?? row.updatedAt) > retentionPolicy().checkoutClaimStaleMs;
  if (!stale) return { kind: "running" };
  if (row.reference && row.orderStatus !== "cancelled") return { kind: "placed", reference: row.reference };
  return { kind: "stranded" };
}

export default async function CartPage() {
  const cart = await readCart();

  if (cart.lines.length === 0 || cart.price == null) {
    const claimed = await claimedBasket();
    return (
      <Container className="pb-s-9">
        <PageHeader
          eyebrow="Cart"
          title="Your cart is empty"
          lede="Nothing in the basket yet. Start with the size on the sidewall, or tell us the vehicle and we will work it out."
        />
        {claimed?.kind === "running" ? (
          <KaissaNotice title="An order is being placed" className="mt-s-6">
            An order from this basket is going through right now. Watch for the confirmation; if
            none arrives in the next few minutes, call the shop before ordering again.
          </KaissaNotice>
        ) : claimed?.kind === "placed" ? (
          <KaissaNotice title="Your order went through" className="mt-s-6">
            <p>
              The page closed before it could say so, but the shop has your order:{" "}
              <span className="font-mono text-chrome">{claimed.reference}</span>. Your confirmation
              email has the details. Quote the reference if you call — please do not order the same
              things again.
            </p>
            <form action={restoreStrandedCart} className="mt-s-3">
              <Button type="submit" variant="secondary" size="sm">
                Start a new basket
              </Button>
            </form>
          </KaissaNotice>
        ) : claimed?.kind === "stranded" ? (
          <KaissaNotice title="Your last checkout did not finish" tone="attention" className="mt-s-6">
            <p>
              Nothing was ordered and nothing was charged. Your basket is still here — bring it back
              and carry on.
            </p>
            <form action={restoreStrandedCart} className="mt-s-3">
              <Button type="submit" variant="secondary" size="sm">
                Bring the basket back
              </Button>
            </form>
          </KaissaNotice>
        ) : null}
        <div className="mt-s-6 flex flex-wrap gap-s-3">
          <Button href="/fitment">Find my size</Button>
          <Button href="/tires" variant="secondary">
            Browse the catalogue
          </Button>
          <Button href="/storage" variant="ghost">
            Seasonal storage
          </Button>
        </div>
      </Container>
    );
  }

  const price = cart.price;
  const pricedBySku = new Map(price.lines.map((line) => [line.sku, line]));
  const applied = appliedDiscounts(price);

  const couponViews: CouponView[] = cart.couponCodes.map((code) => {
    const rejection = price.rejectedCodes.find((entry) => entry.code === code);
    if (rejection) return { code, detail: rejection.reason, applied: false };
    const hit = applied.find((discount) => discount.code === code);
    return {
      code,
      detail: hit ? hit.label : "Accepted. It has not moved this order's total.",
      applied: Boolean(hit),
    };
  });

  const willBook = needsAppointment(cart.lines);
  const willStore = needsStorageSeason(cart.lines);

  /* Section 6.3. The rows themselves say which line is the problem; this is
     the one line that explains why the Checkout button is not there. */
  const kaissa = cart.kaissa;
  const blockMessage = !kaissa?.blocked
    ? null
    : !kaissa.reachable
      ? "We could not reach the shop's system, so we cannot confirm any of this is on the shelf. Give it a minute and reload, or call the shop and we will check by hand."
      : kaissa.unavailableSkus.length > 0
        ? "One of these is no longer for sale online. Take it off and the rest of the order can go through."
        : "We have fewer of one of these than your basket asks for. Bring the quantity down and the order can go through.";

  return (
    <Container className="pb-s-9">
      <PageHeader
        eyebrow="Cart"
        title="Your cart"
        lede={
          willBook
            ? "Pick a slot at checkout and we will have a bay and a tech waiting."
            : "Everything here is priced before tax. HST is itemised in the summary; Ontario's tire recycling fee is charged in store."
        }
      />

      <div className="mt-s-6 grid gap-s-6 lg:grid-cols-[minmax(0,1fr)_380px] lg:gap-s-7">
        <div className="flex flex-col gap-s-5">
          <FulfilmentPicker current={cart.fulfilment} />

          <ul className="flex flex-col border-t border-edge">
            {cart.lines.map((line) => (
              <CartLineRow key={line.id} line={line} priced={pricedBySku.get(line.sku)} />
            ))}
          </ul>

          <div className="flex flex-wrap items-center justify-between gap-s-4">
            <Link
              href="/tires"
              className="font-mono text-[12px] tracking-[0.08em] text-steel uppercase underline underline-offset-4 transition-colors hover:text-torch"
            >
              Keep shopping
            </Link>
            <p className="font-mono text-[12px] tracking-[0.08em] text-steel uppercase">
              {cart.tireCount > 0 ? (
                <>
                  <span className="text-chrome">{cart.tireCount}</span>{" "}
                  {cart.tireCount === 1 ? "tire" : "tires"}
                </>
              ) : (
                "Service only"
              )}
            </p>
          </div>

          {willStore ? (
            <Card className="flex flex-col gap-s-2">
              <h2 className="font-display text-subhead text-chrome">
                Storage season chosen at checkout
              </h2>
              <p className="text-small text-steel">
                You pick which season we rack the set for on the next page. We photograph and tag
                every set on intake, and you get the bay number on your confirmation.
              </p>
            </Card>
          ) : null}
        </div>

        <div className="lg:sticky lg:top-[88px] lg:self-start">
          <PriceSummary
            price={price}
            tireCount={cart.tireCount}
            degraded={cart.degraded}
            footer={
              <div className="flex flex-col gap-s-4">
                <CouponForm codes={couponViews} />
                {blockMessage ? (
                  <KaissaNotice title="Cannot check out yet" tone="attention">
                    {blockMessage}
                  </KaissaNotice>
                ) : (
                  <Button href="/checkout">Checkout</Button>
                )}
                <p className="text-small text-steel">
                  {checkoutPaysInStore()
                    ? "Reserve online, pay at the counter. No card is asked for and nothing is charged online."
                    : "Your card is held when you order and charged once the shop confirms it."}
                </p>
              </div>
            }
          />
        </div>
      </div>
    </Container>
  );
}
