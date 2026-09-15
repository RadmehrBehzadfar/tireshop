import Link from "next/link";

import { Button, Card, Chip, Panel, Rule, SpecBadge } from "@/components/ui";
import { TireViewer } from "@/components/tire/TireViewer";
import { loadServices, loadTires } from "@/components/shop/catalogue";
import { loadCategorySummaries, loadPopularSizes } from "@/components/shop/category-summaries";
import { loadFitmentTree } from "@/components/shop/fitment";
import { CategoryGrid, TireFinder } from "@/components/shop/finder";
import { categoryLabel } from "@/components/shop/format";
import { PromoBadge } from "@/components/shop/PromoBadge";
import { HOURS, SHOP } from "@/components/shop/shop-info";
import { TreadBackdrop } from "@/components/shop/TreadBackdrop";
import { formatCents } from "@/lib/money";

export const metadata = {
  title: "Fahrenheit Tire — Order online. We install. We store. We swap every season.",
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
      {/* ─────────────────────────────────────────────────────────── hero ── */}
      {/* `isolate`, not `overflow-hidden`: the backdrop clips itself, and
          clipping here would kill the tire panel's sticky. */}
      <section className="relative isolate border-b border-edge">
        {/* Summer tread under the hero, against the winter tire on the rig —
            the two halves of a changeover, which is what the shop sells. */}
        <TreadBackdrop tread="touring" anchor="hero" />

        <div className="mx-auto grid max-w-[1400px] items-start gap-s-7 px-s-4 py-s-7 md:px-s-7 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)] lg:gap-s-8 lg:py-s-8">
          <div className="flex min-w-0 flex-col items-stretch gap-s-5">
            <p className="font-mono text-mono-label text-torch uppercase">
              {SHOP.city}, Ontario · Established {SHOP.established}
            </p>

            <h1 className="text-display-xl font-display text-chrome">
              You never
              <br />
              carry a tire
              <br />
              again
            </h1>

            <Rule kind="accent" />

            <p className="max-w-[46ch] text-body text-steel">
              {SHOP.positioning} Find your tires by car, by size or by type — we fit them, and
              we rack the set that comes off.
            </p>

            {/* The finder is the call to action. It used to be a button that
                sent people to another page to start; now choosing a tire starts
                here, directly under the headline, before the 3D tire on a
                phone. Its submit is this view's one primary button. The slot
                is full-width because the finder sizes itself by container. */}
            <TireFinder
              className="w-full"
              tree={tree}
              categories={categories}
              popularSizes={popularSizes}
              density="compact"
              headingLevel={2}
            />

            <div>
              <Button href="/storage" variant="secondary">
                How storage works
              </Button>
            </div>
          </div>

          {/* The canonical hero object: the same tire, rig and angle every
              downstream asset uses. Drag to orbit. */}
          <Panel bordered chamfered className="overflow-hidden lg:sticky lg:top-[88px]">
            <TireViewer pattern="winter" height={420} className="w-full" />
            <div className="flex flex-wrap items-center gap-s-2 border-t border-edge px-s-5 py-s-3">
              {/* The stage draws its own orbit hint, so this bar carries the
                  spec only — the size in mono, as everywhere else. */}
              <span className="font-mono text-mono-label text-steel uppercase">
                Torch W-1 · 225/65R17 102H · Winter
              </span>
            </div>
          </Panel>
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

        <div className="grid gap-s-4 md:grid-cols-3">
          <ServiceCard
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

      {/* ────────────────────────────────────────────── the storage pitch ── */}
      <section className="relative isolate border-y border-edge bg-panel">
        {/* Packed snow in the tread, behind the section that argues you should
            not be storing winters in a hallway. */}
        <TreadBackdrop tread="winter" anchor="band" />

        <div className="mx-auto grid max-w-[1400px] gap-s-7 px-s-4 py-s-9 md:px-s-7 lg:grid-cols-[minmax(0,1fr)_minmax(0,0.85fr)]">
          <div className="flex flex-col items-start gap-s-4">
            <p className="font-mono text-mono-label text-torch uppercase">
              The October problem
            </p>
            <h2 className="text-display-l font-display text-chrome">
              Nobody has room
              <br />
              for eight tires
            </h2>
            <p className="max-w-[54ch] text-body text-steel">
              A condo locker will not take a set of winters. Neither will most garages, once there is
              a car in them. So the set ends up in a hallway, or on a balcony in the sun, or it does
              not get swapped at all — which is the expensive version.
            </p>
            <p className="max-w-[54ch] text-body text-steel">
              We keep them here. Washed, bagged, inspected on the way in, and logged to a rack code so
              we know exactly which set is yours. You book a changeover slot online and the right
              tires are already at the bay when you pull in.
            </p>
            <Button href="/storage" variant="secondary">
              What storage costs
            </Button>
          </div>

          <div className="flex flex-col gap-s-3">
            {[
              ["01", "Book a changeover", "Pick a slot online. Ten minutes, not a Saturday."],
              ["02", "We swap the set", "Off, on, balanced, torqued. Usually under an hour."],
              ["03", "We rack the other set", "Washed, bagged, logged to a bay code."],
              ["04", "Next season, repeat", "We text you before the weather turns."],
            ].map(([n, title, body]) => (
              <div key={n} className="grid grid-cols-[40px_minmax(0,1fr)] gap-s-4 border-t border-edge pt-s-4">
                <span className="font-mono text-mono-label text-torch">{n}</span>
                <div>
                  <p className="text-subhead text-chrome">{title}</p>
                  <p className="text-small text-steel">{body}</p>
                </div>
              </div>
            ))}
          </div>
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
            <Card key={tire.sku} padding="none" as="article" className="group relative flex flex-col">
              <div className="flex flex-col gap-s-1 border-b border-edge p-s-5">
                <p className="font-mono text-mono-label text-steel uppercase">
                  {tire.brandName ?? "Fahrenheit"}
                  {tire.brandHouse ? " · House" : ""}
                </p>
                <h3 className="text-subhead text-chrome">
                  <Link
                    href={`/tires/${encodeURIComponent(tire.sku)}`}
                    className="after:absolute after:inset-0 after:content-[''] group-hover:text-torch"
                  >
                    {tire.name}
                  </Link>
                </h3>
              </div>

              <div className="flex flex-1 flex-col gap-s-4 p-s-5">
                <div className="flex flex-wrap items-center gap-s-2">
                  <SpecBadge label="Size" value={tire.sizeCode} chamfered />
                  <Chip>{categoryLabel(tire.category)}</Chip>
                </div>

                <div className="mt-auto flex flex-col gap-s-2">
                  {tire.badge ? <PromoBadge badge={tire.badge} className="self-start" /> : null}
                  <div className="flex flex-wrap items-baseline gap-x-s-3">
                    <span className="font-mono text-mono-spec text-chrome">
                      {formatCents(tire.priceCents)}
                    </span>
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
    <div className="mb-s-6 grid grid-cols-[52px_minmax(0,1fr)] gap-s-4 border-t border-edge pt-s-4">
      <span className="pt-[7px] font-mono text-mono-label text-torch">{index}</span>
      <div className="flex flex-wrap items-end justify-between gap-s-4">
        <div>
          <h2 className="text-heading font-display text-chrome">{title}</h2>
          <p className="mt-s-2 max-w-[64ch] text-small text-steel">{note}</p>
        </div>
        {action ? (
          <Link
            href={action.href}
            className="inline-flex min-h-[44px] items-center font-mono text-mono-label text-steel uppercase hover:text-chrome"
          >
            {action.label} →
          </Link>
        ) : null}
      </div>
    </div>
  );
}

function ServiceCard({
  kicker,
  title,
  body,
  priceCents,
  unit,
  href,
  cta,
}: {
  kicker: string;
  title: string;
  body: string;
  priceCents?: number;
  unit?: string;
  href: string;
  cta: string;
}) {
  return (
    <Card as="article" className="flex flex-col gap-s-4">
      <p className="font-mono text-mono-label text-steel uppercase">{kicker}</p>
      <h3 className="text-heading font-display text-chrome">{title}</h3>
      <p className="text-small text-steel">{body}</p>

      {priceCents ? (
        <p className="mt-auto flex items-baseline gap-s-2">
          <span className="font-mono text-mono-spec text-chrome">{formatCents(priceCents)}</span>
          {unit ? (
            <span className="font-mono text-mono-label text-steel uppercase">{unit}</span>
          ) : null}
        </p>
      ) : (
        <div className="mt-auto" />
      )}

      <Button href={href} variant="ghost" className="self-start">
        {cta}
      </Button>
    </Card>
  );
}

function Proof({ stat, label, body }: { stat: string; label: string; body: string }) {
  return (
    <div className="bg-void p-s-6">
      <p className="font-display text-display-l text-chrome">{stat}</p>
      <p className="mt-s-2 font-mono text-mono-label text-torch uppercase">{label}</p>
      <p className="mt-s-3 text-small text-steel">{body}</p>
    </div>
  );
}
