import type { Metadata } from "next";
import Link from "next/link";

import {
  formatDay,
  formatDayTime,
  nowMs,
  relativeDays,
  vehicleLabel,
} from "@/components/auth/format";
import { SHOP_HREF } from "@/components/auth/routes";
import {
  AppointmentStatusChip,
  OrderStatusChip,
  storageStatusLabel,
} from "@/components/auth/StatusChip";
import { FormAlert } from "@/components/auth/FormAlert";
import { Button, Card, Chip, Rule, SpecBadge } from "@/components/ui";
import { appointments, db, orders, products, storageContracts, vehicles } from "@/db";
import { requireUser } from "@/lib/auth/session";
import { formatCents } from "@/lib/money";
import { and, asc, desc, eq, gte, inArray } from "drizzle-orm";

export const metadata: Metadata = {
  title: "Your account",
  robots: { index: false, follow: false },
};

/** Statuses that mean a set is either in the rack or on its way to one. */
const LIVE_STORAGE = ["awaiting_dropoff", "active", "ready_for_swap"] as const;

export default async function AccountOverviewPage({
  searchParams,
}: {
  searchParams: Promise<{ denied?: string | string[] }>;
}) {
  const user = await requireUser();
  const params = await searchParams;
  const denied = Array.isArray(params.denied) ? params.denied[0] : params.denied;

  const now = nowMs();

  // Every query is scoped by `user.id` in its WHERE clause. Nothing is
  // fetched broadly and filtered afterwards.
  const [contracts, orderRows, vehicleRows, upcoming] = await Promise.all([
    db
      .select({
        id: storageContracts.id,
        reference: storageContracts.reference,
        bay: storageContracts.bay,
        season: storageContracts.season,
        status: storageContracts.status,
        endsAt: storageContracts.endsAt,
        sizeCode: storageContracts.sizeCode,
      })
      .from(storageContracts)
      .where(
        and(
          eq(storageContracts.userId, user.id),
          inArray(storageContracts.status, [...LIVE_STORAGE]),
        ),
      )
      .orderBy(asc(storageContracts.endsAt)),

    db
      .select({
        id: orders.id,
        reference: orders.reference,
        status: orders.status,
        placedAt: orders.placedAt,
        totalCents: orders.totalCents,
      })
      .from(orders)
      .where(eq(orders.userId, user.id))
      .orderBy(desc(orders.placedAt)),

    db
      .select({
        id: vehicles.id,
        year: vehicles.year,
        make: vehicles.make,
        model: vehicles.model,
        trim: vehicles.trim,
        nickname: vehicles.nickname,
        sizeCode: vehicles.sizeCode,
        isDefault: vehicles.isDefault,
      })
      .from(vehicles)
      .where(eq(vehicles.userId, user.id))
      .orderBy(desc(vehicles.isDefault), asc(vehicles.id)),

    db
      .select({
        id: appointments.id,
        reference: appointments.reference,
        type: appointments.type,
        status: appointments.status,
        startsAt: appointments.startsAt,
        bay: appointments.bay,
        durationMinutes: appointments.durationMinutes,
        serviceName: products.name,
      })
      .from(appointments)
      .leftJoin(products, eq(products.id, appointments.serviceProductId))
      .where(
        and(
          eq(appointments.userId, user.id),
          gte(appointments.startsAt, now),
          inArray(appointments.status, ["booked", "confirmed"]),
        ),
      )
      .orderBy(asc(appointments.startsAt))
      .limit(1),
  ]);

  const nextAppointment = upcoming[0] ?? null;
  const nextSwap = contracts.find((contract) => contract.status !== "completed") ?? null;
  const settled = orderRows.filter((order) => order.status !== "cancelled");
  const lifetimeCents = settled.reduce((total, order) => total + order.totalCents, 0);
  const defaultVehicle = vehicleRows.find((vehicle) => vehicle.isDefault) ?? vehicleRows[0] ?? null;
  const firstName = user.name.split(" ")[0] ?? user.name;

  return (
    <div className="flex flex-col gap-s-7">
      <header className="flex flex-col gap-s-3">
        <span className="font-mono text-mono-label uppercase text-steel">
          {user.email}
        </span>
        <h1 className="text-heading text-chrome">Hello, {firstName}</h1>
        <Rule kind="accent" />
      </header>

      {denied && (
        <FormAlert tone="notice" title="Not your side of the shop">
          That area is for shop staff. You are signed in as a customer, so we
          have put you back on your own account.
        </FormAlert>
      )}

      <section className="grid grid-cols-1 gap-s-4 sm:grid-cols-2 xl:grid-cols-4">
        <Stat
          label="Sets in storage"
          value={String(contracts.length)}
          detail={
            nextSwap
              ? `Next window ${relativeDays(nextSwap.endsAt, now)}`
              : "Nothing in the racks"
          }
        />
        <Stat
          label="Orders"
          value={String(orderRows.length)}
          detail={
            orderRows[0]
              ? `Last on ${formatDay(orderRows[0].placedAt)}`
              : "No orders yet"
          }
        />
        <Stat
          label="Spent with us"
          value={formatCents(lifetimeCents)}
          detail={`${settled.length} completed order${settled.length === 1 ? "" : "s"}`}
        />
        <Stat
          label="Vehicles on file"
          value={String(vehicleRows.length)}
          detail={defaultVehicle ? vehicleLabel(defaultVehicle) : "None saved"}
        />
      </section>

      {nextAppointment && (
        <Card padding="s-6" className="flex flex-col gap-s-4">
          <div className="flex flex-wrap items-center justify-between gap-s-3">
            <h2 className="text-subhead normal-case text-chrome">
              Next appointment
            </h2>
            <AppointmentStatusChip status={nextAppointment.status} />
          </div>

          <Rule />

          <div className="flex flex-wrap items-baseline gap-x-s-6 gap-y-s-3">
            <div className="flex flex-col gap-s-1">
              <span className="font-mono text-mono-label uppercase text-steel">
                When
              </span>
              <span className="font-mono text-mono-spec text-chrome">
                {formatDayTime(nextAppointment.startsAt)}
              </span>
              <span className="text-small text-steel">
                {relativeDays(nextAppointment.startsAt, now)} ·{" "}
                {nextAppointment.durationMinutes} minutes
              </span>
            </div>

            <div className="flex flex-col gap-s-1">
              <span className="font-mono text-mono-label uppercase text-steel">
                Work
              </span>
              <span className="text-body text-chrome">
                {nextAppointment.serviceName ?? "Service"}
              </span>
            </div>

            <div className="flex flex-wrap gap-s-2">
              <SpecBadge label="Ref" value={nextAppointment.reference} chamfered />
              <SpecBadge label="Bay" value={String(nextAppointment.bay)} chamfered />
            </div>
          </div>
        </Card>
      )}

      <section className="grid grid-cols-1 gap-s-4 lg:grid-cols-[1.35fr_1fr]">
        <Card padding="s-6" className="flex flex-col gap-s-4">
          <div className="flex flex-wrap items-center justify-between gap-s-3">
            <h2 className="text-subhead normal-case text-chrome">
              Seasonal storage
            </h2>
            <Link
              href="/account/storage"
              className="font-mono text-mono-label uppercase text-steel hover:text-chrome"
            >
              All contracts
            </Link>
          </div>

          <Rule />

          {contracts.length === 0 ? (
            <p className="text-body text-steel">
              You have nothing in our racks. Storage runs the season, includes
              the changeover, and means you never carry a tire again.
            </p>
          ) : (
            <ul className="flex flex-col gap-s-3">
              {contracts.slice(0, 3).map((contract) => (
                <li
                  key={contract.id}
                  className="flex flex-wrap items-center justify-between gap-s-3 border border-edge bg-panel-2 p-s-4 chamfer-8"
                >
                  <div className="flex flex-col gap-s-1">
                    <span className="font-mono text-mono-spec text-chrome">
                      {contract.bay}
                    </span>
                    <span className="text-small text-steel">
                      {contract.season === "winter" ? "Winter" : "Summer"} set ·{" "}
                      {storageStatusLabel(contract.status)}
                    </span>
                  </div>
                  <div className="flex flex-col items-end gap-s-1">
                    <span className="font-mono text-[12px] leading-[16px] text-steel">
                      {contract.sizeCode ?? "—"}
                    </span>
                    <span className="text-small text-steel">
                      Out {formatDay(contract.endsAt)}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}

          <div className="flex flex-wrap items-center gap-s-3">
            <Button href="/account/storage">Open storage</Button>
            <span className="text-small text-steel">
              Bay numbers, tread depths and swap dates.
            </span>
          </div>
        </Card>

        <Card padding="s-6" className="flex flex-col gap-s-4">
          <div className="flex flex-wrap items-center justify-between gap-s-3">
            <h2 className="text-subhead normal-case text-chrome">
              Recent orders
            </h2>
            <Link
              href="/account/orders"
              className="font-mono text-mono-label uppercase text-steel hover:text-chrome"
            >
              All orders
            </Link>
          </div>

          <Rule />

          {orderRows.length === 0 ? (
            <p className="text-body text-steel">
              Nothing ordered yet.{" "}
              <Link
                href={SHOP_HREF}
                className="text-chrome underline decoration-edge underline-offset-4 hover:decoration-torch"
              >
                Find tires for your vehicle
              </Link>
              .
            </p>
          ) : (
            <ul className="flex flex-col">
              {orderRows.slice(0, 4).map((order, index) => (
                <li key={order.id}>
                  {index > 0 && <Rule className="my-s-3" />}
                  <Link
                    href={`/account/orders/${order.id}`}
                    className="flex flex-wrap items-center justify-between gap-s-3 hover:text-chrome"
                  >
                    <div className="flex flex-col gap-s-1">
                      <span className="font-mono text-mono-spec text-chrome">
                        {order.reference}
                      </span>
                      <span className="text-small text-steel">
                        {formatDay(order.placedAt)}
                      </span>
                    </div>
                    <div className="flex items-center gap-s-3">
                      <OrderStatusChip status={order.status} />
                      <span className="font-mono text-mono-spec text-chrome">
                        {formatCents(order.totalCents)}
                      </span>
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </section>

      {defaultVehicle && (
        <Card padding="s-6" className="flex flex-wrap items-center justify-between gap-s-4">
          <div className="flex flex-col gap-s-2">
            <span className="font-mono text-mono-label uppercase text-steel">
              Default vehicle
            </span>
            <span className="text-subhead text-chrome">
              {vehicleLabel(defaultVehicle)}
            </span>
            {defaultVehicle.nickname && (
              <span className="text-small text-steel">
                &ldquo;{defaultVehicle.nickname}&rdquo;
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-s-3">
            {defaultVehicle.sizeCode && (
              <SpecBadge label="Fitment" value={defaultVehicle.sizeCode} chamfered />
            )}
            <Chip>{vehicleRows.length} saved</Chip>
            <Link
              href="/account/vehicles"
              className="font-mono text-mono-label uppercase text-steel hover:text-chrome"
            >
              Manage
            </Link>
          </div>
        </Card>
      )}
    </div>
  );
}

function Stat({
  label,
  value,
  detail,
}: {
  label: string;
  value: string;
  detail: string;
}) {
  return (
    <Card padding="s-5" className="flex flex-col gap-s-2">
      <span className="font-mono text-mono-label uppercase text-steel">
        {label}
      </span>
      <span className="font-mono text-[26px] leading-[30px] tracking-[-0.01em] text-chrome">
        {value}
      </span>
      <span className="text-small text-steel">{detail}</span>
    </Card>
  );
}
