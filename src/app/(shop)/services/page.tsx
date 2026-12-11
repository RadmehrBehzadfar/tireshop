import type { Metadata } from "next";
import Link from "next/link";

import { Odometer } from "@/components/motion/Odometer";
import { Button, Card, Rule } from "@/components/ui";
import { AddServiceButton } from "@/components/shop/AddServiceButton";
import { Container, PageHeader, SectionHeader } from "@/components/shop/PageHeader";
import { loadServices, type ServiceRow } from "@/components/shop/catalogue";
import { SERVICE_SKU } from "@/components/shop/cart";
import { bookAndGoToCart } from "@/app/(shop)/actions";
import { HOURS, SHOP } from "@/components/shop/shop-info";
import { formatCents } from "@/lib/money";

export const metadata: Metadata = {
  title: "Services",
  description:
    "Mounting, balancing, seasonal changeovers, TPMS, flat repair, road force balancing and alignment in Markham. Every price listed, nothing added at the counter.",
};

const GROUPS: { id: string; index: string; title: string; description: string; category: string }[] =
  [
    {
      id: "install",
      index: "01",
      title: "Fitting",
      description:
        "What it costs to get a tire onto a wheel and the wheel back onto the car, properly.",
      category: "install",
    },
    {
      id: "labour",
      index: "02",
      title: "Shop labour",
      description:
        "Repairs, balancing and alignment. Priced by the job, quoted before we start it.",
      category: "labour",
    },
    {
      id: "storage",
      index: "03",
      title: "Seasonal storage",
      description:
        "The recurring one. We take the set you are not running and you never carry a tire again.",
      category: "storage",
    },
  ];

function ServiceListRow({ service }: { service: ServiceRow }) {
  const free = service.priceCents === 0;
  return (
    <li className="flex flex-col gap-s-4 border-b border-edge py-s-5 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0 max-w-[64ch]">
        <h3 className="text-subhead text-chrome">{service.name}</h3>
        {service.blurb ? <p className="mt-s-2 text-body text-steel">{service.blurb}</p> : null}
        {service.features.length > 0 ? (
          <ul className="mt-s-3 flex flex-col gap-s-1">
            {service.features.map((feature) => (
              <li key={feature} className="flex gap-s-3 text-small text-steel">
                <span aria-hidden="true" className="mt-[9px] h-[1px] w-[10px] shrink-0 bg-edge" />
                <span>{feature}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center justify-between gap-s-4 sm:flex-col sm:items-end sm:gap-s-3">
        <p className="text-right">
          {free ? (
            <span className="block font-mono text-[20px] leading-[24px] font-medium text-confirm">
              No charge
            </span>
          ) : (
            <Odometer
              value={formatCents(service.priceCents)}
              className="block font-mono text-[20px] leading-[24px] font-medium text-chrome tabular-nums"
            />
          )}
          <span className="block font-mono text-[11px] tracking-[0.18em] text-steel uppercase">
            {service.unit}
          </span>
        </p>
        {free ? (
          <p className="max-w-[18ch] text-right text-small text-steel">Just turn up.</p>
        ) : (
          <AddServiceButton
            sku={service.sku}
            qty={service.unit === "per tire" ? 4 : 1}
            srLabel={service.name}
          />
        )}
      </div>
    </li>
  );
}

export default async function ServicesPage() {
  const services = await loadServices();
  const changeover = services.find((service) => service.sku === SERVICE_SKU.changeover);

  return (
    <Container className="pb-s-9">
      <PageHeader
        eyebrow="The shop"
        title="What we do"
        lede="Three bays, four techs and a torque wrench that gets calibrated. Every price on this page is what you pay, per tire or per vehicle as marked, before HST."
        aside={
          changeover ? (
            <Card className="flex flex-col gap-s-3">
              <p className="font-mono text-mono-label text-steel uppercase">Most booked</p>
              <h2 className="font-display text-subhead text-chrome">Seasonal changeover</h2>
              <p className="text-small text-steel">
                Four wheels swapped, pressures set to the door placard, about forty minutes.{" "}
                <span className="font-mono text-chrome">
                  {formatCents(changeover.priceCents * 4)}
                </span>{" "}
                for the car.
              </p>
              <form action={bookAndGoToCart}>
                <input type="hidden" name="sku" value={changeover.sku} />
                <input type="hidden" name="qty" value="4" />
                <Button type="submit">Book a changeover</Button>
              </form>
            </Card>
          ) : null
        }
      />

      <div className="mt-s-7 grid gap-s-6 lg:grid-cols-[minmax(0,1fr)_320px] lg:gap-s-7">
        <div className="flex flex-col gap-s-8">
          {GROUPS.map((group) => {
            const rows = services.filter((service) => service.category === group.category);
            if (rows.length === 0) return null;
            return (
              <section key={group.id} id={group.id}>
                <SectionHeader
                  index={group.index}
                  title={group.title}
                  description={group.description}
                  action={
                    group.id === "storage" ? (
                      <Button href="/storage" variant="secondary" size="sm">
                        How storage works
                      </Button>
                    ) : null
                  }
                />
                <ul className="mt-s-5 flex flex-col border-t border-edge">
                  {rows.map((service) => (
                    <ServiceListRow key={service.sku} service={service} />
                  ))}
                </ul>
              </section>
            );
          })}
        </div>

        <aside className="flex flex-col gap-s-5 lg:sticky lg:top-[88px] lg:self-start">
          <Card className="flex flex-col gap-s-3">
            <h2 className="font-mono text-mono-label text-steel uppercase">The shop</h2>
            <address className="flex flex-col gap-s-1 text-body text-chrome not-italic">
              <span>{SHOP.street}</span>
              <span>
                {SHOP.city}, {SHOP.province} {SHOP.postalCode}
              </span>
              <a href={SHOP.phoneHref} className="mt-s-2 font-mono text-mono-spec hover:text-torch">
                {SHOP.phone}
              </a>
            </address>
            <Rule />
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-s-4 gap-y-s-1">
              {HOURS.map((entry) => (
                <div key={entry.days} className="contents">
                  <dt className="font-mono text-[12px] leading-[20px] tracking-[0.08em] text-steel uppercase">
                    {entry.days}
                  </dt>
                  <dd className="font-mono text-[12px] leading-[20px] text-chrome">{entry.open}</dd>
                </div>
              ))}
            </dl>
          </Card>

          <Card className="flex flex-col gap-s-3">
            <h2 className="font-display text-subhead text-chrome">What we will not do</h2>
            <ul className="flex flex-col gap-s-2 text-small text-steel">
              <li>Plug a puncture in the shoulder and tell you it is fine. It is not repairable.</li>
              <li>Put a tire on a rim with a bent bead seat without showing you the damage first.</li>
              <li>Torque a wheel with an impact gun.</li>
              <li>Sell you an alignment you do not need. The check is credited if you do.</li>
            </ul>
          </Card>

          <Card className="flex flex-col gap-s-3">
            <h2 className="font-display text-subhead text-chrome">Buying tires too?</h2>
            <p className="text-small text-steel">
              Fitting is added automatically when you order a set, and comes off again if you choose
              to pick them up loose.
            </p>
            <Link
              href="/tires"
              className="font-mono text-[12px] tracking-[0.08em] text-chrome uppercase underline underline-offset-4 hover:text-torch"
            >
              Browse the catalogue
            </Link>
          </Card>
        </aside>
      </div>
    </Container>
  );
}
