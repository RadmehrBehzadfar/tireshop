import Link from "next/link";

import { Button, Card, Chip, Rule, SpecBadge } from "@/components/ui";
import { ChangeoverScene } from "@/components/motion/ChangeoverScene";
import { Kinetic, ScrubText } from "@/components/motion/Kinetic";
import { Odometer } from "@/components/motion/Odometer";
import { Ticker } from "@/components/motion/Ticker";
import { TireJourney } from "@/components/motion/TireJourney";
import { loadServices, loadTires } from "@/components/shop/catalogue";
import { loadCategorySummaries, loadPopularSizes } from "@/components/shop/category-summaries";
import { loadFitmentTree } from "@/components/shop/fitment";
import { CategoryGrid, TireFinder } from "@/components/shop/finder";
import { categoryLabel } from "@/components/shop/format";
import { PromoBadge } from "@/components/shop/PromoBadge";
import { HOURS, SHOP } from "@/components/shop/shop-info";
import { TreadBackdrop } from "@/components/shop/TreadBackdrop";
import { TreadGlyph, type TreadPattern } from "@/components/shop/TreadGlyph";
import { cn } from "@/lib/cn";
import { formatCents } from "@/lib/money";

export const metadata = {
  title: "BandB — Order online. We install. We store. We swap every season.",
  description:
    "Seasonal tire storage, installation and tire sales in Markham and across the GTA since 2007. Order online, we fit them, and we keep your off-season set racked.",
};

/** Tires are decided on as a set. Every price on this page is a set of four. */
const SET = 4;

/** Four cards is one clean row at desktop and two at tablet. */
const FEATURED_COUNT = 4;

export default async function HomePage() {
  const [tires, services, tree, categories, popularSizes] = await Promise.all([
    loadTires(),
    loadServices(),
    loadFitmentTree(),
    loadCategorySummaries(),
    loadPopularSizes(),
  ]);

  /* Lead with what is actually moving and actually in stock — a promoted tire
     first, since the badge is the reason to stop and read the card. */
  const featured = tires
    .filter((t) => t.stock > 0)
    .sort((a, b) => {
      const badge = Number(Boolean(b.badge)) - Number(Boolean(a.badge));
      return badge !== 0 ? badge : b.sold - a.sold;
    })
    .slice(0, FEATURED_COUNT);

  const storage = services.find((s) => s.sku === "SVC-STORAGE-SEASON") ?? services[0];
  const install = services.find((s) => s.sku === "SVC-MOUNT-BALANCE");

  const years = new Date().getFullYear() - SHOP.established;

  return (
    <>
      {/* The one tire on this page. It is positioned by scroll, so it is not
          inside any section; the hero and the changeover only mark where it
          stands. See src/components/motion/TireJourney.tsx. */}
      <TireJourney />

      {/* ─────────────────────────────────────────────────────────── hero ── */}
      {/* Above the tire's layer, and transparent to the pointer except where
          there is something to press: the tire passes behind the type, and the
          empty slot lets a drag through to it. `overflow-x-clip`, not hidden:
          clip does not make a scroll container, so the slot's sticky survives. */}
      <section data-rv-off className="pointer-events-none relative isolate z-[31] overflow-x-clip border-b border-edge">
        {/* Summer tread under the hero, against the winter tire on the rig —
            the two halves of a changeover, which is what the shop sells. */}
        <TreadBackdrop tread="touring" anchor="hero" />

        <div className="mx-auto grid max-w-[1400px] items-start gap-s-7 px-s-4 py-s-7 md:px-s-7 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)] lg:gap-s-8 lg:py-s-8">
          <div className="pointer-events-auto flex min-w-0 flex-col items-stretch gap-s-5">
            <Kinetic
              mode="chars"
              as="p"
              text={`${SHOP.city}, Ontario · Established ${SHOP.established}`}
              className="font-mono text-mono-label text-torch uppercase"
            />

            {/* Each line is one run of type, wide enough to pass in front of the
                tire on a desktop rather than wrap short of it. */}
            <Kinetic
              mode="lines"
              as="h1"
              delay={120}
              lines={["You never", "carry a tire", "again"]}
              className="text-display-xl font-display text-chrome lg:w-max"
            />

            <Rule kind="accent" className="rule-draw" style={{ "--k-delay": "700ms" } as React.CSSProperties} />

            <p className="rise max-w-[46ch] text-body text-steel" style={{ "--k-delay": "620ms" } as React.CSSProperties}>
              {SHOP.positioning} Find your tires by car, by size or by type — we fit them, and
              we rack the set that comes off.
            </p>

            {/* The finder is the call to action. It used to be a button that
                sent people to another page to start; now choosing a tire starts
                here, directly under the headline, before the 3D tire on a
                phone. Its submit is this view's one primary button. The slot
                is full-width because the finder sizes itself by container. */}
            <div className="rise" style={{ "--k-delay": "760ms" } as React.CSSProperties}>
              <TireFinder
                className="w-full"
                tree={tree}
                categories={categories}
                popularSizes={popularSizes}
                density="compact"
                headingLevel={2}
              />
            </div>

            <div className="rise" style={{ "--k-delay": "880ms" } as React.CSSProperties}>
              <Button href="/storage" variant="secondary">
                How storage works
              </Button>
            </div>
          </div>

          {/* Where the tire stands. The stage itself lives in TireJourney. */}
          <div
            data-tire-slot="hero"
            role="img"
            aria-label="225/65R17 tire, winter tread programme, three-quarter view"
            className="group/slot absolute top-s-7 -right-[46%] -z-10 aspect-square w-[92%] lg:sticky lg:top-[88px] lg:right-auto lg:z-auto lg:w-full"
          >
            <span className="tire-wait absolute inset-0 hidden items-center justify-center font-mono text-mono-label text-steel uppercase lg:flex group-data-[ready]/slot:hidden">
              Building geometry…
            </span>
            <HeroCallouts />
          </div>
        </div>
      </section>

      {/* ───────────────────────────────────────────────────────── ticker ── */}
      {/* Below the tire's layer, so it rolls straight over this on its way down. */}
      <section aria-label="What we do" className="border-b border-edge py-s-5">
        <Ticker
          label={SHOP.positioning}
          items={["Order online", "We install", "We store", "We swap every season"]}
        />
      </section>

      {/* ─────────────────────────────────────────────── the changeover ── */}
      <ChangeoverScene
        eyebrow="The October problem"
        title={["Nobody has room", "for eight tires"]}
        lede="A condo locker will not take a set of winters. Neither will most garages, once there is a car in them. So the set ends up in a hallway, or on a balcony in the sun, or it does not get swapped at all — which is the expensive version."
      />

      {/* ───────────────────────────────────────────────── the statement ── */}
      <section className="relative isolate border-y border-edge bg-panel">
        {/* Packed snow in the tread, behind the section that argues you should
            not be storing winters in a hallway. */}
        <TreadBackdrop tread="winter" anchor="band" />

        <div className="mx-auto flex max-w-[1400px] flex-col items-start gap-s-6 px-s-4 py-s-9 md:px-s-7">
          <ScrubText
            className="max-w-[28ch] font-display text-heading text-chrome lg:text-display-l"
            text="We keep them here. Washed, bagged, inspected on the way in, and logged to a rack code."
          />
          <p className="max-w-[54ch] text-body text-steel">
            We know exactly which set is yours. You book a changeover slot online and the right
            tires are already at the bay when you pull in.
          </p>
        </div>
      </section>

      {/* ──────────────────────────────────────────────────── shop by type ── */}
      {/* Every category on the homepage, visible without opening anything —
          each tile says who the tire is for, how many are on the shelf and
          where the price starts. */}
      <section className="mx-auto max-w-[1400px] px-s-4 pt-s-9 md:px-s-7">
        <SectionHead
          index="01"
          title="Shop by type"
          note="Each one says who it is for. Still not sure? Open By type in the finder and answer three questions."
          action={{ href: "/tires", label: "All tires" }}
        />
        <CategoryGrid categories={categories} headingLevel={3} />
      </section>

      {/* ─────────────────────────────────────────────── three things we do ── */}
      <section className="mx-auto max-w-[1400px] px-s-4 py-s-9 md:px-s-7">
        <SectionHead
          index="02"
          title="Three things, done properly"
          note="Tires, fitting and somewhere to put the other set. Most shops do the first two and leave you the third."
        />

        {/* Asymmetric on purpose: these are in brand priority, and storage is the
            recurring one, so it gets the room. */}
        <div className="grid gap-s-4 md:grid-cols-2 lg:grid-rows-2">
          <ServiceCard
            lead
            tread="winter"
            kicker="The one that matters"
            title="Seasonal storage"
            body="Your off-season set lives on our racks, washed, bagged and logged to a bay number. We pull it, fit it and put the other set back every changeover."
            priceCents={storage?.priceCents}
            unit={storage?.unit}
            href="/storage"
            cta="How storage works"
          />
          <ServiceCard
            kicker="Usually under an hour"
            title="Installation"
            body="Mounted, balanced and torqued to spec on a booked appointment. TPMS checked and reset. No package you did not ask for."
            priceCents={install?.priceCents}
            unit={install?.unit}
            href="/services"
            cta="See all services"
          />
          <ServiceCard
            kicker="Fitment search"
            title="Tires"
            body={`${tires.length} tires across winter, all-weather, all-season, performance and all-terrain. Search by your vehicle or type the size off the sidewall.`}
            href="/tires"
            cta="Browse tires"
          />
        </div>
      </section>

      {/* ──────────────────────────────────────────────── featured tires ── */}
      <section className="mx-auto max-w-[1400px] px-s-4 py-s-9 md:px-s-7">
        <SectionHead
          index="03"
          title="Moving this month"
          note="What is actually going out of the door, and what is on promotion."
          action={{ href: "/tires", label: "All tires" }}
        />

        <div className="grid gap-s-4 sm:grid-cols-2 xl:grid-cols-4">
          {featured.map((tire) => (
            <Card key={tire.sku} padding="none" as="article" className="group relative flex flex-col transition-colors hover:border-steel">
              <div className="flex items-stretch gap-s-4 border-b border-edge">
                <TreadGlyph pattern={tire.treadPattern} className="w-s-7 shrink-0 self-stretch" />
                <div className="flex min-w-0 flex-1 flex-col gap-s-1 py-s-4 pr-s-5">
                  <p className="font-mono text-mono-label text-steel uppercase">
                    {tire.brandName}
                    {tire.brandHouse ? " · House" : ""}
                  </p>
                  <h3 className="text-subhead text-chrome">
                    <Link
                      href={`/tires/${encodeURIComponent(tire.sku)}`}
                      className="after:absolute after:inset-0 after:content-[''] group-hover:text-torch motion-safe:transition-colors"
                    >
                      {tire.name}
                    </Link>
                  </h3>
                </div>
              </div>

              <div className="flex flex-1 flex-col gap-s-4 p-s-5">
                <div className="flex flex-wrap items-center gap-s-2">
                  <SpecBadge label="Size" value={tire.sizeCode} chamfered />
                  <Chip>{categoryLabel(tire.category)}</Chip>
                </div>

                <div className="mt-auto flex flex-col gap-s-2">
                  {tire.badge ? <PromoBadge badge={tire.badge} className="self-start" /> : null}
                  <div className="flex flex-wrap items-baseline gap-x-s-3">
                    <Odometer value={formatCents(tire.priceCents)} className="font-mono text-mono-spec text-chrome" />
                    {tire.compareAtCents ? (
                      <span className="font-mono text-mono-label text-steel line-through">
                        {formatCents(tire.compareAtCents)}
                      </span>
                    ) : null}
                  </div>
                  <span className="font-mono text-mono-label text-steel uppercase">
                    Set of {SET} · {formatCents(tire.priceCents * SET)}
                  </span>
                </div>
              </div>
            </Card>
          ))}
        </div>
      </section>

      {/* ──────────────────────────────────────────────────── trade proof ── */}
      <section className="border-t border-edge">
        <div className="mx-auto max-w-[1400px] px-s-4 py-s-9 md:px-s-7">
          <SectionHead
            index="04"
            title="Why people keep coming back"
            note="No packages, no flush, no cabin filter you did not ask about."
          />

          <div className="grid gap-px border border-edge bg-edge md:grid-cols-3">
            <Proof
              stat={`${years}+`}
              label="Years in the trade"
              body={`Same shop, same bays, since ${SHOP.established}. We have fitted tires to most of what drives around ${SHOP.city}.`}
            />
            <Proof
              stat="< 1 hr"
              label="Typical fitting"
              body="Book a bay and wait for it. Mounted, balanced, torqued to spec and checked before it leaves."
            />
            <Proof
              stat="One price"
              label="Quoted up front"
              body="The number you see online is the number on the invoice. Eco fee and HST itemised, nothing else added at the counter."
            />
          </div>
        </div>
      </section>

      {/* ───────────────────────────────────────────────────────── visit ── */}
      <section className="border-t border-edge bg-panel">
        <div className="mx-auto grid max-w-[1400px] gap-s-6 px-s-4 py-s-8 md:grid-cols-3 md:px-s-7">
          <div>
            <p className="font-mono text-mono-label text-steel uppercase">The shop</p>
            <p className="mt-s-2 text-body text-chrome">{SHOP.street}</p>
            <p className="text-body text-chrome">
              {SHOP.city}, {SHOP.province} {SHOP.postalCode}
            </p>
            <p className="mt-s-2 font-mono text-mono-spec text-chrome">{SHOP.phone}</p>
          </div>

          <div>
            <p className="font-mono text-mono-label text-steel uppercase">Hours</p>
            <dl className="mt-s-2 flex flex-col gap-s-1">
              {HOURS.map((h) => (
                <div key={h.days} className="flex items-baseline justify-between gap-s-4 border-b border-edge pb-s-1">
                  <dt className="text-small text-steel">{h.days}</dt>
                  <dd className="font-mono text-mono-label text-chrome">{h.open}</dd>
                </div>
              ))}
            </dl>
          </div>

          <div className="flex flex-col items-start gap-s-3">
            <p className="font-mono text-mono-label text-steel uppercase">Booking</p>
            <p className="text-small text-steel">
              Changeover season fills up from late September. Book the slot before the first freeze,
              not after it.
            </p>
            <Button href="/fitment" variant="secondary">
              Find my size
            </Button>
          </div>
        </div>
      </section>
    </>
  );
}

/* ───────────────────────────────────────────────────────────── partials ── */

function SectionHead({
  index,
  title,
  note,
  action,
}: {
  index: string;
  title: string;
  note: string;
  action?: { href: string; label: string };
}) {
  return (
    <div data-rv-block className="line-draw mb-s-6 grid grid-cols-[52px_minmax(0,1fr)] gap-s-4 border-t border-edge pt-s-4">
      <Kinetic mode="chars" text={index} className="pt-[7px] font-mono text-mono-label text-torch" />
      <div className="flex flex-wrap items-end justify-between gap-s-4">
        <div>
          <Kinetic mode="words" as="h2" text={title} className="text-heading font-display text-chrome" />
          <p className="mt-s-2 max-w-[64ch] text-small text-steel">{note}</p>
        </div>
        {action ? (
          <Link
            href={action.href}
            className="group inline-flex min-h-[44px] items-center gap-s-2 font-mono text-mono-label text-steel uppercase hover:text-chrome motion-safe:transition-colors"
          >
            {action.label}
            <span aria-hidden="true" className="motion-safe:transition-transform motion-safe:duration-300 motion-safe:ease-machined motion-safe:group-hover:translate-x-s-1">
              →
            </span>
          </Link>
        ) : null}
      </div>
    </div>
  );
}

/** Dimension lines on the hero tire, as on a drawing. Real figures for this tire. */
function HeroCallouts() {
  return (
    <div data-tire-overlay aria-hidden="true" className="pointer-events-none absolute inset-0 hidden lg:block">
      <svg viewBox="0 0 100 100" className="absolute inset-0 h-full w-full" fill="none">
        {CALLOUTS.map((callout) => (
          <path
            key={callout.label}
            d={callout.path}
            pathLength={1}
            stroke="var(--color-steel)"
            strokeWidth="0.18"
            opacity="0.7"
            className="callout-line"
            style={{ "--k-delay": `${callout.delay}ms` } as React.CSSProperties}
          />
        ))}
      </svg>
      {CALLOUTS.map((callout) => (
        <Kinetic
          key={callout.label}
          mode="chars"
          text={callout.label}
          delay={callout.delay + 400}
          className="absolute font-mono text-mono-label whitespace-nowrap text-chrome uppercase"
          style={callout.at}
        />
      ))}
    </div>
  );
}

const CALLOUTS = [
  { label: "Torch W-1 · Winter", path: "M 19 21 L 10 7 L 0 7", at: { left: "0", top: "3%" }, delay: 1500 },
  { label: "225/65R17 102H", path: "M 82 30 L 90 21 L 100 21", at: { right: "0", top: "17%" }, delay: 1700 },
  { label: "OD 724 mm", path: "M 76 89 L 85 96 L 100 96", at: { right: "0", bottom: "5%" }, delay: 1900 },
] as const;

function ServiceCard({
  lead = false,
  tread,
  kicker,
  title,
  body,
  priceCents,
  unit,
  href,
  cta,
}: {
  lead?: boolean;
  tread?: TreadPattern;
  kicker: string;
  title: string;
  body: string;
  priceCents?: number;
  unit?: string;
  href: string;
  cta: string;
}) {
  return (
    <Card
      as="article"
      padding="none"
      className={cn(
        "group relative flex overflow-hidden transition-colors hover:border-steel",
        lead && "md:col-span-2 lg:col-span-1 lg:row-span-2",
      )}
    >
      <div className={cn("flex min-w-0 flex-1 flex-col gap-s-4 p-s-5", lead && "lg:p-s-6")}>
        <p className="font-mono text-mono-label text-steel uppercase">{kicker}</p>
        <h3 className={cn("font-display text-heading text-chrome", lead && "lg:text-display-l")}>{title}</h3>
        <p className={cn("text-small text-steel", lead && "max-w-[44ch] lg:text-body")}>{body}</p>

        {priceCents ? (
          <p className="mt-auto flex items-baseline gap-s-2">
            <Odometer value={formatCents(priceCents)} className="font-mono text-mono-spec text-chrome" />
            {unit ? (
              <span className="font-mono text-mono-label text-steel uppercase">{unit}</span>
            ) : null}
          </p>
        ) : (
          <div className="mt-auto" />
        )}

        <Button href={href} variant="ghost" className="-ml-s-4 self-start">
          {cta}
        </Button>
      </div>
      {tread ? <TreadGlyph pattern={tread} className="hidden w-[96px] shrink-0 self-stretch border-l border-edge lg:block" /> : null}
    </Card>
  );
}

function Proof({ stat, label, body }: { stat: string; label: string; body: string }) {
  return (
    <div className="bg-void p-s-6">
      <div className="h-[58px]">
      {/\d/.test(stat) ? (
        <Odometer as="p" value={stat} className="font-display text-display-l text-chrome" />
      ) : (
        <Kinetic as="p" mode="words" text={stat} className="font-display text-display-l text-chrome" />
      )}
      </div>
      <p className="mt-s-2 font-mono text-mono-label text-torch uppercase">{label}</p>
      <p className="mt-s-3 text-small text-steel">{body}</p>
    </div>
  );
}
