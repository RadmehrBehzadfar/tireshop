"use server";

/**
 * The bay book: moving a job through its day, moving it to another slot, and
 * the tech's note.
 *
 * Every export is a public endpoint, so each resolves the actor (owner or
 * staff) before it reads anything, and writes inside one transaction that
 * locks the appointment row, applies a conditional update from the status it
 * read, and writes the audit line before it commits.
 *
 * ── THE SLOT IS THE DATABASE'S TO GUARD ─────────────────────────────────────
 * A partial unique index on (bay, starts_at) ignores cancelled bookings. So a
 * cancellation gives the slot back by itself, and anything that re-takes a
 * slot — re-booking a cancelled job, moving a job — is refused by the index
 * if somebody else holds it by then, never double-booked.
 * ────────────────────────────────────────────────────────────────────────────
 */

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";

import { affected, APPOINTMENT_STATUSES, appointments, db, orders, type AppointmentStatus, type Tx } from "@/db";
import { availableSlots, firstFreeBay } from "@/components/shop/scheduling";
import { log } from "@/lib/platform/log";

import { adminActor } from "./access";
import { recordAudit } from "./audit";
import { isUniqueViolation, OrderRefusal } from "./order-effects";
import { RESCHEDULE_DAYS } from "./order-reads";
import { APPOINTMENT_MOVABLE, APPOINTMENT_STATUS_LABELS, APPOINTMENT_TRANSITIONS } from "./status";
import { formatClock, formatDay, nowMs } from "./time";
import type { ActionState } from "./types";

const SLOT_UNIQUE = "appointments_bay_slot_live_unique";

function failure(error: string): ActionState {
  return { ok: false, message: null, error };
}

function success(message: string): ActionState {
  return { ok: true, message, error: null };
}

function readId(formData: FormData, key: string): number | null {
  const raw = formData.get(key);
  if (typeof raw !== "string" || !/^\d{1,10}$/.test(raw.trim())) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647 ? parsed : null;
}

async function lockAppointment(tx: Tx, appointmentId: number) {
  const [row] = await tx
    .select()
    .from(appointments)
    .where(eq(appointments.id, appointmentId))
    .limit(1)
    .for("update");
  return row ?? null;
}

function revalidateBook(appointmentId: number): void {
  revalidatePath("/admin");
  revalidatePath("/admin/appointments");
  revalidatePath(`/admin/appointments/${appointmentId}`);
}

/**
 * Booked → confirmed → checked in (on the ramp) → completed, or no-show, or
 * cancelled. Cancelling frees the slot; re-booking a cancelled job takes it
 * back only if it is still free, still ahead, and its order was not called off.
 */
export async function updateAppointmentStatus(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await adminActor();

  const appointmentId = readId(formData, "appointmentId");
  if (appointmentId == null) return failure("No appointment was named.");
  const rawNext = String(formData.get("status") ?? "");
  if (!(APPOINTMENT_STATUSES as readonly string[]).includes(rawNext)) return failure("That is not an appointment state.");
  const next = rawNext as AppointmentStatus;

  const now = nowMs();
  try {
    const outcome = await db.transaction(async (tx) => {
      const appointment = await lockAppointment(tx, appointmentId);
      if (!appointment) return { kind: "missing" as const };
      const current = appointment.status as AppointmentStatus;
      if (!(APPOINTMENT_TRANSITIONS[current] ?? []).includes(next)) return { kind: "illegal" as const, current };

      // Re-booking takes the slot again: never one already gone, never for a
      // sale that was called off.
      if (next === "booked") {
        if (appointment.startsAt <= now) {
          throw new OrderRefusal(
            `${appointment.reference} was for ${formatDay(appointment.startsAt)} ${formatClock(appointment.startsAt)}, which has passed. Book the customer a new slot instead.`,
          );
        }
        if (appointment.orderId != null) {
          const [order] = await tx
            .select({ reference: orders.reference, status: orders.status })
            .from(orders)
            .where(eq(orders.id, appointment.orderId))
            .limit(1);
          if (order && (order.status === "cancelled" || order.status === "refunded")) {
            throw new OrderRefusal(
              `${appointment.reference} belongs to ${order.reference}, which is ${order.status}. A booking for a called-off order is not re-booked.`,
            );
          }
        }
      }

      const moved = await tx
        .update(appointments)
        .set({ status: next, updatedAt: now })
        .where(and(eq(appointments.id, appointmentId), eq(appointments.status, current)))
        .returning({ id: appointments.id });
      if (affected(moved) === 0) throw new OrderRefusal("The booking changed while you were looking at it. Reload it.");

      await recordAudit(
        tx,
        actor,
        {
          action: "update",
          entity: "appointment",
          entityId: appointmentId,
          summary: `${appointment.reference} → ${APPOINTMENT_STATUS_LABELS[next].toLowerCase()}`,
          before: { status: current },
          after: { status: next },
        },
        now,
      );
      return { kind: "ok" as const, reference: appointment.reference };
    });

    if (outcome.kind === "missing") return failure("That appointment no longer exists.");
    if (outcome.kind === "illegal") {
      return failure(`${APPOINTMENT_STATUS_LABELS[outcome.current]} cannot move to ${APPOINTMENT_STATUS_LABELS[next].toLowerCase()}.`);
    }
    revalidateBook(appointmentId);
    return success(
      next === "cancelled"
        ? `${outcome.reference} is cancelled. The slot is free again.`
        : `${outcome.reference} is ${APPOINTMENT_STATUS_LABELS[next].toLowerCase()}.`,
    );
  } catch (error) {
    if (error instanceof OrderRefusal) return failure(error.message);
    if (isUniqueViolation(error, SLOT_UNIQUE)) {
      return failure("That slot has been given to another booking since this one was cancelled. Move it to a new slot instead.");
    }
    log.error("admin.appointment_status_failed", error, { appointmentId });
    return failure("The change could not be saved. Nothing was written; try again.");
  }
}

/**
 * Move a booked or confirmed job to another slot the shop offers. The slot is
 * re-derived on the server from the same offer list the customer books from
 * (open hours, the hourly grid, a bay free) and a free bay is chosen inside
 * the transaction; a slot filled meanwhile is refused by the index.
 */
export async function rescheduleAppointment(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await adminActor();

  const appointmentId = readId(formData, "appointmentId");
  if (appointmentId == null) return failure("No appointment was named.");
  const raw = formData.get("startsAt");
  const startsAt = typeof raw === "string" && /^\d{1,15}$/.test(raw.trim()) ? Number(raw) : null;
  if (startsAt == null || !Number.isSafeInteger(startsAt)) return failure("Pick a new slot.");

  const now = nowMs();
  try {
    const outcome = await db.transaction(async (tx) => {
      const appointment = await lockAppointment(tx, appointmentId);
      if (!appointment) return { kind: "missing" as const };
      if (!(APPOINTMENT_MOVABLE as readonly string[]).includes(appointment.status)) {
        throw new OrderRefusal(
          `${appointment.reference} is ${APPOINTMENT_STATUS_LABELS[appointment.status as AppointmentStatus]?.toLowerCase() ?? appointment.status}; only a booked or confirmed job can move.`,
        );
      }
      if (appointment.startsAt === startsAt) return { kind: "same" as const, reference: appointment.reference };

      const days = await availableSlots(RESCHEDULE_DAYS, new Date(now), tx);
      const offered = days.some((day) => day.slots.some((slot) => slot.startsAt === startsAt));
      if (!offered) throw new OrderRefusal("That slot is not open any more. Pick another.");

      const bay = await firstFreeBay(startsAt, tx);
      if (bay == null) throw new OrderRefusal("Every bay is taken at that time now. Pick another slot.");

      const durationMs = appointment.endsAt - appointment.startsAt;
      const moved = await tx
        .update(appointments)
        .set({ startsAt, endsAt: startsAt + durationMs, bay, updatedAt: now })
        .where(
          and(
            eq(appointments.id, appointmentId),
            eq(appointments.status, appointment.status),
            eq(appointments.startsAt, appointment.startsAt),
          ),
        )
        .returning({ id: appointments.id });
      if (affected(moved) === 0) throw new OrderRefusal("The booking changed while you were looking at it. Reload it.");

      await recordAudit(
        tx,
        actor,
        {
          action: "update",
          entity: "appointment",
          entityId: appointmentId,
          summary: `Moved ${appointment.reference} to ${formatDay(startsAt)} ${formatClock(startsAt)}, bay ${bay}`,
          before: { startsAt: appointment.startsAt, bay: appointment.bay },
          after: { startsAt, bay },
        },
        now,
      );
      return { kind: "ok" as const, reference: appointment.reference, bay };
    });

    if (outcome.kind === "missing") return failure("That appointment no longer exists.");
    if (outcome.kind === "same") return success(`${outcome.reference} is already in that slot.`);
    revalidateBook(appointmentId);
    return success(`${outcome.reference} moved to ${formatDay(startsAt)} ${formatClock(startsAt)}, bay ${outcome.bay}. Let the customer know.`);
  } catch (error) {
    if (error instanceof OrderRefusal) return failure(error.message);
    if (isUniqueViolation(error, SLOT_UNIQUE)) return failure("Somebody booked that slot a moment ago. Pick another.");
    log.error("admin.appointment_move_failed", error, { appointmentId });
    return failure("The move could not be saved. Nothing was written; try again.");
  }
}

/** The tech's note on a job: what was found, what was done. Audited. */
export async function updateAppointmentNote(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await adminActor();

  const appointmentId = readId(formData, "appointmentId");
  if (appointmentId == null) return failure("No appointment was named.");
  const raw = formData.get("techNote");
  if (typeof raw !== "string") return failure("No note was sent.");
  const note = raw.trim().slice(0, 1000);
  const next = note === "" ? null : note;

  const now = nowMs();
  try {
    const outcome = await db.transaction(async (tx) => {
      const appointment = await lockAppointment(tx, appointmentId);
      if (!appointment) return { kind: "missing" as const };
      if ((appointment.techNote ?? null) === next) return { kind: "same" as const };
      await tx.update(appointments).set({ techNote: next, updatedAt: now }).where(eq(appointments.id, appointmentId));
      await recordAudit(
        tx,
        actor,
        {
          action: "update",
          entity: "appointment",
          entityId: appointmentId,
          summary: `Updated the tech note on ${appointment.reference}`,
          before: { techNote: appointment.techNote },
          after: { techNote: next },
        },
        now,
      );
      return { kind: "ok" as const };
    });
    if (outcome.kind === "missing") return failure("That appointment no longer exists.");
    if (outcome.kind === "same") return success("Nothing changed.");
    revalidateBook(appointmentId);
    return success("Note saved.");
  } catch (error) {
    log.error("admin.appointment_note_failed", error, { appointmentId });
    return failure("The note could not be saved. Try again.");
  }
}
