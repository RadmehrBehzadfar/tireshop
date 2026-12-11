import type { Metadata } from "next";
import Link from "next/link";

import { Button, Card, Rule, SpecBadge } from "@/components/ui";
import { Odometer } from "@/components/motion/Odometer";
import { TireViewer } from "@/components/tire/TireViewer";
import { AddServiceButton } from "@/components/shop/AddServiceButton";
import { Container, PageHeader, SectionHeader } from "@/components/shop/PageHeader";
import { loadServices } from "@/components/shop/catalogue";
import { SERVICE_SKU } from "@/components/shop/cart";
import { storageSeasonOptions } from "@/components/shop/scheduling";
import { bookAndGoToCart } from "@/app/(shop)/actions";
import { formatCents } from "@/lib/money";

export const metadata: Metadata = {
  title: "Seasonal tire storage",
  description:
    "We wash, inspect, photograph, tag and rack your off-season set in a heated indoor bay in Markham, and call you when the weather turns. You never carry a tire again.",
};

const STEPS = [
  {
    index: "01",
    title: "You drop the set off",
    body: "Booked online, in and out in about twenty minutes. Or leave the car overnight in the fenced lot and we start at seven.",
  },
  {
    index: "02",
    title: "We wash, measure and photograph",
    body: "Every tire is cleaned, the tread depth is measured in 32nds and written down, and the set is photographed before it goes into the bag.",
  },
  {
    index: "03",
    title: "It goes on a numbered rack",
    body: "Heated indoor bay, not a shipping container in the yard. Your set gets a bay number like B-14-03 and it is on your account.",
  },
  {
    index: "04",
    title: "We call you when it turns",
    body: "First hard frost warning, first run of warm nights — we call before the queue starts, not after. You book the swap and the set is already out and waiting.",
  },
];

const INCLUDED = [
  "Washed and tread-depth checked at intake, with the numbers on your record",
  "Heated, dry, indoor bay with camera coverage",
  "Covered against fire and theft while the set is in our care",
  "Photographed and tagged with a bay number you can look up",
  "A call before the changeover queue starts, not after",
];

export default async function StoragePage() {
  const services = await loadServices();
  const storage = services.find((service) => service.sku === SERVICE_SKU.storage);
  const bundle = services.find((service) => service.sku === SERVICE_SKU.storageBundle);
  const changeover = services.find((service) => service.sku === SERVICE_SKU.changeover);
  const seasons = storageSeasonOptions();

  const separateCents =
    storage && changeover ? storage.priceCents + changeover.priceCents * 4 : null;
  const bundleSaving =
    bundle && separateCents != null ? separateCents - bundle.priceCents : null;

  return (
    <Container className="pb-s-9">
      <PageHeader
        eyebrow="The recurring one"
        title="You never carry a tire again"
        lede="Eight tires will not fit in a condo locker and they should not live on a balcony. Give us the set you are not running and we will wash it, measure it, rack it indoors and call you when the weather turns."
      />

      <div className="mt-s-6 grid gap-s-6 lg:grid-cols-[minmax(0,1fr)_420px] lg:gap-s-7">
        <div className="border border-edge bg-panel chamfer-14">
          <TireViewer pattern="touring" height={420} interactive={false} autoRotate className="chamfer-14" />
          <div className="border-t border-edge px-s-5 py-s-3">
            <p className="font-mono text-[11px] tracking-[0.18em] text-steel uppercase">
              Your summer set, off the car and on our rack until April
            </p>
          </div>
        </div>

        <div className="flex flex-col gap-s-4">
          {bundle ? (
            <Card className="flex flex-col gap-s-4">
              <div className="flex flex-wrap items-baseline justify-between gap-s-3">
                <h2 className="font-display text-subhead text-chrome">{bundle.name}</h2>
                <span className="font-mono text-[11px] tracking-[0.18em] text-torch uppercase">
                  Most taken
                </span>
              </div>
              <p className="text-small text-steel">{bundle.blurb}</p>
              <div className="flex flex-wrap items-baseline gap-s-3">
                <Odometer
                  value={formatCents(bundle.priceCents)}
                  delay={300}
                  className="font-mono text-[28px] leading-[30px] font-medium text-chrome"
                />
                <span className="font-mono text-[12px] tracking-[0.08em] text-steel uppercase">
                  {bundle.unit}
                </span>
              </div>
              {separateCents != null && bundleSaving != null && bundleSaving > 0 ? (
                <p className="font-mono text-[12px] tracking-[0.08em] text-steel uppercase">
                  Booked separately {formatCents(separateCents)} —{" "}
                  <span className="text-torch">save {formatCents(bundleSaving)}</span>
                </p>
              ) : null}
              <ul className="flex flex-col gap-s-1">
                {bundle.features.map((feature) => (
                  <li key={feature} className="flex gap-s-3 text-small text-steel">
                    <span aria-hidden="true" className="mt-[9px] h-[2px] w-[10px] shrink-0 bg-torch" />
                    <span>{feature}</span>
                  </li>
                ))}
              </ul>
              <form action={bookAndGoToCart}>
                <input type="hidden" name="sku" value={bundle.sku} />
                <input type="hidden" name="qty" value="1" />
                <Button type="submit">Reserve a season</Button>
              </form>
              <p className="text-small text-steel">
                You choose which season we are racking for at checkout. Nothing is charged here —
                this is a demo storefront.
              </p>
            </Card>
          ) : null}

          {storage ? (
            <Card className="flex flex-col gap-s-3">
              <div className="flex flex-wrap items-baseline justify-between gap-s-3">
                <h2 className="font-display text-subhead text-chrome">{storage.name}</h2>
                <span className="font-mono text-mono-spec text-chrome">
                  {formatCents(storage.priceCents)}
                </span>
              </div>
              <p className="text-small text-steel">
                Storage on its own, if you are having the changeover done elsewhere or you swap them
                yourself.
              </p>
              <AddServiceButton
                sku={storage.sku}
                label="Add storage only"
                srLabel={storage.name}
              />
            </Card>
          ) : null}
        </div>
      </div>

      <section className="mt-s-8">
        <SectionHeader
          index="01"
          title="How it works"
          description="Four steps, and only the first one needs you to be here."
        />
        <ol className="mt-s-5 grid gap-s-4 md:grid-cols-2 xl:grid-cols-4">
          {STEPS.map((step) => (
            <li key={step.index}>
              <Card className="flex h-full flex-col gap-s-3">
                <span className="font-mono text-[12px] tracking-[0.08em] text-torch">
                  {step.index}
                </span>
                <h3 className="font-display text-subhead text-chrome">{step.title}</h3>
                <p className="text-small text-steel">{step.body}</p>
              </Card>
            </li>
          ))}
        </ol>
      </section>

      <section className="mt-s-8 grid gap-s-6 lg:grid-cols-2 lg:gap-s-7">
        <div>
          <SectionHeader
            index="02"
            title="What the fee covers"
            description="Everything below is included in the season price. There is nothing else to pay when you collect."
          />
          <ul className="mt-s-5 flex flex-col gap-s-3">
            {INCLUDED.map((item) => (
              <li key={item} className="flex gap-s-3 text-body text-steel">
                <span aria-hidden="true" className="mt-[11px] h-[2px] w-[12px] shrink-0 bg-torch" />
                <span className="max-w-[52ch]">{item}</span>
              </li>
            ))}
          </ul>
        </div>

        <div>
          <SectionHeader
            index="03"
            title="Seasons you can book"
            description="A season runs from one changeover to the next. Book either one now."
          />
          <ul className="mt-s-5 flex flex-col gap-s-3">
            {seasons.map((season) => (
              <li key={season.key}>
                <Card className="flex flex-col gap-s-2">
                  <div className="flex flex-wrap items-center gap-s-3">
                    <SpecBadge
                      label="Racked"
                      value={season.season === "summer" ? "Summer set" : "Winter set"}
                      chamfered
                    />
                  </div>
                  <h3 className="font-display text-subhead text-chrome">{season.label}</h3>
                  <p className="text-small text-steel">{season.detail}</p>
                </Card>
              </li>
            ))}
          </ul>

          <Rule className="mt-s-5" />

          <div className="mt-s-5 flex flex-col gap-s-3">
            <h3 className="font-display text-subhead text-chrome">The honest bits</h3>
            <p className="max-w-[56ch] text-small text-steel">
              We will not store a set that is down to the wear bars — we will measure it in front of
              you and tell you it is not worth the rack space. If a tire has a sidewall crack or a
              plug in the shoulder, it comes back out and we say why.
            </p>
            <p className="max-w-[56ch] text-small text-steel">
              Storage is per set of four, per season, per vehicle. Wheels on or off, same price.
              Nineteen-inch and up on rims takes a taller rack, and it is still the same price.
            </p>
            <Link
              href="/services"
              className="font-mono text-[12px] tracking-[0.08em] text-chrome uppercase underline underline-offset-4 hover:text-torch"
            >
              See every service and price
            </Link>
          </div>
        </div>
      </section>
    </Container>
  );
}
