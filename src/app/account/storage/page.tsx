import { Kinetic } from "@/components/motion/Kinetic";
import type { Metadata } from "next";

import {
  formatDay,
  formatDayTime,
  nowMs,
  parseTreadDepths,
  relativeDays,
  vehicleLabel,
} from "@/components/auth/format";
import { AppointmentStatusChip, StorageStatusChip } from "@/components/auth/StatusChip";
import { SHOP } from "@/components/shop/shop-info";
import { Button, Card, Chip, Rule, SpecBadge } from "@/components/ui";
import { TireViewer } from "@/components/tire/TireViewer";
import type { TirePattern } from "@/lib/tire/camera";
import { appointments, db, storageContracts, vehicles } from "@/db";
import { requireUser } from "@/lib/auth/session";
import { formatCents } from "@/lib/money";
import { and, asc, eq, inArray } from "drizzle-orm";

export const metadata: Metadata = {
  title: "Seasonal storage",
  robots: { index: false, follow: false },
};

/** Sort order: whatever needs the customer's attention first. */
const STATUS_RANK: Record<string, number> = {
  ready_for_swap: 0,
  active: 1,
  awaiting_dropoff: 2,
  completed: 3,
  expired: 4,
  cancelled: 5,
};

const LIVE = new Set(["ready_for_swap", "active", "awaiting_dropoff"]);

/** A stored winter set is winter rubber; a summer set is the touring mould. */
function patternFor(season: string): TirePattern {
  return season === "winter" ? "winter" : "touring";
}

/** Position labels for a four-tire set, in the order they are recorded. */
const CORNERS = ["LF", "RF", "LR", "RR"];

/** New winter tread is about 11/32". Bars are drawn against 12. */
const FULL_TREAD_32NDS = 12;

export default async function StoragePage() {
  const user = await requireUser();
  const now = nowMs();

  const contracts = await db
    .select({
      id: storageContracts.id,
      reference: storageContracts.reference,
      bay: storageContracts.bay,
      season: storageContracts.season,
      status: storageContracts.status,
      tireCount: storageContracts.tireCount,
      tireDescription: storageContracts.tireDescription,
      sizeCode: storageContracts.sizeCode,
      treadDepths: storageContracts.treadDepths,
      startsAt: storageContracts.startsAt,
      endsAt: storageContracts.endsAt,
      priceCents: storageContracts.priceCents,
      autoRenew: storageContracts.autoRenew,
      reminderSentAt: storageContracts.reminderSentAt,
      notes: storageContracts.notes,
      vehicleId: storageContracts.vehicleId,
      vehicleYear: vehicles.year,
      vehicleMake: vehicles.make,
      vehicleModel: vehicles.model,
      vehicleTrim: vehicles.trim,
      vehicleNickname: vehicles.nickname,
    })
    .from(storageContracts)
    .leftJoin(vehicles, eq(vehicles.id, storageContracts.vehicleId))
    .where(eq(storageContracts.userId, user.id))
    .orderBy(asc(storageContracts.endsAt));

  const contractIds = contracts.map((contract) => contract.id);

  const linkedAppointments = contractIds.length
    ? await db
        .select({
          id: appointments.id,
          reference: appointments.reference,
          storageContractId: appointments.storageContractId,
          startsAt: appointments.startsAt,
          status: appointments.status,
          bay: appointments.bay,
          durationMinutes: appointments.durationMinutes,
        })
        .from(appointments)
        .where(
          and(
            eq(appointments.userId, user.id),
            inArray(appointments.storageContractId, contractIds),
          ),
        )
        .orderBy(asc(appointments.startsAt))
    : [];

  const appointmentFor = new Map<number, (typeof linkedAppointments)[number]>();
  for (const appointment of linkedAppointments) {
    const key = appointment.storageContractId;
    if (key == null) continue;
    // Keep the soonest still-upcoming visit, otherwise the most recent one.
    const held = appointmentFor.get(key);
    if (!held) {
      appointmentFor.set(key, appointment);
      continue;
    }
    const heldIsFuture = held.startsAt >= now;
    const thisIsFuture = appointment.startsAt >= now;
    if (thisIsFuture && !heldIsFuture) appointmentFor.set(key, appointment);
  }

  const sorted = [...contracts].sort((a, b) => {
    const rank = (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9);
    return rank !== 0 ? rank : a.endsAt - b.endsAt;
  });

  const live = sorted.filter((contract) => LIVE.has(contract.status));
  const featured = sorted[0] ?? null;
  const rest = sorted.slice(1);
  const inRack = live.filter((contract) => contract.status === "active").length;
  const nextOut = live.find((contract) => contract.status !== "awaiting_dropoff") ?? null;
  const seasonCents = live.reduce((total, contract) => total + contract.priceCents, 0);

  return (
    <div className="flex flex-col gap-s-7">
      <header className="flex flex-col gap-s-3">
        <span className="font-mono text-mono-label uppercase text-steel">
          The recurring one
        </span>
        <h1 className="text-heading text-chrome">Seasonal storage</h1>
        <Rule kind="accent" />
        <p className="max-w-[68ch] text-body text-steel">
          Your off-season set lives on a numbered rack in our building, indoors
          and off the ground. When the weather turns we book you in, swap them
          over and put the other set back. You never carry a tire again.
        </p>
      </header>

      {contracts.length === 0 ? (
        <Card padding="s-6" className="flex flex-col gap-s-4">
          <h2 className="text-subhead normal-case text-chrome">
            Nothing of yours is in the racks
          </h2>
          <p className="max-w-[68ch] text-body text-steel">
            Storage runs a full season and includes the changeover: we take the
            set off, wash it, measure the tread, bag it and rack it. Book it in
            with any install, or call the shop and drop them off.
          </p>
          <div>
            <Button href={SHOP.phoneHref}>
              Call the shop
            </Button>
          </div>
          <p className="font-mono text-mono-spec text-steel">{SHOP.phone}</p>
        </Card>
      ) : (
        <>
          <section className="grid grid-cols-1 gap-s-4 sm:grid-cols-3">
            <Summary
              label="Sets in the rack"
              value={String(inRack)}
              detail={
                live.length > inRack
                  ? `${live.length - inRack} more on the books`
                  : "Indoors, off the ground"
              }
            />
            <Summary
              label="Next swap window"
              value={nextOut ? formatDay(nextOut.endsAt) : "—"}
              detail={nextOut ? relativeDays(nextOut.endsAt, now) : "Nothing scheduled"}
            />
            <Summary
              label="This season"
              value={formatCents(seasonCents)}
              detail={`${live.length} contract${live.length === 1 ? "" : "s"} · pre-tax`}
            />
          </section>

          {featured && (
            <FeaturedContract
              contract={featured}
              appointment={appointmentFor.get(featured.id) ?? null}
              now={now}
            />
          )}

          {rest.length > 0 && (
            <section className="flex flex-col gap-s-4">
              <h2 className="text-subhead normal-case text-chrome">
                Other contracts
              </h2>
              <div className="grid grid-cols-1 gap-s-4 xl:grid-cols-2">
                {rest.map((contract) => (
                  <ContractCard
                    key={contract.id}
                    contract={contract}
                    appointment={appointmentFor.get(contract.id) ?? null}
                    now={now}
                  />
                ))}
              </div>
            </section>
          )}
        </>
      )}

      <section className="flex flex-col gap-s-4">
        <h2 className="text-subhead normal-case text-chrome">How it runs</h2>
        <div className="grid grid-cols-1 gap-s-4 md:grid-cols-3">
          <Step
            index="01"
            title="Drop off"
            body="Bring the car in, or leave the set with us after an install. We wash each tire, read the tread and bag them."
          />
          <Step
            index="02"
            title="On the rack"
            body="Every set gets a bay number. Indoors, off the ground, out of daylight, at a steady temperature."
          />
          <Step
            index="03"
            title="Swap"
            body="When the season turns we call you in, mount the stored set, torque to spec and rack the ones that came off."
          />
        </div>
      </section>
    </div>
  );
}

/* ────────────────────────────────────────────────────────────────────────────
   Pieces
   ──────────────────────────────────────────────────────────────────────────*/

type Contract = {
  id: number;
  reference: string;
  bay: string;
  season: string;
  status: string;
  tireCount: number;
  tireDescription: string | null;
  sizeCode: string | null;
  treadDepths: string | null;
  startsAt: number;
  endsAt: number;
  priceCents: number;
  autoRenew: boolean;
  reminderSentAt: number | null;
  notes: string | null;
  vehicleYear: number | null;
  vehicleMake: string | null;
  vehicleModel: string | null;
  vehicleTrim: string | null;
  vehicleNickname: string | null;
};

type LinkedAppointment = {
  id: number;
  reference: string;
  startsAt: number;
  status: string;
  bay: number;
  durationMinutes: number;
};

function contractVehicleLabel(contract: Contract): string | null {
  if (contract.vehicleYear == null || !contract.vehicleMake || !contract.vehicleModel) {
    return null;
  }
  return vehicleLabel({
    year: contract.vehicleYear,
    make: contract.vehicleMake,
    model: contract.vehicleModel,
    trim: contract.vehicleTrim,
  });
}

function Summary({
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
      <span className="font-mono text-mono-label uppercase text-steel">{label}</span>
      <span className="font-mono text-[26px] leading-[30px] tracking-[-0.01em] text-chrome">
        {value}
      </span>
      <span className="text-small text-steel">{detail}</span>
    </Card>
  );
}

function FeaturedContract({
  contract,
  appointment,
  now,
}: {
  contract: Contract;
  appointment: LinkedAppointment | null;
  now: number;
}) {
  const vehicle = contractVehicleLabel(contract);
  const depths = parseTreadDepths(contract.treadDepths);
  const readyToSwap = contract.status === "ready_for_swap";

  return (
    <Card padding="none">
      <div className="grid grid-cols-1 lg:grid-cols-[300px_1fr]">
        {/* The set itself, in the tread programme it was racked in. */}
        <div className="flex flex-col gap-s-2 border-b border-edge p-s-5 lg:border-b-0 lg:border-r">
          <TireViewer
            pattern={patternFor(contract.season)}
            interactive
            height={260}
            className="w-full"
          />
          <span className="font-mono text-mono-label uppercase text-steel">
            {contract.season === "winter" ? "Winter set" : "Summer set"}
          </span>
        </div>

        <div className="flex flex-col gap-s-5 p-s-6">
          <div className="flex flex-wrap items-start justify-between gap-s-4">
            <div className="flex flex-col gap-s-2">
              <span className="font-mono text-mono-label uppercase text-steel">
                Rack location
              </span>
              {/* The number that says where your tires are, printed like a ticket. */}
              <Kinetic
                mode="chars"
                text={contract.bay}
                delay={200}
                className="font-mono text-[40px] font-medium leading-[42px] tracking-[0.01em] text-chrome"
              />
              <span className="font-mono text-[12px] leading-[16px] text-steel">
                {contract.reference}
              </span>
            </div>

            <div className="flex flex-col items-end gap-s-2">
              <StorageStatusChip status={contract.status} />
              {contract.autoRenew && <Chip>Auto-renews</Chip>}
            </div>
          </div>

          <Rule />

          <div className="flex flex-wrap gap-s-2">
            {contract.sizeCode && (
              <SpecBadge label="Size" value={contract.sizeCode} chamfered />
            )}
            <SpecBadge label="Tires" value={String(contract.tireCount)} chamfered />
            <SpecBadge
              label="Season"
              value={formatCents(contract.priceCents)}
              chamfered
            />
          </div>

          {contract.tireDescription && (
            <p className="text-body text-chrome">{contract.tireDescription}</p>
          )}

          {vehicle && (
            <p className="text-small text-steel">
              {vehicle}
              {contract.vehicleNickname && ` · “${contract.vehicleNickname}”`}
            </p>
          )}

          <SeasonTimeline contract={contract} now={now} />

          {depths.length > 0 && <TreadPanel depths={depths} />}

          {contract.notes && (
            <p className="border-l border-edge pl-s-4 text-small text-steel">
              {contract.notes}
            </p>
          )}

          <Rule />

          {appointment ? (
            <div className="flex flex-wrap items-center justify-between gap-s-3">
              <div className="flex flex-col gap-s-1">
                <span className="font-mono text-mono-label uppercase text-steel">
                  Booked in
                </span>
                <span className="font-mono text-mono-spec text-chrome">
                  {formatDayTime(appointment.startsAt)}
                </span>
                <span className="text-small text-steel">
                  Bay {appointment.bay} · {appointment.durationMinutes} minutes ·{" "}
                  {appointment.reference}
                </span>
              </div>
              <AppointmentStatusChip status={appointment.status} />
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-s-4">
              <Button href={SHOP.phoneHref}>
                {readyToSwap ? "Call to book the swap" : "Call the shop"}
              </Button>
              <span className="font-mono text-mono-spec text-steel">{SHOP.phone}</span>
            </div>
          )}

          {readyToSwap && contract.reminderSentAt && (
            <p className="text-small text-steel">
              We sent your swap reminder on {formatDay(contract.reminderSentAt)}.
            </p>
          )}
        </div>
      </div>
    </Card>
  );
}

function ContractCard({
  contract,
  appointment,
  now,
}: {
  contract: Contract;
  appointment: LinkedAppointment | null;
  now: number;
}) {
  const vehicle = contractVehicleLabel(contract);
  const depths = parseTreadDepths(contract.treadDepths);
  const past = contract.endsAt < now;

  return (
    <Card padding="s-6" className="flex flex-col gap-s-4">
      <div className="flex flex-wrap items-start justify-between gap-s-3">
        <div className="flex flex-col gap-s-1">
          <span className="font-mono text-[24px] leading-[28px] tracking-[0.01em] text-chrome">
            {contract.bay}
          </span>
          <span className="font-mono text-[12px] leading-[16px] text-steel">
            {contract.reference}
          </span>
        </div>
        <StorageStatusChip status={contract.status} />
      </div>

      <div className="flex flex-wrap gap-s-2">
        {contract.sizeCode && (
          <SpecBadge label="Size" value={contract.sizeCode} chamfered />
        )}
        <SpecBadge label="Tires" value={String(contract.tireCount)} chamfered />
        {contract.autoRenew && <Chip>Auto-renews</Chip>}
      </div>

      {contract.tireDescription && (
        <p className="text-small text-chrome">{contract.tireDescription}</p>
      )}

      {vehicle && <p className="text-small text-steel">{vehicle}</p>}

      <Rule />

      <div className="flex flex-wrap items-baseline justify-between gap-s-3">
        <span className="text-small text-steel">
          {past ? "Ran" : "Runs"} {formatDay(contract.startsAt)} &rarr;{" "}
          {formatDay(contract.endsAt)}
        </span>
        <span className="font-mono text-mono-spec text-chrome">
          {formatCents(contract.priceCents)}
        </span>
      </div>

      {depths.length > 0 && <TreadPanel depths={depths} compact />}

      {appointment && (
        <>
          <Rule />
          <div className="flex flex-wrap items-center justify-between gap-s-3">
            <span className="text-small text-steel">
              {formatDayTime(appointment.startsAt)} · bay{" "}
              <span className="font-mono text-chrome">{appointment.bay}</span>
            </span>
            <AppointmentStatusChip status={appointment.status} />
          </div>
        </>
      )}
    </Card>
  );
}

function SeasonTimeline({ contract, now }: { contract: Contract; now: number }) {
  const span = Math.max(contract.endsAt - contract.startsAt, 1);
  const elapsed = Math.min(Math.max(now - contract.startsAt, 0), span);
  const percent = Math.round((elapsed / span) * 100);

  return (
    <div className="flex flex-col gap-s-2">
      <div className="flex items-baseline justify-between gap-s-4">
        <span className="font-mono text-mono-label uppercase text-steel">
          In {formatDay(contract.startsAt)}
        </span>
        <span className="font-mono text-mono-label uppercase text-steel">
          Out {formatDay(contract.endsAt)}
        </span>
      </div>

      <div className="relative h-[6px] w-full bg-edge">
        <div className="bar-grow h-full bg-steel" style={{ width: `${percent}%` }} />
        {percent > 0 && percent < 100 && (
          <span
            aria-hidden="true"
            className="absolute top-[-3px] h-[12px] w-[2px] bg-torch"
            style={{ left: `calc(${percent}% - 1px)` }}
          />
        )}
      </div>

      <span className="text-small text-steel">
        {percent >= 100
          ? `Term ended ${relativeDays(contract.endsAt, now)}`
          : `${percent}% through the term · out ${relativeDays(contract.endsAt, now)}`}
      </span>
    </div>
  );
}

/**
 * Tread depths as taken at intake, in 32nds of an inch. Trade practice: a
 * winter set at 6/32" or less is worth watching, at 4/32" or less it is done.
 * We say so plainly rather than colouring everything red — the numbers are
 * the point.
 */
function TreadPanel({ depths, compact = false }: { depths: number[]; compact?: boolean }) {
  const lowest = Math.min(...depths);

  return (
    <div className="flex flex-col gap-s-2">
      <div className="flex items-baseline justify-between gap-s-4">
        <span className="font-mono text-mono-label uppercase text-steel">
          Tread at intake
        </span>
        <span className="font-mono text-[11px] leading-[14px] uppercase tracking-[0.18em] text-steel">
          {lowest <= 4 ? "Replace this set" : lowest <= 6 ? "Monitor" : "Healthy"}
        </span>
      </div>

      <ul className={compact ? "flex flex-col gap-s-1" : "flex flex-col gap-s-2"}>
        {depths.map((depth, index) => {
          const percent = Math.min(Math.round((depth / FULL_TREAD_32NDS) * 100), 100);
          const critical = depth <= 4;

          return (
            <li key={index} className="flex items-center gap-s-3">
              <span className="w-[24px] shrink-0 font-mono text-[11px] leading-[14px] uppercase tracking-[0.12em] text-steel">
                {CORNERS[index] ?? index + 1}
              </span>
              <span className="h-[6px] grow bg-edge">
                <span
                  className={`block h-full ${critical ? "bg-torch" : "bg-steel"}`}
                  style={{ width: `${percent}%`, transformOrigin: "left" }}
                />
              </span>
              <span className="w-[48px] shrink-0 text-right font-mono text-[13px] leading-[18px] text-chrome">
                {depth}/32
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Step({
  index,
  title,
  body,
}: {
  index: string;
  title: string;
  body: string;
}) {
  return (
    <Card padding="s-5" className="flex flex-col gap-s-2">
      <span className="font-mono text-mono-label uppercase text-steel">{index}</span>
      <h3 className="text-subhead normal-case text-chrome">{title}</h3>
      <p className="text-small text-steel">{body}</p>
    </Card>
  );
}
