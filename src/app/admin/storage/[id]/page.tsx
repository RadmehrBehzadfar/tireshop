import { notFound } from "next/navigation";

import { DataPoint, Footnote, PageHeader, Section } from "@/components/admin/Shell";
import { StatGrid, StatTile } from "@/components/admin/Stat";
import { SingleAction, StatusActions } from "@/components/admin/StatusActions";
import { AppointmentStatusPill, StorageStatusPill } from "@/components/admin/StatusPill";
import {
  StorageCustomerEmailForm,
  StorageDetailsForm,
  StorageReassignForm,
  StorageRenewForm,
} from "@/components/admin/StorageContractForms";
import { RowLink } from "@/components/admin/Table";
import { readParam } from "@/components/admin/urls";
import { Button } from "@/components/ui";
import { getStorageContractDetail } from "@/lib/admin/order-reads";
import { isRowId } from "@/lib/admin/queries";
import {
  APPOINTMENT_TYPE_LABELS,
  formatStoredCents,
  STORAGE_SEASON_LABELS,
  STORAGE_STATUS_LABELS,
  STORAGE_TRANSITION_VERBS,
  STORAGE_TRANSITIONS,
} from "@/lib/admin/status";
import {
  logStorageReminderCall,
  reassignStorageBay,
  setCounterAccountEmail,
  renewStorageContract,
  sendStorageReminder,
  updateStorageDetails,
  updateStorageStatus,
} from "@/lib/admin/storage-actions";
import { formatDay, formatDayGap, formatDayTime, SHOP_TIMEZONE } from "@/lib/admin/time";
import { STORAGE_OCCUPYING_STATUSES, type StorageStatus } from "@/db/enums";
import { requireRole } from "@/lib/auth/session";
import { recordStaffAccess } from "@/lib/compliance/access-log";
import { SERVICE_REMINDER_WORDING_V1 } from "@/lib/compliance/consent";
import { formatCentsPlain } from "@/lib/money";

/** `30 Apr` — short enough for a stat tile; the year goes in the hint. */
const tileDay = new Intl.DateTimeFormat("en-GB", { timeZone: SHOP_TIMEZONE, day: "numeric", month: "short" });
const tileYear = new Intl.DateTimeFormat("en-GB", { timeZone: SHOP_TIMEZONE, year: "numeric" });

/**
 * One storage contract: the bay tag, what is on the shelf and how worn it is,
 * and everything the counter does with it — move it, swap and renew it into
 * next season, remind the customer, hand it back.
 *
 * `bay` here is a rack position ("B-14-03": block, rack, shelf). It is not an
 * appointment's service bay, and the page says "rack" and "shelf" throughout.
 */
export default async function StorageContractPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // getStorageContractDetail checks the role again; neither check relies on the other.
  await requireRole("owner", "staff");

  const { id } = await params;
  const contractId = Number(id);
  if (!isRowId(contractId)) notFound();

  const detail = await getStorageContractDetail(contractId);
  if (detail == null) notFound();

  const { contract, customer, actor, now } = detail;
  // P-089: a staff read of a storage contract is recorded. Never throws.
  await recordStaffAccess({ id: actor.user.id, email: actor.user.email, role: actor.user.role }, "storage_contract", contract.id, {
    ip: actor.ip ?? null,
  });

  const query = await searchParams;
  const created = readParam(query, "created") === "1";
  const renewed = readParam(query, "renewed") === "1";

  const status = contract.status as StorageStatus;
  const transitions = STORAGE_TRANSITIONS[status] ?? [];
  const holdsShelf = (STORAGE_OCCUPYING_STATUSES as readonly string[]).includes(status);
  const inRack = status === "active" || status === "ready_for_swap";
  const setLabel = STORAGE_SEASON_LABELS[contract.season] ?? contract.season;
  const nextSetLabel = STORAGE_SEASON_LABELS[detail.renewal.season] ?? detail.renewal.season;
  const priceDollars = formatCentsPlain(contract.priceCents);

  return (
    <>
      <PageHeader
        eyebrow="Storage contract"
        title={contract.reference}
        description={
          <>
            Rack <span className="font-mono text-chrome">{contract.bay}</span> · {setLabel} · {formatDay(contract.startsAt)} to{" "}
            {formatDay(contract.endsAt)}
          </>
        }
        actions={
          <>
            <StorageStatusPill status={contract.status} />
            <Button href="/admin/storage" variant="ghost" size="sm">
              The rack
            </Button>
          </>
        }
      />

      {(created || renewed) && (
        <p role="status" className="mb-s-4 text-small text-confirm">
          {created
            ? `Saved. ${contract.reference} is on rack ${contract.bay} — write the tag below on the set.`
            : `Renewed. ${contract.reference} is next season's contract on rack ${contract.bay}; the old one is closed.`}
        </p>
      )}

      <StatGrid columns={4} className="mb-s-5">
        <StatTile label="Rack" value={contract.bay} hint={`${contract.tireCount} tires · ${setLabel.toLowerCase()}`} accent />
        <StatTile
          label="Season fee"
          value={formatStoredCents(contract.priceCents)}
          hint={contract.autoRenew ? "Renews itself next season" : "Renews by hand"}
        />
        <StatTile
          label="Swap window"
          value={tileDay.format(contract.endsAt)}
          hint={`${tileYear.format(contract.endsAt)} · opens ${formatDayGap(now, contract.endsAt)}`}
        />
        <StatTile
          label="Reminder"
          value={contract.reminderSentAt == null ? "—" : tileDay.format(contract.reminderSentAt)}
          hint={contract.reminderSentAt == null ? "Not reminded this season." : "Reminded this season."}
        />
      </StatGrid>

      <div className="grid gap-s-5 lg:grid-cols-[minmax(0,2fr)_minmax(300px,1fr)]">
        <div className="min-w-0">
          <Section title="Bay tag" description="What goes on the set, so it comes back to the right car." className="mt-0">
            <div className="chamfer-14 border border-edge bg-panel p-s-5">
              <div className="flex flex-wrap items-baseline justify-between gap-s-4 border-b border-edge pb-s-4">
                <span className="font-mono text-heading text-chrome">{contract.bay}</span>
                <span className="font-mono text-mono-spec text-steel">{contract.reference}</span>
              </div>
              <div className="mt-s-4 grid gap-s-4 sm:grid-cols-2 xl:grid-cols-3">
                <DataPoint label="Customer" value={customer.name} />
                <DataPoint label="Phone" value={customer.phone ?? "—"} mono />
                <DataPoint label="Vehicle" value={detail.vehicle?.label ?? "Not recorded"} />
                <DataPoint label="Set" value={`${contract.tireCount} × ${contract.sizeCode ?? "size not recorded"}`} mono />
                <DataPoint label="Season" value={setLabel} />
                <DataPoint label="Back on the car" value={formatDay(contract.endsAt)} mono />
              </div>
              {contract.treadDepths.length > 0 && (
                <p className="mt-s-4 border-t border-edge pt-s-3 font-mono text-[12px] text-steel">
                  Tread at intake (32nds): <span className="text-chrome">{contract.treadDepths.join(" · ")}</span>
                </p>
              )}
              {contract.tireDescription != null && (
                <p className="mt-s-2 text-small text-steel">{contract.tireDescription}</p>
              )}
            </div>
          </Section>

          <Section title="What is stored" description="As the tech found it. Every change is logged." className="mt-s-5">
            <div className="chamfer-14 border border-edge bg-panel p-s-5">
              <StorageDetailsForm
                action={updateStorageDetails}
                contractId={contract.id}
                canEditPrice={actor.isOwner}
                initial={{
                  tireCount: contract.tireCount,
                  sizeCode: contract.sizeCode,
                  tireDescription: contract.tireDescription,
                  treadDepths: contract.treadDepths,
                  notes: contract.notes,
                  autoRenew: contract.autoRenew,
                  priceDollars,
                }}
              />
            </div>
          </Section>

          <Section title="History" description="Every change to this contract, who made it and when." className="mt-s-5">
            {detail.history.length === 0 ? (
              <div className="chamfer-14 border border-edge bg-panel px-s-5 py-s-4">
                <p className="text-small text-steel">Nothing logged against this contract yet.</p>
              </div>
            ) : (
              <ol className="chamfer-14 border border-edge bg-panel">
                {detail.history.map((entry) => (
                  <li key={entry.id} className="border-b border-edge px-s-5 py-s-3 last:border-b-0">
                    <div className="flex flex-wrap items-baseline justify-between gap-s-3">
                      <span className="text-small text-chrome">{entry.summary}</span>
                      <span className="font-mono text-[11px] text-steel">{formatDayTime(entry.occurredAt)}</span>
                    </div>
                    <p className="mt-s-1 font-mono text-[11px] text-steel">
                      {entry.actorEmail ?? "system"}
                      {entry.actorRole == null ? "" : ` · ${entry.actorRole}`}
                    </p>
                  </li>
                ))}
              </ol>
            )}
          </Section>
        </div>

        <div className="flex min-w-0 flex-col gap-s-5">
          <Panel title="Move it along">
            <StatusActions
              action={updateStorageStatus}
              idName="contractId"
              id={contract.id}
              size="md"
              options={transitions.map((next) => ({ value: next, label: STORAGE_TRANSITION_VERBS[next] }))}
              emptyMessage={`${STORAGE_STATUS_LABELS[status]} — nothing left to do.`}
            />
          </Panel>

          {inRack && (
            <Panel title="Swap reminder">
              {contract.reminderSentAt != null ? (
                <p className="text-small text-steel">Reminded on {formatDay(contract.reminderSentAt)}. Once a season is enough.</p>
              ) : (
                <div className="flex flex-col gap-s-3">
                  {customer.email != null && customer.mayRemind && customer.emailVerified && now >= detail.reminderOpensAt ? (
                    <SingleAction
                      action={sendStorageReminder}
                      idName="contractId"
                      id={contract.id}
                      label="Email the reminder"
                      doneLabel="Reminder queued"
                    />
                  ) : (
                    <p className="text-small text-steel">
                      {customer.closed
                        ? "The account is closed; it is not written to."
                        : customer.email == null
                          ? "No email address on file."
                          : !customer.mayRemind
                            ? "They have not asked for swap reminders by email, or have turned them off."
                            : !customer.emailVerified
                              ? "Their email address is not confirmed yet, so reminders wait."
                              : `The reminder email can go from ${formatDay(detail.reminderOpensAt)}, two weeks before the swap window; the daily run sends it then.`}{" "}
                      {customer.phone != null && !customer.closed ? `Call them on ${customer.phone}.` : ""}
                    </p>
                  )}
                  <SingleAction
                    action={logStorageReminderCall}
                    idName="contractId"
                    id={contract.id}
                    label="Log a call instead"
                    doneLabel="Call logged"
                    variant="ghost"
                  />
                </div>
              )}
            </Panel>
          )}

          {inRack && (
            <Panel title="Swap and renew">
              <StorageRenewForm
                action={renewStorageContract}
                contractId={contract.id}
                bay={contract.bay}
                freeBays={detail.freeBays}
                windowLabel={detail.renewal.label}
                nextSetLabel={nextSetLabel}
                initial={{ tireCount: contract.tireCount, sizeCode: contract.sizeCode, priceDollars }}
                canEditPrice={actor.isOwner}
              />
            </Panel>
          )}

          {holdsShelf && (
            <Panel title="Move to another shelf">
              <StorageReassignForm
                action={reassignStorageBay}
                contractId={contract.id}
                bay={contract.bay}
                freeBays={detail.freeBays}
              />
            </Panel>
          )}

          <Panel title="Customer">
            <div className="flex flex-col gap-s-3">
              <DataPoint label="Name" value={<RowLink href={`/admin/customers/${customer.id}`}>{customer.name}</RowLink>} />
              {customer.phone != null && <DataPoint label="Phone" value={customer.phone} mono />}
              <DataPoint
                label="Email"
                value={
                  customer.email == null
                    ? "None on file"
                    : `${customer.email}${customer.emailVerified ? "" : " (not confirmed)"}`
                }
                mono={customer.email != null}
              />
              {customer.placeholder && actor.isOwner && (
                <div className="border-t border-edge pt-s-3">
                  <StorageCustomerEmailForm
                    action={setCounterAccountEmail}
                    userId={customer.id}
                    contractId={contract.id}
                    reminderWording={SERVICE_REMINDER_WORDING_V1}
                  />
                </div>
              )}
              {customer.placeholder && !actor.isOwner && (
                <p className="text-small text-steel">The owner can add their email address here.</p>
              )}
              {contract.orderId != null && contract.orderReference != null && (
                <DataPoint
                  label="Booked with order"
                  value={
                    <RowLink href={`/admin/orders/${contract.orderId}`} mono>
                      {contract.orderReference}
                    </RowLink>
                  }
                />
              )}
            </div>
          </Panel>

          {detail.related.length > 0 && (
            <Panel title="Their other contracts">
              <ul className="flex flex-col gap-s-3">
                {detail.related.map((other) => (
                  <li key={other.id}>
                    <div className="flex items-baseline justify-between gap-s-3">
                      <RowLink href={`/admin/storage/${other.id}`} mono>
                        {other.reference}
                      </RowLink>
                      <StorageStatusPill status={other.status} />
                    </div>
                    <p className="mt-s-1 font-mono text-[11px] text-steel">
                      rack {other.bay} · {STORAGE_SEASON_LABELS[other.season] ?? other.season} · {formatDay(other.startsAt)} →{" "}
                      {formatDay(other.endsAt)}
                    </p>
                  </li>
                ))}
              </ul>
            </Panel>
          )}

          {detail.appointments.length > 0 && (
            <Panel title="Bookings">
              <ul className="flex flex-col gap-s-3">
                {detail.appointments.map((appointment) => (
                  <li key={appointment.id} className="flex items-baseline justify-between gap-s-3">
                    <span className="min-w-0">
                      <RowLink href={`/admin/appointments/${appointment.id}`}>
                        {APPOINTMENT_TYPE_LABELS[appointment.type] ?? appointment.type}
                      </RowLink>
                      <span className="mt-s-1 block font-mono text-[11px] text-steel">
                        {appointment.reference} · {formatDayTime(appointment.startsAt)}
                      </span>
                    </span>
                    <AppointmentStatusPill status={appointment.status} />
                  </li>
                ))}
              </ul>
            </Panel>
          )}
        </div>
      </div>

      <Footnote>
        Season fees are shown before HST. A shelf holds one live set: moving, renewing or re-racking a contract onto a shelf
        that is holding another set is refused. Every change and every reminder is written to the audit log against your
        account.
      </Footnote>
    </>
  );
}

function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="chamfer-14 border border-edge bg-panel p-s-5">
      <h2 className="mb-s-4 font-mono text-mono-label uppercase text-steel">{title}</h2>
      {children}
    </section>
  );
}
