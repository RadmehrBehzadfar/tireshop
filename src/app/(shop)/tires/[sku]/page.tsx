import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ViewTransition } from "react";

import { Odometer } from "@/components/motion/Odometer";

import { Card, Chip, Rule, SpecBadge } from "@/components/ui";
import { TireViewer } from "@/components/tire/TireViewer";
import { AddToCartForm, type AddOn, type FormAvailability } from "@/components/shop/AddToCartForm";
import { AvailabilityPendingNotice, RecyclingFeeNote } from "@/components/shop/KaissaNotice";
import { Container } from "@/components/shop/PageHeader";
import { PromoNote } from "@/components/shop/PromoBadge";
import { kaissaStockState, StockDot } from "@/components/shop/StockDot";
import { loadServices, loadTireBySku } from "@/components/shop/catalogue";
import { categoryLabel, loadSpeed, warrantyLabel } from "@/components/shop/format";
import { SERVICE_SKU } from "@/components/shop/cart";
import { vehiclesForSize } from "@/components/shop/fitment";
import { availabilityForDisplay } from "@/lib/kaissa/availability";
import { maxOrderQty } from "@/lib/kaissa/badge";
import { isKaissaEnabled, shopSettings } from "@/lib/kaissa/config";
import { formatCents } from "@/lib/money";

type Params = { params: Promise<{ sku: string }> };

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { sku } = await params;
  const tire = await loadTireBySku(decodeURIComponent(sku));
  if (!tire) return { title: "Tire not found" };
  return {
    title: `${tire.name} ${tire.sizeCode}`,
    description:
      tire.blurb ??
      `${tire.name} in ${tire.sizeCode}, in stock in Markham and fitted while you wait.`,
  };
}

/** The four things worth ticking while the wheel is already off the car. */
const ADD_ON_SKUS = [
  SERVICE_SKU.valveStem,
  SERVICE_SKU.tpmsKit,
  SERVICE_SKU.disposal,
  "SVC-ALIGNMENT-CHECK",
];

function SpecRow({ label, value }: { label: string; value: string | null }) {
  if (!value) return null;
  return (
    <div className="flex items-baseline justify-between gap-s-4 border-b border-edge py-s-3">
      <dt className="font-mono text-mono-label text-steel uppercase">{label}</dt>
      <dd className="text-right font-mono text-mono-spec text-chrome">{value}</dd>
    </div>
  );
}

export default async function TireDetailPage({ params }: Params) {
  const { sku } = await params;
  const tire = await loadTireBySku(decodeURIComponent(sku));
  if (!tire) notFound();

  /* Section 6.2: the page is rendered from the catalogue, but the numbers a
     shopper decides on come from a live availability read for this one SKU. */
  const kaissa = isKaissaEnabled();
  const settings = kaissa ? shopSettings() : null;

  const [services, fitsVehicles, liveAnswer] = await Promise.all([
    loadServices(),
    vehiclesForSize(tire.sizeCode),
    kaissa ? availabilityForDisplay([tire.sku]) : Promise.resolve(null),
  ]);

  const live = liveAnswer?.rows.get(tire.sku) ?? null;
  const priceCents = live?.webPriceCents ?? tire.priceCents;
  const stockState = kaissa ? kaissaStockState(live, settings?.backorderText ?? "") : null;
  const availability: FormAvailability | null | undefined = !kaissa
    ? undefined
    : live == null
      ? null
      : { orderable: live.orderable, maxQty: maxOrderQty(live) };

  const serviceBySku = new Map(services.map((service) => [service.sku, service]));
  const addOns: AddOn[] = ADD_ON_SKUS.flatMap((addOnSku) => {
    const service = serviceBySku.get(addOnSku);
    // A service Kaissa does not publish on the web channel cannot be ordered
    // online, so it is not offered as a tick box (it is still on /services).
    if (!service || !service.sellableOnline) return [];
    return [
      {
        sku: service.sku,
        name: service.name,
        detail: service.blurb ?? "",
        priceCents: service.priceCents,
        unit: service.unit,
      } satisfies AddOn,
    ];
  });

  const install = serviceBySku.get(SERVICE_SKU.install);
  const storage = serviceBySku.get(SERVICE_SKU.storage);
  const index = loadSpeed(tire.loadIndex, tire.speedRating);
  const utqg =
    tire.utqgTreadwear != null
      ? `${tire.utqgTreadwear} ${tire.utqgTraction ?? ""} ${tire.utqgTemperature ?? ""}`.trim()
      : null;

  // Group the vehicles this size is OE on, newest first, so the note reads as
  // "we have fitted this to cars like yours" rather than as a data dump.
  const fitsLabels = [
    ...new Set(fitsVehicles.map((vehicle) => `${vehicle.make} ${vehicle.model}`)),
  ].slice(0, 8);

  return (
    <Container className="pb-s-9">
      <nav aria-label="Breadcrumb" className="pt-s-5">
        <ol className="flex flex-wrap items-center gap-s-2 font-mono text-[12px] tracking-[0.08em] text-steel uppercase">
          <li>
            <Link href="/tires" className="transition-colors hover:text-torch">
              Tires
            </Link>
          </li>
          <li aria-hidden="true">/</li>
          <li>
            <Link
              href={`/tires?category=${encodeURIComponent(tire.category)}`}
              className="transition-colors hover:text-torch"
            >
              {categoryLabel(tire.category)}
            </Link>
          </li>
          <li aria-hidden="true">/</li>
          <li className="text-chrome">{tire.sizeCode}</li>
        </ol>
      </nav>

      <div className="mt-s-5 grid gap-s-6 lg:grid-cols-[minmax(0,1fr)_460px] lg:gap-s-7">
        {/* ── the object ── */}
        <div className="flex flex-col gap-s-5">
          <div className="border border-edge bg-panel chamfer-14">
            <TireViewer
              pattern={tire.treadPattern}
              height={460}
              interactive
              className="chamfer-14"
            />
            <div className="flex flex-wrap items-center justify-end gap-s-3 border-t border-edge px-s-5 py-s-3">
              <p className="font-mono text-[11px] tracking-[0.18em] text-steel uppercase">
                Tread programme{" "}
                <span className="text-chrome">
                  {tire.treadPattern === "winter"
                    ? "Torch W-1"
                    : tire.treadPattern === "allterrain"
                      ? "Torch X-2"
                      : "Torch A-3"}
                </span>
              </p>
            </div>
          </div>

          {tire.blurb ? (
            <p className="max-w-[64ch] text-body text-chrome">{tire.blurb}</p>
          ) : null}

          {tire.features.length > 0 ? (
            <ul className="flex flex-col gap-s-2">
              {tire.features.map((feature) => (
                <li key={feature} className="flex gap-s-3 text-body text-steel">
                  <span aria-hidden="true" className="mt-[10px] h-[2px] w-[10px] shrink-0 bg-torch" />
                  <span>{feature}</span>
                </li>
              ))}
            </ul>
          ) : null}

          <section aria-labelledby="spec-heading" className="mt-s-4">
            <h2 id="spec-heading" className="font-display text-heading text-chrome">
              Specification
            </h2>
            <dl className="mt-s-4 border-t border-edge">
              <SpecRow label="Size" value={tire.sizeCode} />
              <SpecRow label="Load index" value={tire.loadIndex} />
              <SpecRow label="Speed rating" value={tire.speedRating} />
              <SpecRow label="Section width" value={`${tire.width} mm`} />
              <SpecRow label="Aspect ratio" value={`${tire.aspect}`} />
              <SpecRow label="Rim diameter" value={`${tire.rim}"`} />
              <SpecRow label="Category" value={categoryLabel(tire.category)} />
              <SpecRow label="Severe snow" value={tire.severeSnow ? "3PMSF" : "Not rated"} />
              <SpecRow label="Mud and snow" value={tire.mudSnow ? "M+S" : "No"} />
              <SpecRow label="Run-flat" value={tire.runFlat ? "Yes" : "No"} />
              <SpecRow label="UTQG" value={utqg} />
              <SpecRow label="Treadwear warranty" value={warrantyLabel(tire.warrantyKm)} />
              <SpecRow
                label="Fits"
                value={tire.vehicleTypes.length > 0 ? tire.vehicleTypes.join(", ") : null}
              />
              <SpecRow label="Part number" value={tire.sku} />
            </dl>
            <p className="mt-s-3 text-small text-steel">
              {tire.utqgTreadwear == null && tire.category === "winter"
                ? "Winter tires carry no UTQG grade — the rating is not defined for a winter compound, so we do not print one."
                : "UTQG is treadwear, traction and temperature, as moulded on the sidewall."}
            </p>
          </section>

          {fitsLabels.length > 0 ? (
            <section aria-labelledby="fitment-heading">
              <h2 id="fitment-heading" className="font-display text-heading text-chrome">
                Where this size runs
              </h2>
              <p className="mt-s-3 max-w-[64ch] text-body text-steel">
                <SpecBadge label="Size" value={tire.sizeCode} chamfered className="mr-s-2" /> is the
                factory fitment on the {fitsLabels.join(", ")}. Check the sidewall on your own car
                before you order, or{" "}
                <Link
                  href="/fitment"
                  className="text-chrome underline underline-offset-4 hover:text-torch"
                >
                  look it up by vehicle
                </Link>
                .
              </p>
            </section>
          ) : null}
        </div>

        {/* ── the decision ── */}
        <div className="flex flex-col gap-s-5 lg:sticky lg:top-[88px] lg:self-start">
          <div>
            <p className="font-mono text-mono-label text-steel uppercase">
              {tire.brandName}
              {tire.brandHouse ? " · House brand" : ""}
            </p>
            <h1 className="mt-s-2 font-display text-heading text-chrome lg:text-[34px] lg:leading-[36px]">
              <ViewTransition name={`tire-${tire.sku}`} share="tire-morph" default="none">
                <span className="inline-block">{tire.name}</span>
              </ViewTransition>
            </h1>
            <div className="mt-s-4 flex flex-wrap items-center gap-s-2">
              <SpecBadge label="Size" value={tire.sizeCode} chamfered />
              {index ? <SpecBadge label="Index" value={index} chamfered /> : null}
              {tire.severeSnow ? <Chip>3PMSF</Chip> : null}
              {tire.runFlat ? <Chip>Run-flat</Chip> : null}
            </div>
          </div>

          <Card className="flex flex-col gap-s-4">
            <div className="flex flex-wrap items-baseline gap-x-s-3 gap-y-s-1">
              <Odometer
                value={formatCents(priceCents)}
                delay={200}
                className="font-mono text-[32px] leading-[34px] font-medium tracking-[0.01em] text-chrome"
              />
              {tire.compareAtCents != null && tire.compareAtCents > priceCents ? (
                <span className="font-mono text-mono-spec text-steel line-through">
                  {formatCents(tire.compareAtCents)}
                </span>
              ) : null}
              <span className="font-mono text-[12px] tracking-[0.08em] text-steel uppercase">
                per tire
              </span>
            </div>

            <p className="font-mono text-[13px] tracking-[0.01em] text-steel">
              Set of four <span className="text-chrome">{formatCents(priceCents * 4)}</span>{" "}
              <span className="text-[11px] tracking-[0.18em] uppercase">before tax</span>
            </p>

            <RecyclingFeeNote />

            <StockDot stock={tire.stock} override={stockState} />

            {kaissa && tire.customSku ? (
              <p className="font-mono text-[12px] tracking-[0.08em] text-steel uppercase">
                Shop code <span className="text-chrome">{tire.customSku}</span>
              </p>
            ) : null}

            {tire.badges.length > 0 ? (
              <>
                <Rule />
                <ul className="flex flex-col gap-s-4">
                  {tire.badges.map((badge) => (
                    <PromoNote key={badge.promotionId} badge={badge} />
                  ))}
                </ul>
              </>
            ) : null}

            <Rule />

            {kaissa && live == null ? <AvailabilityPendingNotice /> : null}

            <AddToCartForm
              sku={tire.sku}
              priceCents={priceCents}
              stock={tire.stock}
              addOns={addOns}
              availability={availability}
            />
          </Card>

          {install || storage ? (
            <Card className="flex flex-col gap-s-3">
              <h2 className="font-display text-subhead text-chrome">Fitting and storage</h2>
              {install ? (
                <p className="text-small text-steel">
                  Mounting and balancing is{" "}
                  <span className="font-mono text-chrome">{formatCents(install.priceCents)}</span> a
                  tire, torqued with a calibrated wrench and never an impact gun. Pick them up loose
                  if you would rather fit them yourself — we will not charge you for a bay you did
                  not use.
                </p>
              ) : null}
              {storage ? (
                <p className="text-small text-steel">
                  Racking the set that comes off is{" "}
                  <span className="font-mono text-chrome">{formatCents(storage.priceCents)}</span> a
                  season. Worth it if you have nowhere dry to put them;{" "}
                  <Link
                    href="/storage"
                    className="text-chrome underline underline-offset-4 hover:text-torch"
                  >
                    here is exactly what that involves
                  </Link>
                  .
                </p>
              ) : null}
            </Card>
          ) : null}

          {tire.siblings.length > 1 ? (
            <Card className="flex flex-col gap-s-3">
              <h2 className="font-mono text-mono-label text-steel uppercase">
                Same tire, other sizes
              </h2>
              <ul className="flex flex-wrap gap-s-2">
                {tire.siblings.map((sibling) => {
                  const current = sibling.sku === tire.sku;
                  return (
                    <li key={sibling.sku}>
                      <Link
                        href={`/tires/${encodeURIComponent(sibling.sku)}`}
                        aria-current={current ? "page" : undefined}
                        className={
                          current
                            ? "inline-flex flex-col border border-torch bg-panel-2 px-s-3 py-s-2 chamfer-8 font-mono text-[12px] text-torch"
                            : "inline-flex flex-col border border-edge px-s-3 py-s-2 chamfer-8 font-mono text-[12px] text-steel transition-colors hover:border-steel hover:text-chrome"
                        }
                      >
                        <span className={current ? "text-torch" : "text-chrome"}>
                          {sibling.sizeCode}
                        </span>
                        <span>{formatCents(sibling.priceCents)}</span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </Card>
          ) : null}
        </div>
      </div>
    </Container>
  );
}
