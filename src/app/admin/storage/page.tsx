import { ChartFrame, SplitBar, type SeriesTone } from "@/components/admin/charts";
import { FilterBar } from "@/components/admin/FilterBar";
import { Footnote, PageHeader, Section } from "@/components/admin/Shell";
import { StatGrid, StatTile, formatBps } from "@/components/admin/Stat";
import { SingleAction, StatusActions } from "@/components/admin/StatusActions";
import { StatusPill, StorageStatusPill } from "@/components/admin/StatusPill";
import {
  EmptyRow,
  MoneyTD,
  RowLink,
  TBody,
  TD,
  TH,
  THead,
  TR,
  Table,
  TableFrame,
  Tick,
  TickHead,
} from "@/components/admin/Table";
import { readEnum, readParam } from "@/components/admin/urls";
import { markStorageReminderSent, updateStorageStatus } from "@/lib/admin/actions";
import { listStorage } from "@/lib/admin/queries";
import {
  STORAGE_STATUS_LABELS,
  STORAGE_TRANSITIONS,
  STORAGE_TRANSITION_VERBS,
} from "@/lib/admin/status";
import { addDays, formatDay, formatDayGap, startOfDay } from "@/lib/admin/time";
import { STORAGE_STATUSES, type StorageStatus } from "@/db";
import { requireRole } from "@/lib/auth/session";
import { formatCents } from "@/lib/money";

/**
 * The rack.
 *
 * Seasonal storage is the recurring half of this business: a customer who
 * leaves a set here in April is a customer who comes back in November, and
 * again in April, and books an install every time. So this page is built
 * around the renewal rather than around the contract — the register is sorted
 * soonest-ending first, every contract inside the renewal window carries a
 * marker, and the two things the counter actually does about it (log the swap
 * reminder, move the contract on) are on the row.
 *
 * `storage_contracts.bay` is a TEXT rack code — "B-14-03" is block B, rack 14,
 * shelf 03. It has nothing to do with `appointments.bay`, which is an integer
 * service bay 1–4. They are never joined and never rendered as the same thing;
 * this page says "rack" throughout and the bay board says "bay".
 */

const PATH = "/admin/storage";

const SEASONS = ["all", "winter", "summer"] as const;
type SeasonFilter = (typeof SEASONS)[number];

const SEASON_LABELS: Record<string, string> = {
  winter: "Winter set",
  summer: "Summer set",
};

/**
 * The renewal window. Kept in step with the 75 days `listStorage` uses for
 * `expiringSoon`, so the tile and the row markers can never disagree.
 */
const RENEWAL_WINDOW_DAYS = 75;

const BLOCK_TONES: SeriesTone[] = ["chrome", "steel", "edge"];

export default async function StoragePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // The query layer re-checks this before it touches the database; the page
  // checks it too, because a page that renders before its data is fetched has
  // already leaked its shape.
  await requireRole("owner", "staff");

  const params = await searchParams;

  const filters = {
    status: readEnum<StorageStatus | "all">(
      params,
      "status",
      [...STORAGE_STATUSES, "all"],
      "all",
    ),
    season: readEnum<SeasonFilter>(params, "season", SEASONS, "all"),
    query: readParam(params, "q"),
  };

  const data = await listStorage(filters);
  const { now, rows } = data;

  const renewalCutoff = addDays(startOfDay(now), RENEWAL_WINDOW_DAYS);
  const live = rows.filter(
    (row) => row.status === "active" || row.status === "ready_for_swap",
  );
  const due = live.filter((row) => row.endsAt < renewalCutoff);
  const dueIds = new Set(due.map((row) => row.id));

  const dueValueCents = due.reduce((total, row) => total + row.priceCents, 0);
  const dueAutoRenew = due.filter((row) => row.autoRenew).length;
  const toChase = due.filter((row) => row.reminderSentAt == null).length;

  const countOf = (status: StorageStatus) =>
    data.counts.find((row) => row.status === status)?.count ?? 0;
  const inRack = countOf("active") + countOf("ready_for_swap");

  const occupancyParts = data.occupancy.map((block, index) => ({
    label: `Block ${block.block}`,
    value: block.contracts,
    tone: BLOCK_TONES[index % BLOCK_TONES.length],
  }));

  const statusOptions = [
    {
      value: "all",
      label: `Any state (${data.counts.reduce((total, row) => total + row.count, 0)})`,
    },
    ...STORAGE_STATUSES.map((status) => ({
      value: status,
      label: `${STORAGE_STATUS_LABELS[status]} (${countOf(status)})`,
    })),
  ];

  return (
    <>
      <PageHeader
        eyebrow="Storage"
        title="The rack"
        description="Every set we are holding, soonest-ending first. A contract inside the renewal window is a renewal waiting to be booked — chase it here, then move it on when the tires actually go back on the car."
      />

      <StatGrid columns={4} className="mb-s-4">
        <StatTile
          label="Sets in the rack"
          value={String(inRack)}
          hint={`${countOf("ready_for_swap")} already flagged ready to swap · ${countOf(
            "awaiting_dropoff",
          )} awaiting drop-off`}
        />
        <StatTile
          label="Season fees on the books"
          value={formatCents(data.seasonValueCents)}
          hint={`${formatBps(data.autoRenewShareBps, 0)} of live contracts renew themselves`}
        />
        <StatTile
          label={`Due inside ${RENEWAL_WINDOW_DAYS} days`}
          value={String(data.expiringSoon)}
          hint={`${formatCents(dueValueCents)} up for renewal · ${dueAutoRenew} auto-renew`}
          accent
        />
        <StatTile
          label="Still to chase"
          value={String(toChase)}
          hint={
            toChase === 0
              ? "Every renewal due has had its reminder logged."
              : "Due, with no swap reminder logged against it yet."
          }
        />
      </StatGrid>

      <ChartFrame
        title="Where the sets sit"
        note={
          occupancyParts.length === 0
            ? "Nothing on the racks."
            : "Sets held in each block, across every live contract on file. A rack code reads block · rack · shelf — B-14-03 is block B, rack 14, shelf 3."
        }
      >
        {occupancyParts.length === 0 ? (
          <p className="py-s-3 text-small text-steel">
            No block is holding a set right now.
          </p>
        ) : (
          <SplitBar
            parts={occupancyParts}
            format="count"
            ariaLabel="Storage contracts held in each rack block"
          />
        )}
      </ChartFrame>

      <Section
        title="Every contract"
        description="Filter by state, season, rack code, contract reference or customer name."
      >
        <FilterBar
          path={PATH}
          values={{
            status: filters.status,
            season: filters.season,
            q: filters.query,
          }}
          fields={[
            {
              kind: "select",
              name: "status",
              label: "State",
              options: statusOptions,
              width: "w-[230px]",
            },
            {
              kind: "select",
              name: "season",
              label: "Season in the rack",
              options: [
                { value: "all", label: "Either season" },
                { value: "winter", label: "Winter sets" },
                { value: "summer", label: "Summer sets" },
              ],
              width: "w-[180px]",
            },
            {
              kind: "text",
              name: "q",
              label: "Rack, reference or customer",
              placeholder: "B-14-03",
              width: "w-[260px]",
            },
          ]}
          resultLabel={`${rows.length} ${rows.length === 1 ? "contract" : "contracts"} · ${
            due.length
          } inside the renewal window`}
        />

        <TableFrame>
          <Table minWidth={1220}>
            <THead>
              <tr>
                <TickHead />
                <TH>Rack</TH>
                <TH>Contract</TH>
                <TH>Customer</TH>
                <TH>Vehicle</TH>
                <TH>Set stored</TH>
                <TH>Term</TH>
                <TH>Renewal</TH>
                <TH align="right">Season fee</TH>
                <TH>State</TH>
                <TH>Next move</TH>
              </tr>
            </THead>
            <TBody>
              {rows.length === 0 ? (
                <EmptyRow colSpan={11}>
                  No contract matches those filters. Clear them to see the whole rack.
                </EmptyRow>
              ) : (
                rows.map((contract) => {
                  const status = contract.status as StorageStatus;
                  const transitions = STORAGE_TRANSITIONS[status] ?? [];
                  const isDue = dueIds.has(contract.id);

                  return (
                    <TR key={contract.id}>
                      <Tick />
                      <TD mono>{contract.bay}</TD>
                      <TD mono muted>
                        <span className="block text-chrome">{contract.reference}</span>
                        <span className="mt-s-1 block font-body text-small">
                          {SEASON_LABELS[contract.season] ?? contract.season}
                        </span>
                      </TD>
                      <TD>
                        <RowLink href={`/admin/customers/${contract.customerId}`}>
                          {contract.customerName}
                        </RowLink>
                        {contract.customerPhone != null && (
                          <span className="mt-s-1 block font-mono text-[11px] text-steel">
                            {contract.customerPhone}
                          </span>
                        )}
                      </TD>
                      <TD muted>{contract.vehicle ?? "Not recorded"}</TD>
                      <TD>
                        <span className="block">
                          {contract.tireDescription ??
                            `${contract.tireCount} ${SEASON_LABELS[contract.season] ?? contract.season}`}
                        </span>
                        <span className="mt-s-1 block font-mono text-[11px] text-steel">
                          {contract.sizeCode ?? "size not recorded"} · {contract.tireCount} tires
                        </span>
                      </TD>
                      <TD mono muted>
                        <span className="block text-chrome">
                          {formatDay(contract.startsAt)} → {formatDay(contract.endsAt)}
                        </span>
                        <span className="mt-s-1 block">
                          ends {formatDayGap(now, contract.endsAt)}
                        </span>
                      </TD>
                      <TD>
                        {isDue ? (
                          <StatusPill label="Renewal due" tone="neutral" />
                        ) : (
                          <span className="text-steel">—</span>
                        )}
                        <span className="mt-s-2 block text-small text-steel">
                          {contract.autoRenew ? "Auto-renews" : "Renews by hand"}
                        </span>
                        <span className="mt-s-1 block font-mono text-[11px] text-steel">
                          {contract.reminderSentAt == null
                            ? "no reminder logged"
                            : `reminded ${formatDay(contract.reminderSentAt)}`}
                        </span>
                      </TD>
                      <MoneyTD>{formatCents(contract.priceCents)}</MoneyTD>
                      <TD>
                        <StorageStatusPill status={contract.status} />
                      </TD>
                      <TD>
                        <div className="flex min-w-[220px] flex-col gap-s-3">
                          <StatusActions
                            action={updateStorageStatus}
                            idName="contractId"
                            id={contract.id}
                            options={transitions.map((next) => ({
                              value: next,
                              label: STORAGE_TRANSITION_VERBS[next],
                            }))}
                            emptyMessage={`${STORAGE_STATUS_LABELS[status]} — nothing left to do.`}
                          />
                          {isDue && contract.reminderSentAt == null && (
                            <SingleAction
                              action={markStorageReminderSent}
                              idName="contractId"
                              id={contract.id}
                              label="Log swap reminder"
                              doneLabel="Reminder logged"
                            />
                          )}
                        </div>
                      </TD>
                    </TR>
                  );
                })
              )}
            </TBody>
          </Table>
        </TableFrame>
      </Section>

      <Footnote>
        Season fees are the price on the contract, charged once per season and shown here
        excluding HST. Rack totals and the auto-renew share cover every live contract on file;
        the renewal figures cover the {rows.length}{" "}
        {rows.length === 1 ? "contract" : "contracts"} matching the filters above. Moving a
        contract on or logging a reminder is written to the audit log against your account.
      </Footnote>
    </>
  );
}
