import type { Metadata } from "next";
import Link from "next/link";

import { Button, Card, SpecBadge } from "@/components/ui";
import { Container, PageHeader } from "@/components/shop/PageHeader";
import { TireFinder, type FinderTab } from "@/components/shop/finder";
import { ProductCard } from "@/components/shop/ProductCard";
import { loadTires, normaliseSize, type CatalogueTire } from "@/components/shop/catalogue";
import { loadCategorySummaries, loadPopularSizes } from "@/components/shop/category-summaries";
import {
  loadFitmentTree,
  parseVehicleSelection,
  selectVehicles,
  vehiclesForSize,
} from "@/components/shop/fitment";

export const metadata: Metadata = {
  title: "Find my size",
  description:
    "Three ways in: tell us the car, type the size off the sidewall, or pick the type of tire. We show only the tires that actually fit and that we actually have.",
};

const PREVIEW = 6;

const FINDER_TABS: readonly FinderTab[] = ["vehicle", "size", "type"];

type SizeGroup = {
  sizeCode: string;
  positions: string[];
  trims: string[];
  tires: CatalogueTire[];
};

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Which tab the finder opens on. An explicit ?tab= wins — the header, the
 * phone menu and the footer all link straight to a tab — then whatever the
 * shopper just searched with, so their answer stays open above its results.
 */
function pickTab(requested: string | undefined, searchedSize: boolean): FinderTab {
  if (requested && (FINDER_TABS as readonly string[]).includes(requested)) {
    return requested as FinderTab;
  }
  return searchedSize ? "size" : "vehicle";
}

function positionLabel(positions: string[]): string | null {
  const real = positions.filter((position) => position !== "all");
  if (real.length === 0) return null;
  return real.map((position) => (position === "front" ? "Front" : "Rear")).join(" and ");
}

function SizeResult({ group }: { group: SizeGroup }) {
  const position = positionLabel(group.positions);
  return (
    <section className="mt-s-7">
      <div className="flex flex-wrap items-end justify-between gap-s-4 border-b border-edge pb-s-4">
        <div className="flex flex-wrap items-center gap-s-3">
          <SpecBadge label="Size" value={group.sizeCode} chamfered />
          {position ? (
            <span className="font-mono text-[12px] tracking-[0.08em] text-torch uppercase">
              {position} only
            </span>
          ) : null}
          {group.trims.length > 0 ? (
            <span className="font-mono text-[12px] tracking-[0.08em] text-steel uppercase">
              {group.trims.join(" · ")}
            </span>
          ) : null}
        </div>
        <p className="font-mono text-[12px] tracking-[0.08em] text-steel uppercase">
          <span className="text-chrome">{group.tires.length}</span>{" "}
          {group.tires.length === 1 ? "tire" : "tires"} in stock in this size
        </p>
      </div>

      {group.tires.length === 0 ? (
        <Card className="mt-s-5 flex flex-col items-start gap-s-3">
          <p className="max-w-[56ch] text-body text-steel">
            We do not have {group.sizeCode} on the shelf today. Call the shop — most sizes are here
            the next morning, and we will tell you honestly if yours is not.
          </p>
          <Button href="/tires" variant="secondary">
            Browse everything
          </Button>
        </Card>
      ) : (
        <>
          <ul className="mt-s-5 grid gap-s-4 sm:grid-cols-2 xl:grid-cols-3">
            {group.tires.slice(0, PREVIEW).map((tire) => (
              <li key={tire.sku} className="flex">
                <ProductCard tire={tire} />
              </li>
            ))}
          </ul>
          {group.tires.length > PREVIEW ? (
            <p className="mt-s-5">
              <Link
                href={`/tires?size=${encodeURIComponent(group.sizeCode)}`}
                className="font-mono text-[12px] tracking-[0.08em] text-chrome uppercase underline underline-offset-4 transition-colors hover:text-torch"
              >
                See all {group.tires.length} in {group.sizeCode}
              </Link>
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}

export default async function FitmentPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const raw = await searchParams;
  const selection = parseVehicleSelection(raw);
  const rawSize = first(raw.size);
  const size = rawSize ? normaliseSize(rawSize) : null;
  const badSize = Boolean(rawSize && rawSize.trim().length > 0 && !size);
  const tab = pickTab(first(raw.tab), Boolean(rawSize && rawSize.trim().length > 0));
  const chooserOpen = first(raw.choose) === "1";

  const [tree, tires, categories, popularSizes] = await Promise.all([
    loadFitmentTree(),
    loadTires(),
    loadCategorySummaries(),
    loadPopularSizes(),
  ]);

  let groups: SizeGroup[] = [];
  let matchedVehicles: ReturnType<typeof selectVehicles> = [];
  let sizeVehicles: string[] = [];

  if (size) {
    groups = [
      {
        sizeCode: size,
        positions: [],
        trims: [],
        tires: tires.filter((tire) => tire.sizeCode === size),
      },
    ];
    sizeVehicles = [
      ...new Set((await vehiclesForSize(size)).map((entry) => `${entry.make} ${entry.model}`)),
    ].slice(0, 10);
  } else if (selection.year != null && selection.make && selection.model) {
    matchedVehicles = selectVehicles(tree, selection);
    const bySize = new Map<string, SizeGroup>();
    for (const vehicle of matchedVehicles) {
      for (const entry of vehicle.sizes) {
        const group =
          bySize.get(entry.code) ??
          ({ sizeCode: entry.code, positions: [], trims: [], tires: [] } satisfies SizeGroup);
        if (!group.positions.includes(entry.position)) group.positions.push(entry.position);
        const trimLabel = vehicle.trim ?? "Base";
        if (!group.trims.includes(trimLabel)) group.trims.push(trimLabel);
        bySize.set(entry.code, group);
      }
    }
    groups = [...bySize.values()].map((group) => ({
      ...group,
      tires: tires.filter((tire) => tire.sizeCode === group.sizeCode),
    }));
  }

  const vehicleLabel = matchedVehicles[0]
    ? `${selection.year} ${selection.make} ${selection.model}${selection.trim ? ` ${selection.trim}` : ""}`
    : null;

  return (
    <Container className="pb-s-9">
      <PageHeader
        eyebrow="Fitment"
        title="Find my size"
        lede="Three ways in: tell us the car, read the size off the sidewall, or pick the type of tire. Every way ends at tires that fit and that we have on the shelf."
      />

      {/* The finder is built on container queries, so its slot needs a
          definite width — w-full, never a shrink-to-fit box. */}
      <div className="mt-s-6 w-full">
        <TireFinder
          className="w-full"
          tree={tree}
          categories={categories}
          popularSizes={popularSizes}
          selection={selection}
          defaultTab={tab}
          defaultChooserOpen={chooserOpen}
          density="full"
          headingLevel={2}
        />
      </div>

      {badSize ? (
        <Card className="mt-s-6 flex flex-col items-start gap-s-3">
          <h2 className="font-display text-subhead text-chrome">
            That is not a tire size we recognise
          </h2>
          <p className="max-w-[60ch] text-body text-steel">
            It should read like <span className="font-mono text-chrome">225/65R17</span> — section
            width in millimetres, aspect ratio, then the rim diameter in inches. It is moulded into
            the sidewall in raised letters.
          </p>
        </Card>
      ) : null}

      {size ? (
        <div className="mt-s-7">
          <h2 className="font-display text-heading text-chrome">
            Everything we stock in {size}
          </h2>
          {sizeVehicles.length > 0 ? (
            <p className="mt-s-3 max-w-[64ch] text-body text-steel">
              That size is factory fitment on the {sizeVehicles.join(", ")}.
            </p>
          ) : (
            <p className="mt-s-3 max-w-[64ch] text-body text-steel">
              No vehicle in our fitment table runs that size as standard. Double-check the sidewall
              before you order.
            </p>
          )}
          {groups.map((group) => (
            <SizeResult key={group.sizeCode} group={group} />
          ))}
        </div>
      ) : null}

      {!size && vehicleLabel ? (
        <div className="mt-s-7">
          <h2 className="font-display text-heading text-chrome">{vehicleLabel}</h2>
          <p className="mt-s-3 max-w-[64ch] text-body text-steel">
            {groups.length === 1
              ? "One factory size on this car."
              : `${groups.length} factory sizes across the trims we matched. Check the sidewall to see which one is on yours.`}
          </p>
          {groups.map((group) => (
            <SizeResult key={group.sizeCode} group={group} />
          ))}
        </div>
      ) : null}
    </Container>
  );
}
