import { FilterBar } from "@/components/admin/FilterBar";
import { Footnote, PageHeader } from "@/components/admin/Shell";
import { StatGrid, StatTile } from "@/components/admin/Stat";
import { StatusActions } from "@/components/admin/StatusActions";
import { AppointmentStatusPill } from "@/components/admin/StatusPill";
import {
  EmptyRow,
  Pagination,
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
import { readEnum, readPage } from "@/components/admin/urls";
import { updateAppointmentStatus } from "@/lib/admin/appointment-actions";
import {
  APPOINTMENTS_PER_PAGE,
  listAppointments,
  type UpcomingAppointment,
} from "@/lib/admin/queries";
import {
  APPOINTMENT_STATUS_LABELS,
  APPOINTMENT_TRANSITION_VERBS,
  APPOINTMENT_TRANSITIONS,
  APPOINTMENT_TYPE_LABELS,
} from "@/lib/admin/status";
import { formatClock, formatDayGap, formatWeekday, startOfDay } from "@/lib/admin/time";
import {
  APPOINTMENT_STATUSES,
  APPOINTMENT_TYPES,
  type AppointmentStatus,
  type AppointmentType,
} from "@/db/enums";
import { requireRole } from "@/lib/auth/session";

/**
 * The bay board.
 *
 * The install and changeover book, read the way the shop reads it: down the
 * day, one day at a time. Rows are grouped under a day header rather than
 * repeating the date in every row, because on a busy Saturday the date is the
 * one thing nobody needs told nine times. Today opens the board.
 *
 * `appointments.bay` is an integer service bay, 1–4 — a physical ramp. It is
 * not the rack code on a storage contract, which is text like "B-14-03". The
 * two are unrelated and are never joined.
 */

const PATH = "/admin/appointments";

/** The shop has four ramps. Documented on the schema; the board shows all four. */
const SERVICE_BAYS = [1, 2, 3, 4];

const WINDOWS = ["upcoming", "past", "all"] as const;
type WindowFilter = (typeof WINDOWS)[number];

const WINDOW_LABELS: Record<WindowFilter, string> = {
  upcoming: "Today and everything after it",
  past: "Everything before today",
  all: "The whole book",
};

const COLUMNS = 9;

export default async function AppointmentsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // Re-checked inside `listAppointments` as well. Both checks are deliberate.
  await requireRole("owner", "staff");

  const params = await searchParams;

  const filters = {
    window: readEnum<WindowFilter>(params, "window", WINDOWS, "upcoming"),
    type: readEnum<AppointmentType | "all">(
      params,
      "type",
      [...APPOINTMENT_TYPES, "all"],
      "all",
    ),
    status: readEnum<AppointmentStatus | "all">(
      params,
      "status",
      [...APPOINTMENT_STATUSES, "all"],
      "all",
    ),
    page: readPage(params),
  };

  const data = await listAppointments(filters);
  const { now, rows } = data;
  const today = startOfDay(now);

  // Rows arrive ordered by slot — forwards for upcoming, backwards from the
  // latest for the past and the whole book — so consecutive rows sharing a day
  // are the day's block. Within a day the board always reads morning first.
  const days: { day: number; rows: UpcomingAppointment[] }[] = [];
  for (const row of rows) {
    const day = startOfDay(row.startsAt);
    const last = days[days.length - 1];
    if (last != null && last.day === day) last.rows.push(row);
    else days.push({ day, rows: [row] });
  }
  for (const entry of days) {
    entry.rows.sort((a, b) => a.startsAt - b.startsAt || a.bay - b.bay || a.id - b.id);
  }

  const todayRows = days.find((entry) => entry.day === today)?.rows ?? [];
  const onTheRamp = rows.filter((row) => row.status === "in_service").length;
  const unconfirmed = rows.filter((row) => row.status === "booked").length;

  const countOf = (status: AppointmentStatus) =>
    data.counts.find((row) => row.status === status)?.count ?? 0;

  const loadOf = (bay: number) =>
    data.bayLoad.find((row) => row.bay === bay)?.upcoming ?? 0;

  return (
    <>
      <PageHeader
        eyebrow="Bays"
        title="The book"
        description="Installs, changeovers, storage drop-offs and pickups, grouped by day. Today is at the top. Moving a job along from here is the same write the counter tablet makes."
      />

      <StatGrid columns={4} className="mb-s-4">
        <StatTile
          label="On the book today"
          value={String(todayRows.length)}
          hint={
            todayRows.length === 0
              ? "Nothing on the ramps in this view."
              : `First slot ${formatClock(todayRows[0].startsAt)} · last ${formatClock(
                  todayRows[todayRows.length - 1].startsAt,
                )}`
          }
        />
        <StatTile
          label="Next seven days"
          value={String(data.nextSevenDays)}
          hint="Booked, confirmed or already on the ramp."
          accent
        />
        <StatTile
          label="On the ramps now"
          value={String(onTheRamp)}
          hint={
            onTheRamp === 0 ? "No job is open in a bay." : "Jobs started and not yet finished."
          }
        />
        <StatTile
          label="Waiting on confirmation"
          value={String(unconfirmed)}
          hint={`${countOf("no_show")} no-shows on the book all told`}
        />
      </StatGrid>

      <div className="chamfer-14 mb-s-4 flex flex-wrap items-center gap-s-3 border border-edge bg-panel px-s-4 py-s-3">
        <span className="font-mono text-mono-label uppercase text-steel">Upcoming bay load</span>
        {SERVICE_BAYS.map((bay) => {
          const load = loadOf(bay);
          return (
            <span
              key={bay}
              className="chamfer-7 inline-flex items-center gap-s-2 border border-edge px-s-3 py-[3px]"
            >
              <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-steel">
                Bay {bay}
              </span>
              <span
                className={
                  load === 0
                    ? "font-mono text-[13px] text-disabled-text"
                    : "font-mono text-[13px] text-chrome"
                }
              >
                {load === 0 ? "—" : load}
              </span>
            </span>
          );
        })}
        <span className="text-small text-steel">
          Jobs still to run from today on, counted per ramp.
        </span>
      </div>

      <FilterBar
        path={PATH}
        values={{ window: filters.window, type: filters.type, status: filters.status }}
        fields={[
          {
            kind: "select",
            name: "window",
            label: "Window",
            options: WINDOWS.map((value) => ({ value, label: WINDOW_LABELS[value] })),
            width: "w-[250px]",
          },
          {
            kind: "select",
            name: "type",
            label: "Job",
            options: [
              { value: "all", label: "Any job" },
              ...APPOINTMENT_TYPES.map((type) => ({
                value: type,
                label: APPOINTMENT_TYPE_LABELS[type] ?? type,
              })),
            ],
            width: "w-[200px]",
          },
          {
            kind: "select",
            name: "status",
            label: "Status",
            options: [
              { value: "all", label: "Any status" },
              ...APPOINTMENT_STATUSES.map((status) => ({
                value: status,
                label: `${APPOINTMENT_STATUS_LABELS[status]} (${countOf(status)})`,
              })),
            ],
            width: "w-[210px]",
          },
        ]}
        resultLabel={`${data.total} ${data.total === 1 ? "job" : "jobs"} · this page spans ${
          days.length
        } ${days.length === 1 ? "day" : "days"} · ${WINDOW_LABELS[filters.window].toLowerCase()}`}
      />

      <TableFrame>
        <Table minWidth={1140}>
          <THead>
            <tr>
              <TickHead />
              <TH>Slot</TH>
              <TH align="right">Bay</TH>
              <TH>Job</TH>
              <TH>Service</TH>
              <TH>Customer</TH>
              <TH>Vehicle</TH>
              <TH>Order</TH>
              <TH>Status</TH>
              <TH>Next move</TH>
            </tr>
          </THead>
          <TBody>
            {rows.length === 0 ? (
              <EmptyRow colSpan={COLUMNS + 1}>
                Nothing on the book for that window. Widen it and try again.
              </EmptyRow>
            ) : (
              days.map((entry) => (
                <DayBlock key={entry.day} day={entry.day} isToday={entry.day === today} rows={entry.rows} now={now} />
              ))
            )}
          </TBody>
        </Table>
      </TableFrame>

      <Pagination
        path={PATH}
        params={{
          window: filters.window === "upcoming" ? undefined : filters.window,
          type: filters.type === "all" ? undefined : filters.type,
          status: filters.status === "all" ? undefined : filters.status,
        }}
        page={data.page}
        pageCount={data.pageCount}
        total={data.total}
        unit={`${data.total === 1 ? "job" : "jobs"} · ${APPOINTMENTS_PER_PAGE} to a page`}
      />

      <Footnote>
        Slot times are Toronto time on a 24-hour clock. A job can only be moved to a state the
        shop actually allows next — a booking goes confirmed, on the ramp, no-show or cancelled,
        and a finished job stays finished. Cancelling gives the slot back; open a job to move it to
        another slot or note what the tech found. Every move is written to the audit log against
        your account.
      </Footnote>
    </>
  );
}

/** One day of the book: a header rule, then the day's slots in order. */
function DayBlock({
  day,
  isToday,
  rows,
  now,
}: {
  day: number;
  isToday: boolean;
  rows: UpcomingAppointment[];
  now: number;
}) {
  const live = rows.filter(
    (row) => row.status !== "cancelled" && row.status !== "no_show",
  ).length;

  return (
    <>
      <tr className="border-b border-edge bg-panel-2">
        <td aria-hidden="true" className="w-[2px] p-0" />
        <td colSpan={9} className="px-s-3 py-s-2">
          <div className="flex flex-wrap items-baseline gap-s-3">
            <span className="flex items-center gap-s-2">
              <span
                aria-hidden="true"
                className={
                  isToday
                    ? "inline-block h-[12px] w-[2px] bg-torch"
                    : "inline-block h-[12px] w-[2px] bg-transparent"
                }
              />
              <span
                className={
                  isToday
                    ? "font-mono text-[12px] uppercase tracking-[0.12em] text-chrome"
                    : "font-mono text-[12px] uppercase tracking-[0.12em] text-steel"
                }
              >
                {formatWeekday(day)}
              </span>
            </span>
            <span className="font-mono text-[11px] uppercase tracking-[0.14em] text-steel">
              {formatDayGap(now, day)} · {rows.length} {rows.length === 1 ? "slot" : "slots"}
              {live !== rows.length ? ` · ${live} still standing` : ""}
            </span>
          </div>
        </td>
      </tr>

      {rows.map((appointment) => {
        const status = appointment.status as AppointmentStatus;
        // A slot that has passed cannot be re-booked (the action refuses it too).
        const transitions = (APPOINTMENT_TRANSITIONS[status] ?? []).filter(
          (next) => next !== "booked" || appointment.startsAt > now,
        );

        return (
          <TR key={appointment.id}>
            <Tick />
            <TD mono>
              <span className="block text-chrome">{formatClock(appointment.startsAt)}</span>
              <span className="mt-s-1 block text-steel">
                to {formatClock(appointment.endsAt)}
              </span>
            </TD>
            <TD align="right" mono>
              {appointment.bay}
            </TD>
            <TD>
              <RowLink href={`/admin/appointments/${appointment.id}`}>
                {APPOINTMENT_TYPE_LABELS[appointment.type] ?? appointment.type}
              </RowLink>
              <span className="mt-s-1 block font-mono text-[11px] text-steel">
                {appointment.reference}
              </span>
              {appointment.customerNote != null && (
                <span className="mt-s-2 block max-w-[30ch] text-small text-steel">
                  “{appointment.customerNote}”
                </span>
              )}
            </TD>
            <TD muted>{appointment.serviceName ?? "No service line"}</TD>
            <TD>
              {appointment.customerId == null ? (
                <span className="block">{appointment.customerName ?? "Walk-in"}</span>
              ) : (
                <RowLink href={`/admin/customers/${appointment.customerId}`}>
                  {appointment.customerName}
                </RowLink>
              )}
            </TD>
            <TD muted>{appointment.vehicle ?? "Not recorded"}</TD>
            <TD mono muted>
              {appointment.orderId == null || appointment.orderReference == null ? (
                "—"
              ) : (
                <RowLink href={`/admin/orders/${appointment.orderId}`} mono>
                  {appointment.orderReference}
                </RowLink>
              )}
            </TD>
            <TD>
              <AppointmentStatusPill status={appointment.status} />
            </TD>
            <TD>
              <div className="min-w-[210px]">
                <StatusActions
                  action={updateAppointmentStatus}
                  idName="appointmentId"
                  id={appointment.id}
                  options={transitions.map((next) => ({
                    value: next,
                    label: APPOINTMENT_TRANSITION_VERBS[next],
                  }))}
                  emptyMessage={`${APPOINTMENT_STATUS_LABELS[status]} — closed out.`}
                />
              </div>
            </TD>
          </TR>
        );
      })}
    </>
  );
}
