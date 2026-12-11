import type { Metadata } from "next";
import Link from "next/link";
import { desc, eq } from "drizzle-orm";

import { Button, Card, SpecBadge } from "@/components/ui";
import {
  CheckoutForm,
  type CheckoutCharges,
  type CheckoutDefaults,
} from "@/components/shop/CheckoutForm";
import { KaissaNotice } from "@/components/shop/KaissaNotice";
import { Container, PageHeader } from "@/components/shop/PageHeader";
import { PriceSummary } from "@/components/shop/PriceSummary";
import {
  appointmentTypeFor,
  needsStorageSeason,
  readCart,
} from "@/components/shop/cart";
import { getSession } from "@/components/shop/integrations";
import { availableSlots, storageSeasonOptions } from "@/components/shop/scheduling";
import { db, users, vehicles } from "@/db";
import { shopSettings } from "@/lib/kaissa/config";
import { ecoFeeFor, formatCents, percentOfBps } from "@/lib/money";

import { cartFingerprint, checkoutReadiness } from "./policy";

export const metadata: Metadata = {
  title: "Checkout",
  description: "Contact details, the vehicle and a slot in the bay. Reserve online, pay at the counter.",
};

export default async function CheckoutPage() {
  const cart = await readCart();

  if (cart.lines.length === 0 || cart.price == null) {
    return (
      <Container className="pb-s-9">
        <PageHeader
          eyebrow="Checkout"
          title="There is nothing to check out"
          lede="Your cart is empty, so there is nothing to book a bay for yet."
        />
        <div className="mt-s-6 flex flex-wrap gap-s-3">
          <Button href="/tires">Browse tires</Button>
          <Button href="/storage" variant="secondary">
            Seasonal storage
          </Button>
        </div>
      </Container>
    );
  }

  /* The cart page already refuses to link here while Kaissa has turned a line
     down, but the URL is typeable, so the gate is on this page too. The order
     action re-checks with a FRESH read before it writes anything (6.4 step 1). */
  if (cart.kaissa?.blocked) {
    return (
      <Container className="pb-s-9">
        <PageHeader
          eyebrow="Checkout"
          title="One thing to sort out first"
          lede="The shop's system has changed its mind about something in your basket since you added it."
        />
        <KaissaNotice title="Cannot check out yet" tone="attention" className="mt-s-6">
          {!cart.kaissa.reachable
            ? "We could not reach the shop's system, so we cannot promise anything in your basket is on the shelf. Nothing has been charged. Give it a minute and try again, or call the shop and we will check by hand."
            : "Your cart says which line it is. Adjust it there and come straight back — nothing has been charged and your basket is untouched."}
        </KaissaNotice>
        <div className="mt-s-6 flex flex-wrap gap-s-3">
          <Button href="/cart">Back to the cart</Button>
          <Button href="/tires" variant="secondary">
            Browse tires
          </Button>
        </div>
      </Container>
    );
  }

  /* P-004: a deployment that cannot take an order says so here, before the
     customer fills in a form placeOrder would refuse anyway. */
  const readiness = checkoutReadiness();
  if (!readiness.ok) {
    return (
      <Container className="pb-s-9">
        <PageHeader
          eyebrow="Checkout"
          title="Ordering online is paused"
          lede="Your cart is saved exactly as you left it."
        />
        <KaissaNotice title="Cannot take orders online right now" tone="attention" className="mt-s-6">
          {readiness.message}
        </KaissaNotice>
        <div className="mt-s-6 flex flex-wrap gap-s-3">
          <Button href="/cart" variant="secondary">
            Back to the cart
          </Button>
        </div>
      </Container>
    );
  }

  const session = await getSession();
  const appointmentType = appointmentTypeFor(cart.lines);
  const wantsStorage = needsStorageSeason(cart.lines);

  /* The recycling fee and its HST are collected at the counter, so the total
     payable is shown with and without them (P-023). */
  const inStoreFeesCents =
    ecoFeeFor(cart.tireCount) + percentOfBps(ecoFeeFor(cart.tireCount), shopSettings().taxRateBps);
  const charges: CheckoutCharges = {
    payInStore: !readiness.provider.holdsFunds,
    orderTotalCents: cart.price.totalCents,
    tireCount: cart.tireCount,
    inStoreFeesCents,
    totalWithFeesCents: cart.price.totalCents + inStoreFeesCents,
  };

  const [slots, account, savedVehicle] = await Promise.all([
    appointmentType ? availableSlots(14) : Promise.resolve([]),
    session
      ? db
          .select({ phone: users.phone })
          .from(users)
          .where(eq(users.id, session.id))
          .limit(1)
      : Promise.resolve([]),
    session
      ? db
          .select()
          .from(vehicles)
          .where(eq(vehicles.userId, session.id))
          .orderBy(desc(vehicles.isDefault), desc(vehicles.updatedAt))
          .limit(1)
      : Promise.resolve([]),
  ]);

  const vehicle = savedVehicle[0];
  const defaults: CheckoutDefaults = {
    name: session?.name ?? "",
    email: session?.email ?? "",
    phone: account[0]?.phone ?? "",
    vehicleYear: vehicle ? String(vehicle.year) : "",
    vehicleMake: vehicle?.make ?? "",
    vehicleModel: vehicle?.model ?? "",
    vehicleTrim: vehicle?.trim ?? "",
  };

  return (
    <Container className="pb-s-9">
      <PageHeader
        eyebrow="Checkout"
        title="Book the work"
        lede={
          charges.payInStore
            ? "Contact details, the car and a slot. We hold the bay the moment you place the order, and you pay at the counter."
            : "Contact details, the car and a slot. We hold the bay the moment you place the order."
        }
      />

      <div className="mt-s-6 grid gap-s-6 lg:grid-cols-[minmax(0,1fr)_380px] lg:gap-s-7">
        <div>
          {!session ? (
            <Card className="mb-s-6 flex flex-wrap items-center justify-between gap-s-4">
              <p className="max-w-[52ch] text-small text-steel">
                Ordering as a guest. Sign in or create an account first and the order, the
                appointment and any storage contract land on your account where you can see them.
                Your cart comes with you.
              </p>
              {/* Both carry next=/checkout: signing in from here has to come back
                  to the order in progress, not strand the customer on /account. */}
              <div className="flex flex-wrap items-center gap-s-2">
                <Button href="/login?next=%2Fcheckout" variant="secondary">
                  Sign in
                </Button>
                <Button href="/register?next=%2Fcheckout" variant="ghost">
                  Create an account
                </Button>
              </div>
            </Card>
          ) : null}

          <CheckoutForm
            defaults={defaults}
            slots={slots}
            appointmentType={appointmentType}
            storageSeasons={wantsStorage ? storageSeasonOptions() : []}
            signedIn={Boolean(session)}
            charges={charges}
            seen={{ fingerprint: cartFingerprint(cart), totalCents: cart.price.totalCents }}
            termsVersion={readiness.termsVersion}
            pickup={cart.fulfilment === "pickup" && appointmentType == null}
          />
        </div>

        <div className="flex flex-col gap-s-5 lg:sticky lg:top-[88px] lg:self-start">
          <PriceSummary
            price={cart.price}
            tireCount={cart.tireCount}
            degraded={cart.degraded}
            heading="What you are booking"
            footer={
              <Link
                href="/cart"
                className="font-mono text-[12px] tracking-[0.08em] text-steel uppercase underline underline-offset-4 transition-colors hover:text-torch"
              >
                Change the cart
              </Link>
            }
          />

          <Card className="flex flex-col gap-s-3">
            <h2 className="font-mono text-mono-label text-steel uppercase">In this order</h2>
            <ul className="flex flex-col gap-s-3">
              {cart.lines.map((line) => (
                <li key={line.id} className="flex items-start justify-between gap-s-3">
                  <span className="min-w-0">
                    <span className="block text-small text-chrome">{line.name}</span>
                    {line.sizeCode ? (
                      <SpecBadge
                        label="Size"
                        value={line.sizeCode}
                        chamfered
                        className="mt-s-1"
                      />
                    ) : null}
                  </span>
                  <span className="shrink-0 text-right font-mono text-[13px] text-steel tabular-nums">
                    ×{line.qty}
                    <span className="block text-chrome">
                      {formatCents(line.unitPriceCents * line.qty)}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          </Card>
        </div>
      </div>
    </Container>
  );
}
