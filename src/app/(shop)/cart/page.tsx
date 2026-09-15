import type { Metadata } from "next";
import Link from "next/link";

import { Button, Card } from "@/components/ui";
import { CartLineRow } from "@/components/shop/CartLineRow";
import { CouponForm, type CouponView } from "@/components/shop/CouponForm";
import { FulfilmentPicker } from "@/components/shop/FulfilmentPicker";
import { KaissaNotice } from "@/components/shop/KaissaNotice";
import { Container, PageHeader } from "@/components/shop/PageHeader";
import { PriceSummary } from "@/components/shop/PriceSummary";
import { needsAppointment, needsStorageSeason, readCart } from "@/components/shop/cart";
import { appliedDiscounts } from "@/components/shop/pricing-view";

export const metadata: Metadata = {
  title: "Your cart",
  description: "Review your tires, fitting and storage before you book a slot.",
};

export default async function CartPage() {
  const cart = await readCart();

  if (cart.lines.length === 0 || cart.price == null) {
    return (
      <Container className="pb-s-9">
        <PageHeader
          eyebrow="Cart"
          title="Your cart is empty"
          lede="Nothing in the basket yet. Start with the size on the sidewall, or tell us the vehicle and we will work it out."
        />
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
                  Demo checkout. No card is collected and no payment is processed.
                </p>
              </div>
            }
          />
        </div>
      </div>
    </Container>
  );
}
