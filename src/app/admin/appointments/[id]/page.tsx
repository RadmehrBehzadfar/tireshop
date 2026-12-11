import { notFound } from "next/navigation";

import { AppointmentNoteForm, AppointmentRescheduleForm } from "@/components/admin/AppointmentForms";
import { DataPoint, Footnote, PageHeader, Section } from "@/components/admin/Shell";
import { StatusActions } from "@/components/admin/StatusActions";
import { AppointmentStatusPill, OrderStatusPill, StorageStatusPill } from "@/components/admin/StatusPill";
import { RowLink } from "@/components/admin/Table";
import { Button } from "@/components/ui";
import { rescheduleAppointment, updateAppointmentNote, updateAppointmentStatus } from "@/lib/admin/appointment-actions";
import { getAppointmentDetail } from "@/lib/admin/order-reads";
import { isRowId } from "@/lib/admin/queries";
import {
  APPOINTMENT_MOVABLE,
  APPOINTMENT_STATUS_LABELS,
  APPOINTMENT_TRANSITION_VERBS,
  APPOINTMENT_TRANSITIONS,
  APPOINTMENT_TYPE_LABELS,
  PAYMENT_STATUS_LABELS,
} from "@/lib/admin/status";
import { formatClock, formatDayGap, formatDayTime, formatWeekday } from "@/lib/admin/time";
import type { AppointmentStatus, PaymentStatus } from "@/db/enums";
import { requireRole } from "@/lib/auth/session";
import { recordStaffAccess } from "@/lib/compliance/access-log";

/**
 * One job on the bay book: what it is, who it is for, where it stands, and the
 * two things the counter changes about it — the state, and the slot.
 *
 * `appointments.bay` is a service ramp, 1–4. It has nothing to do with a
 * storage contract's rack code, which this page links to by reference only.
 */
export default async function AppointmentDetailPage({ params }: { params: Promise<{ id: string }> }) {
  // getAppointmentDetail checks the role again; neither check relies on the other.
  await requireRole("owner", "staff");

  const { id } = await params;
  const appointmentId = Number(id);
  if (!isRowId(appointmentId)) notFound();

  const detail = await getAppointmentDetail(appointmentId);
  if (detail == null) notFound();

  const { appointment, actor } = detail;
  // P-089: a staff read of a booking is recorded. Never throws.
  await recordStaffAccess({ id: actor.user.id, email: actor.user.email, role: actor.user.role }, "appointment", appointment.id, {
    ip: actor.ip ?? null,
  });

  const status = appointment.status as AppointmentStatus;
  // A slot that has passed cannot be re-booked (the action refuses it too).
  const transitions = (APPOINTMENT_TRANSITIONS[status] ?? []).filter(
    (next) => next !== "booked" || appointment.startsAt > detail.now,
  );
  const movable = (APPOINTMENT_MOVABLE as readonly string[]).includes(status);
  const primary = transitions.find((next) => next !== "cancelled" && next !== "no_show");

  return (
    <>
      <PageHeader
        eyebrow={APPOINTMENT_TYPE_LABELS[appointment.type] ?? "Appointment"}
        title={appointment.reference}
        description={
          <>
            {formatWeekday(appointment.startsAt)} · {formatClock(appointment.startsAt)} to {formatClock(appointment.endsAt)} ·
            bay {appointment.bay} · {formatDayGap(detail.now, appointment.startsAt)}
          </>
        }
        actions={
          <>
            <AppointmentStatusPill status={appointment.status} />
            <Button href="/admin/appointments" variant="ghost" size="sm">
              The book
            </Button>
          </>
        }
      />

      <div className="grid gap-s-5 lg:grid-cols-[minmax(0,2fr)_minmax(300px,1fr)]">
        <div className="min-w-0">
          <Section title="The job" className="mt-0">
            <div className="chamfer-14 grid gap-s-4 border border-edge bg-panel p-s-5 sm:grid-cols-2">
              <DataPoint label="Job" value={APPOINTMENT_TYPE_LABELS[appointment.type] ?? appointment.type} />
              <DataPoint label="Service line" value={detail.serviceName ?? "None recorded"} />
              <DataPoint label="Slot" value={formatDayTime(appointment.startsAt)} mono />
              <DataPoint label="Bay" value={String(appointment.bay)} mono />
              <DataPoint label="Booked for" value={`${appointment.durationMinutes} min`} mono />
              <DataPoint label="Booked" value={formatDayTime(appointment.createdAt)} mono />
              {appointment.customerNote != null && (
                <DataPoint
                  className="sm:col-span-2"
                  label="Customer's note"
                  value={<span className="whitespace-pre-wrap text-small text-steel">“{appointment.customerNote}”</span>}
                />
              )}
            </div>
          </Section>

          <Section title="Tech note" description="What was found and what was done. Internal: not shown on the customer's pages. A customer who downloads their data or asks for it will see it." className="mt-s-5">
            <div className="chamfer-14 border border-edge bg-panel p-s-5">
              <AppointmentNoteForm action={updateAppointmentNote} appointmentId={appointment.id} note={appointment.techNote} />
            </div>
          </Section>

          <Section title="History" description="Every change to this booking, who made it and when." className="mt-s-5">
            {detail.history.length === 0 ? (
              <div className="chamfer-14 border border-edge bg-panel px-s-5 py-s-4">
                <p className="text-small text-steel">Nothing logged against this booking yet.</p>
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
              action={updateAppointmentStatus}
              idName="appointmentId"
              id={appointment.id}
              size="md"
              primary={primary}
              options={transitions.map((next) => ({ value: next, label: APPOINTMENT_TRANSITION_VERBS[next] }))}
              emptyMessage={`${APPOINTMENT_STATUS_LABELS[status]} — closed out.`}
            />
            {status === "cancelled" && (
              <p className="mt-s-4 text-small text-steel">
                The slot was given back when this was cancelled. Re-booking takes it again only if it is still free.
              </p>
            )}
          </Panel>

          {movable && (
            <Panel title="Move to another slot">
              <AppointmentRescheduleForm action={rescheduleAppointment} appointmentId={appointment.id} slots={detail.slots} />
            </Panel>
          )}

          <Panel title="Customer">
            {detail.customer == null ? (
              <p className="text-small text-steel">Walk-in — no account behind this booking.</p>
            ) : (
              <div className="flex flex-col gap-s-3">
                <DataPoint
                  label="Name"
                  value={<RowLink href={`/admin/customers/${detail.customer.id}`}>{detail.customer.name}</RowLink>}
                />
                {detail.customer.phone != null && <DataPoint label="Phone" value={detail.customer.phone} mono />}
                {detail.customer.email != null && <DataPoint label="Email" value={detail.customer.email} mono />}
              </div>
            )}
          </Panel>

          {detail.vehicle != null && (
            <Panel title="Vehicle">
              <div className="flex flex-col gap-s-3">
                <DataPoint label="Car" value={detail.vehicle.label} />
                {detail.vehicle.sizeCode != null && <DataPoint label="Fitment" value={detail.vehicle.sizeCode} mono />}
                {detail.vehicle.plate != null && <DataPoint label="Plate" value={detail.vehicle.plate} mono />}
              </div>
            </Panel>
          )}

          {detail.order != null && (
            <Panel title="Order">
              <div className="flex flex-col gap-s-3">
                <div className="flex items-baseline justify-between gap-s-3">
                  <RowLink href={`/admin/orders/${detail.order.id}`} mono>
                    {detail.order.reference}
                  </RowLink>
                  <OrderStatusPill status={detail.order.status} />
                </div>
                <p className="text-small text-steel">
                  Payment: {PAYMENT_STATUS_LABELS[detail.order.paymentStatus as PaymentStatus] ?? detail.order.paymentStatus}
                </p>
              </div>
            </Panel>
          )}

          {detail.storage != null && (
            <Panel title="Storage">
              <div className="flex items-baseline justify-between gap-s-3">
                <RowLink href={`/admin/storage/${detail.storage.id}`} mono>
                  {detail.storage.reference}
                </RowLink>
                <StorageStatusPill status={detail.storage.status} />
              </div>
              <p className="mt-s-1 font-mono text-[11px] text-steel">rack {detail.storage.bay}</p>
            </Panel>
          )}
        </div>
      </div>

      <Footnote>
        Times are Toronto time. Moving a booking re-checks the slot on the server and picks a free bay; tell the customer
        the new time. Every change is written to the audit log against your account.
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
