import type { Metadata } from "next";
import Link from "next/link";

import { VehicleManager, type EditableVehicle } from "@/components/account/VehicleManager";
import { formatDay, vehicleLabel } from "@/components/auth/format";
import { SHOP_HREF, shopSizeHref } from "@/components/auth/routes";
import { storageStatusLabel } from "@/components/auth/StatusChip";
import { Button, Card, Chip, Rule, SpecBadge } from "@/components/ui";
import {
  db,
  fitmentSizes,
  fitmentVehicles,
  storageContracts,
  vehicles,
} from "@/db";
import { setDefaultVehicleAction } from "@/lib/auth/actions";
import { requireUser } from "@/lib/auth/session";
import { STORAGE_OCCUPYING_STATUSES } from "@/db/enums";
import { and, asc, desc, eq } from "drizzle-orm";

/** A contract in one of these statuses means the shop is holding the car's tires. */
function isOccupying(status: string): boolean {
  return (STORAGE_OCCUPYING_STATUSES as readonly string[]).includes(status);
}

export const metadata: Metadata = {
  title: "Vehicles",
  robots: { index: false, follow: false },
};

const POSITION_LABEL: Record<string, string> = {
  all: "All four",
  front: "Front",
  rear: "Rear",
};

export default async function VehiclesPage() {
  const user = await requireUser();

  const saved = await db
    .select()
    .from(vehicles)
    .where(eq(vehicles.userId, user.id))
    .orderBy(desc(vehicles.isDefault), asc(vehicles.id));

  // Fitment is a lookup table keyed on year/make/model, so it is queried per
  // saved vehicle. A customer has one or two — this is two queries, not N+1
  // at any scale that matters.
  const enriched = await Promise.all(
    saved.map(async (vehicle) => {
      const [oeSizes, contracts] = await Promise.all([
        db
          .select({
            sizeCode: fitmentSizes.sizeCode,
            position: fitmentSizes.position,
            oem: fitmentSizes.oem,
            trim: fitmentVehicles.trim,
          })
          .from(fitmentSizes)
          .innerJoin(fitmentVehicles, eq(fitmentVehicles.id, fitmentSizes.vehicleId))
          .where(
            and(
              eq(fitmentVehicles.year, vehicle.year),
              eq(fitmentVehicles.make, vehicle.make),
              eq(fitmentVehicles.model, vehicle.model),
            ),
          )
          .orderBy(asc(fitmentSizes.position), asc(fitmentSizes.sizeCode)),

        db
          .select({
            id: storageContracts.id,
            reference: storageContracts.reference,
            bay: storageContracts.bay,
            status: storageContracts.status,
            endsAt: storageContracts.endsAt,
          })
          .from(storageContracts)
          .where(
            and(
              eq(storageContracts.vehicleId, vehicle.id),
              eq(storageContracts.userId, user.id),
            ),
          )
          .orderBy(desc(storageContracts.endsAt))
          .limit(2),
      ]);

      // One row per size + position; the same fitment repeats across trims.
      const seen = new Set<string>();
      const fitment = oeSizes.filter((entry) => {
        const key = `${entry.sizeCode}|${entry.position}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });

      const staggered = new Set(fitment.map((entry) => entry.position)).size > 1;
      const matchesOe =
        !vehicle.sizeCode || fitment.some((entry) => entry.sizeCode === vehicle.sizeCode);

      return { vehicle, fitment, contracts, staggered, matchesOe };
    }),
  );

  const primary = enriched.find((entry) => entry.vehicle.isDefault) ?? enriched[0] ?? null;

  /* The manage list needs one extra fact per car: whether the shop is holding
     its tires right now, which is what blocks removal. Derived from the
     contracts already loaded above rather than a second query. */
  const editable: EditableVehicle[] = enriched.map(({ vehicle, contracts }) => ({
    id: vehicle.id,
    year: vehicle.year,
    make: vehicle.make,
    model: vehicle.model,
    trim: vehicle.trim,
    nickname: vehicle.nickname,
    plate: vehicle.plate,
    sizeCode: vehicle.sizeCode,
    inStorage: contracts.some((contract) => isOccupying(contract.status)),
  }));

  return (
    <div className="flex flex-col gap-s-6">
      <header className="flex flex-col gap-s-3">
        <span className="font-mono text-mono-label uppercase text-steel">
          Account
        </span>
        <h1 className="text-heading text-chrome">Vehicles</h1>
        <Rule kind="accent" />
        <p className="text-small text-steel">
          What we have on file, and the sizes those vehicles left the factory
          on. The default vehicle is the one we search fitment against first.
        </p>
      </header>

      {enriched.length === 0 ? (
        <Card padding="s-6" className="flex flex-col gap-s-3">
          <h2 className="text-subhead normal-case text-chrome">
            No vehicles saved
          </h2>
          <p className="text-body text-steel">
            We add a vehicle the first time we fit tires to it — or add one yourself
            now, and the shop will have your size on file before you arrive.
          </p>
          <div>
            <Button href={SHOP_HREF} variant="secondary">
              Find my size
            </Button>
          </div>
        </Card>
      ) : (
        <>
          {primary?.vehicle.sizeCode && (
            <Card
              padding="s-6"
              className="flex flex-wrap items-center justify-between gap-s-4"
            >
              <div className="flex flex-col gap-s-2">
                <span className="font-mono text-mono-label uppercase text-steel">
                  Shopping for
                </span>
                <span className="text-subhead text-chrome">
                  {vehicleLabel(primary.vehicle)}
                </span>
                <SpecBadge
                  label="Size"
                  value={primary.vehicle.sizeCode}
                  chamfered
                  className="self-start"
                />
              </div>
              <Button href={shopSizeHref(primary.vehicle.sizeCode)}>
                Shop {primary.vehicle.sizeCode}
              </Button>
            </Card>
          )}

          <div className="grid grid-cols-1 gap-s-4 xl:grid-cols-2">
            {enriched.map(({ vehicle, fitment, contracts, staggered, matchesOe }) => (
              <Card key={vehicle.id} padding="s-6" className="flex flex-col gap-s-4">
                <div className="flex flex-wrap items-start justify-between gap-s-3">
                  <div className="flex flex-col gap-s-1">
                    <h2 className="text-subhead normal-case text-chrome">
                      {vehicleLabel(vehicle)}
                    </h2>
                    {vehicle.nickname && (
                      <span className="text-small text-steel">
                        &ldquo;{vehicle.nickname}&rdquo;
                      </span>
                    )}
                  </div>
                  {vehicle.isDefault && <Chip active>Default</Chip>}
                </div>

                <div className="flex flex-wrap gap-s-2">
                  {vehicle.sizeCode && (
                    <SpecBadge label="On file" value={vehicle.sizeCode} chamfered />
                  )}
                  {vehicle.plate && (
                    <SpecBadge label="Plate" value={vehicle.plate} chamfered />
                  )}
                  {staggered && <Chip>Staggered</Chip>}
                </div>

                <Rule />

                <div className="flex flex-col gap-s-2">
                  <span className="font-mono text-mono-label uppercase text-steel">
                    Factory fitment
                  </span>

                  {fitment.length === 0 ? (
                    <p className="text-small text-steel">
                      This one is not in our fitment book. We measure off the
                      sidewall when it comes in.
                    </p>
                  ) : (
                    <ul className="flex flex-col gap-s-2">
                      {fitment.map((entry) => (
                        <li
                          key={`${entry.sizeCode}-${entry.position}`}
                          className="flex flex-wrap items-center justify-between gap-s-3"
                        >
                          <span className="flex items-baseline gap-s-3">
                            <span className="font-mono text-mono-spec text-chrome">
                              {entry.sizeCode}
                            </span>
                            <span className="text-small text-steel">
                              {POSITION_LABEL[entry.position] ?? entry.position}
                              {entry.oem ? " · OE" : ""}
                            </span>
                          </span>
                          <Link
                            href={shopSizeHref(entry.sizeCode)}
                            className="font-mono text-mono-label uppercase text-steel hover:text-chrome"
                          >
                            Shop
                          </Link>
                        </li>
                      ))}
                    </ul>
                  )}

                  {!matchesOe && vehicle.sizeCode && (
                    <p className="text-small text-steel">
                      The size on file is a plus-size or a winter setup, not the
                      factory fitment. That is fine — we fit what is on the car.
                    </p>
                  )}
                </div>

                {contracts.length > 0 && (
                  <>
                    <Rule />
                    <div className="flex flex-col gap-s-2">
                      <span className="font-mono text-mono-label uppercase text-steel">
                        In our racks
                      </span>
                      <ul className="flex flex-col gap-s-2">
                        {contracts.map((contract) => (
                          <li
                            key={contract.id}
                            className="flex flex-wrap items-center justify-between gap-s-3"
                          >
                            <span className="flex items-center gap-s-2">
                              <SpecBadge label="Bay" value={contract.bay} chamfered />
                              <span className="font-mono text-[12px] leading-[16px] text-steel">
                                {contract.reference}
                              </span>
                            </span>
                            <span className="text-small text-steel">
                              {storageStatusLabel(contract.status)} ·{" "}
                              {formatDay(contract.endsAt)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </>
                )}

                {!vehicle.isDefault && (
                  <form action={setDefaultVehicleAction} className="mt-auto pt-s-2">
                    <input type="hidden" name="vehicleId" value={vehicle.id} />
                    <Button type="submit" variant="secondary" size="sm">
                      Make default
                    </Button>
                  </form>
                )}
              </Card>
            ))}
          </div>
        </>
      )}

      <section className="flex flex-col gap-s-4 border-t border-edge pt-s-5">
        <div className="flex flex-col gap-s-1">
          <h2 className="text-subhead text-chrome">Manage your vehicles</h2>
          <p className="max-w-[62ch] text-small text-steel">
            Add the car you are shopping for, correct a size, or take one off the list.
          </p>
        </div>
        <VehicleManager vehicles={editable} />
      </section>
    </div>
  );
}
