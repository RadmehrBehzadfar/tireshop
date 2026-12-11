import "server-only";

import { sql, type SQL } from "drizzle-orm";

import { db, firstRow, rows, STORAGE_OCCUPYING_STATUSES, type Db, type Tx } from "@/db";
import {
  availableSlots,
  storageSeasonOptions,
  torontoParts,
  torontoToUtc,
  type SlotDay,
  type StorageSeasonOption,
} from "@/components/shop/scheduling";
import { SERVICE_SKU } from "@/components/shop/cart";
import { mayContact } from "@/lib/compliance/consent";
import { REMIND_DAYS_AHEAD } from "@/lib/jobs/storage-reminders";
import { log } from "@/lib/platform/log";

import { adminActor, type AdminActor } from "./access";
import { restockableLines, tiresMayBeFitted, type RestockableLine } from "./order-effects";
import { AdminReadError, isRowId, simulatorPrices } from "./queries";
import { APPOINTMENT_MOVABLE } from "./status";
import { nowMs } from "./time";

/**
 * The reads behind the order money panel, the counter's storage screens and
 * the appointment page. Same contract as ./queries (owned by another unit):
 * every export checks the role before it touches the database, aliases are
 * quoted, and a failed read is logged by name and rethrown as an
 * AdminReadError that carries no SQL and no bound values.
 */

type Executor = Db | Tx;

async function all<T>(name: string, query: SQL, executor: Executor = db): Promise<T[]> {
  try {
    return rows<T>(await executor.execute(query));
  } catch (error) {
    log.error("admin.read_failed", error, { read: name });
    throw new AdminReadError(name);
  }
}

async function one<T>(name: string, query: SQL, executor: Executor = db): Promise<T | undefined> {
  try {
    return firstRow<T>(await executor.execute(query));
  } catch (error) {
    log.error("admin.read_failed", error, { read: name });
    throw new AdminReadError(name);
  }
}

function vehicleLabel(row: { year: number | null; make: string | null; model: string | null; trim?: string | null }): string | null {
  if (row.make == null) return null;
  return [row.year, row.make, row.model, row.trim].filter((part) => part != null && part !== "").join(" ");
}

/** A counter-created account with no address on file carries a placeholder that is never mailed. */
export function isPlaceholderEmail(email: string): boolean {
  return email.toLowerCase().endsWith(".invalid");
}

type HistoryRow = {
  id: number;
  summary: string;
  actorEmail: string | null;
  actorRole: string | null;
  occurredAt: number;
};

function historyOf(name: string, entity: string, id: number): Promise<HistoryRow[]> {
  return all<HistoryRow>(
    name,
    sql`
      select h.id as "id", h.summary as "summary", h.actor_email as "actorEmail",
             h.actor_role as "actorRole", h.occurred_at as "occurredAt"
      from audit_log h
      where h.entity = ${entity} and h.entity_id = ${id}
      order by h.occurred_at desc, h.id desc
      limit 100
    `,
  );
}

/* ════════════════════════════════════════════════════════════════════════════
   ORDER MONEY
   ══════════════════════════════════════════════════════════════════════════*/

export type OrderPaymentRow = {
  id: number;
  provider: string;
  reference: string;
  state: string;
  amountCents: number;
  authorisedAt: number | null;
  capturedAt: number | null;
  voidedAt: number | null;
  voidReason: string | null;
  expiresAt: number | null;
  createdAt: number;
};

export type OrderMoney = {
  payments: OrderPaymentRow[];
  /** Tire lines and how many of each may still go back on the shelf. */
  restock: RestockableLine[];
  /** A card hold that has not lapsed: it must be captured or released, never paid over. */
  liveHold: boolean;
  /** An install job that was started or finished: its tires may be on the car and are never restocked. */
  fitted: boolean;
};

/**
 * The payments behind an order and what of it can still be restocked. Owner
 * or staff: staff see that money moved (they hand the tires over), and the
 * actions that move it check for the owner themselves.
 */
export async function getOrderMoney(orderId: number): Promise<OrderMoney> {
  await adminActor();
  if (!isRowId(orderId)) return { payments: [], restock: [], liveHold: false, fitted: false };
  const now = nowMs();

  const payments = await all<OrderPaymentRow>(
    "order.payments",
    sql`
      select p.id as "id", p.provider as "provider", p.reference as "reference", p.state as "state",
             p.amount_cents as "amountCents", p.authorised_at as "authorisedAt",
             p.captured_at as "capturedAt", p.voided_at as "voidedAt", p.void_reason as "voidReason",
             p.expires_at as "expiresAt", p.created_at as "createdAt"
      from payments p
      where p.order_id = ${orderId}
      order by p.created_at asc, p.id asc
    `,
  );

  let restock: RestockableLine[];
  let fitted: boolean;
  try {
    restock = await restockableLines(db, orderId);
    fitted = await tiresMayBeFitted(db, orderId);
  } catch (error) {
    log.error("admin.read_failed", error, { read: "order.restockable" });
    throw new AdminReadError("order.restockable");
  }

  return {
    payments,
    restock,
    liveHold: payments.some((row) => row.state === "authorised" && (row.expiresAt == null || row.expiresAt > now)),
    fitted,
  };
}

/* ════════════════════════════════════════════════════════════════════════════
   STORAGE — the rack
   ══════════════════════════════════════════════════════════════════════════*/

const OCCUPYING = sql.join(
  STORAGE_OCCUPYING_STATUSES.map((status) => sql`${status}`),
  sql`, `,
);

/** Blocks A–C, racks 01–20, shelves 01–04: the building's 240 positions, in walking order. */
function* rackPositions(): Generator<string> {
  for (const block of ["A", "B", "C"]) {
    for (let rack = 1; rack <= 20; rack++) {
      for (let shelf = 1; shelf <= 4; shelf++) {
        yield `${block}-${String(rack).padStart(2, "0")}-${String(shelf).padStart(2, "0")}`;
      }
    }
  }
}

/**
 * The first `limit` rack positions no live contract is holding, in walking
 * order. A suggestion only: the bay is checked again by the unique index when
 * the contract is written, so two counters suggesting the same shelf cannot
 * both get it.
 */
export async function freeRackBays(limit = 8, executor: Executor = db): Promise<string[]> {
  const taken = await all<{ bay: string }>(
    "storage.taken_bays",
    sql`select s.bay as "bay" from storage_contracts s where s.status in (${OCCUPYING})`,
    executor,
  );
  const occupied = new Set(taken.map((row) => row.bay));
  const free: string[] = [];
  for (const bay of rackPositions()) {
    if (!occupied.has(bay)) free.push(bay);
    if (free.length >= limit) break;
  }
  return free;
}

export type StorageWindow = {
  /** The set going ON the rack, as storage_contracts.season stores it. */
  season: "winter" | "summer";
  startsAt: number;
  endsAt: number;
  label: string;
};

const DAY_MS = 86_400_000;

/**
 * The season that follows a contract at the swap: the stored set goes back on
 * the car and the other set comes off and onto the rack. A winter set racked
 * over the summer sits 1 May – 30 Sep; a summer set racked over the winter
 * sits 1 Oct – 30 Apr (the same windows checkout books). A renewal done late
 * lands in the next window that has not finished, never one in the past.
 */
export function renewalWindow(currentSeason: string, endsAt: number, now: number = Date.now()): StorageWindow {
  const season: "winter" | "summer" = currentSeason === "winter" ? "summer" : "winter";
  const reference = torontoParts(Math.max(endsAt + DAY_MS, now));
  if (season === "winter") {
    const year = reference.month >= 10 ? reference.year + 1 : reference.year;
    return {
      season,
      startsAt: torontoToUtc(year, 5, 1, 8),
      endsAt: torontoToUtc(year, 9, 30, 17),
      label: `Summer ${year} — winter set on the rack, 1 May to 30 Sep`,
    };
  }
  const openYear = reference.month <= 4 ? reference.year - 1 : reference.year;
  return {
    season,
    startsAt: torontoToUtc(openYear, 10, 1, 8),
    endsAt: torontoToUtc(openYear + 1, 4, 30, 17),
    label: `Winter ${openYear}/${String(openYear + 1).slice(2)} — summer set on the rack, 1 Oct to 30 Apr`,
  };
}

export type StorageIntakeOptions = {
  actor: AdminActor;
  seasons: StorageSeasonOption[];
  freeBays: string[];
  /** The catalogue's season storage price; null when the catalogue has none. */
  standardFeeCents: number | null;
};

/**
 * The standard season storage fee: what the storefront charges for the
 * season storage service (SVC-STORAGE-SEASON), Kaissa's price in Kaissa mode.
 * Counter intake defaults to it, and only the owner may write a contract at
 * any other fee (owner decision D1). Null when the catalogue has no such
 * product: then only the owner can set a fee at all.
 */
export async function standardStorageFee(): Promise<number | null> {
  await adminActor();
  const [row] = await simulatorPrices([SERVICE_SKU.storage]);
  return row ? row.priceCents : null;
}

/** What the counter intake form offers: the two seasons open for booking, the next free shelves, the standard fee. */
export async function storageIntakeOptions(): Promise<StorageIntakeOptions> {
  const actor = await adminActor();
  return {
    actor,
    seasons: storageSeasonOptions(new Date(nowMs())),
    freeBays: await freeRackBays(8),
    standardFeeCents: await standardStorageFee(),
  };
}

/** When a contract's swap reminder may go out: the daily job's window, REMIND_DAYS_AHEAD before the swap. */
export function reminderOpensAt(endsAt: number): number {
  return endsAt - REMIND_DAYS_AHEAD * DAY_MS;
}

export type IntakeCustomer = {
  id: number;
  name: string;
  /** Null for a counter account created without an address. */
  email: string | null;
  phone: string | null;
  vehicles: { id: number; label: string; sizeCode: string | null; plate: string | null }[];
};

const INTAKE_SEARCH_LIMIT = 10;

/**
 * Open customer accounts matching a name, email or phone fragment, with their
 * saved vehicles, for the intake form's customer picker. Two characters at
 * least; ten rows at most. Staff and closed accounts are never offered.
 */
export async function searchIntakeCustomers(query: string): Promise<IntakeCustomer[]> {
  await adminActor();
  const text = query.trim().slice(0, 80);
  if (text.length < 2) return [];
  const pattern = `%${text.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
  const digits = text.replace(/\D/g, "");

  const people = await all<{ id: number; name: string; email: string; phone: string | null }>(
    "storage.intake_customers",
    sql`
      select u.id as "id", u.name as "name", u.email as "email", u.phone as "phone"
      from users u
      where u.role = 'customer' and u.deleted_at is null
        and (u.name ilike ${pattern} or u.email ilike ${pattern} or u.phone ilike ${pattern}
             ${digits.length >= 3 ? sql`or regexp_replace(coalesce(u.phone, ''), '\\D', '', 'g') like ${`%${digits}%`}` : sql``})
      order by (lower(u.name) = lower(${text})) desc, u.name asc, u.id asc
      limit ${INTAKE_SEARCH_LIMIT}
    `,
  );
  if (people.length === 0) return [];

  const vehicles = await all<{
    id: number;
    userId: number;
    year: number;
    make: string;
    model: string;
    trim: string | null;
    sizeCode: string | null;
    plate: string | null;
  }>(
    "storage.intake_vehicles",
    sql`
      select v.id as "id", v.user_id as "userId", v.year as "year", v.make as "make", v.model as "model",
             v.trim as "trim", v.size_code as "sizeCode", v.plate as "plate"
      from vehicles v
      where v.user_id in (${sql.join(
        people.map((person) => sql`${person.id}`),
        sql`, `,
      )})
      order by v.is_default desc, v.id asc
    `,
  );

  return people.map((person) => ({
    id: person.id,
    name: person.name,
    email: isPlaceholderEmail(person.email) ? null : person.email,
    phone: person.phone,
    vehicles: vehicles
      .filter((vehicle) => vehicle.userId === person.id)
      .map((vehicle) => ({
        id: vehicle.id,
        label: vehicleLabel(vehicle) ?? "Vehicle",
        sizeCode: vehicle.sizeCode,
        plate: vehicle.plate,
      })),
  }));
}

export type StorageContractDetail = {
  actor: AdminActor;
  now: number;
  contract: {
    id: number;
    reference: string;
    bay: string;
    season: string;
    status: string;
    tireCount: number;
    tireDescription: string | null;
    sizeCode: string | null;
    treadDepths: number[];
    startsAt: number;
    endsAt: number;
    priceCents: number;
    autoRenew: boolean;
    reminderSentAt: number | null;
    notes: string | null;
    createdAt: number;
    orderId: number | null;
    orderReference: string | null;
  };
  customer: {
    id: number;
    name: string;
    /** Null when the account has no real address (a counter account) or is closed. */
    email: string | null;
    phone: string | null;
    closed: boolean;
    /** A counter account with no real address on file (a `.invalid` placeholder). */
    placeholder: boolean;
    /** The address has been proved (a verification or a claimed account). Reminders wait for it. */
    emailVerified: boolean;
    /** Whether a swap reminder may be emailed: the reminder box is on and no withdrawal is on file. */
    mayRemind: boolean;
  };
  /** When the reminder email may go out for this contract (the daily job's window). */
  reminderOpensAt: number;
  vehicle: { id: number; label: string; plate: string | null; sizeCode: string | null } | null;
  /** The customer's other contracts, newest first: last season's set, next season's booking. */
  related: { id: number; reference: string; bay: string; season: string; status: string; startsAt: number; endsAt: number }[];
  appointments: { id: number; reference: string; type: string; status: string; startsAt: number }[];
  history: HistoryRow[];
  renewal: StorageWindow;
  freeBays: string[];
};

function parseDepths(raw: string | null): number[] {
  if (raw == null || raw === "") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((value): value is number => typeof value === "number") : [];
  } catch {
    return [];
  }
}

/** One storage contract with everything the counter needs to act on it. Owner or staff. */
export async function getStorageContractDetail(id: number): Promise<StorageContractDetail | null> {
  const actor = await adminActor();
  if (!isRowId(id)) return null;
  const now = nowMs();

  const row = await one<
    Omit<StorageContractDetail["contract"], "treadDepths"> & {
      treadDepthsJson: string | null;
      userId: number;
      vehicleId: number | null;
    }
  >(
    "storage.contract",
    sql`
      select s.id as "id", s.reference as "reference", s.bay as "bay", s.season as "season",
             s.status as "status", s.tire_count as "tireCount", s.tire_description as "tireDescription",
             s.size_code as "sizeCode", s.tread_depths as "treadDepthsJson", s.starts_at as "startsAt",
             s.ends_at as "endsAt", s.price_cents as "priceCents", s.auto_renew as "autoRenew",
             s.reminder_sent_at as "reminderSentAt", s.notes as "notes", s.created_at as "createdAt",
             s.order_id as "orderId", o.reference as "orderReference",
             s.user_id as "userId", s.vehicle_id as "vehicleId"
      from storage_contracts s
      left join orders o on o.id = s.order_id
      where s.id = ${id}
    `,
  );
  if (!row) return null;
  const { treadDepthsJson, userId, vehicleId, ...contract } = row;

  const person = await one<{
    id: number;
    name: string;
    email: string;
    phone: string | null;
    deletedAt: number | null;
    remindersOn: boolean;
    emailVerifiedAt: number | null;
  }>(
    "storage.contract_customer",
    sql`select u.id as "id", u.name as "name", u.email as "email", u.phone as "phone", u.deleted_at as "deletedAt",
               u.marketing_opt_in as "remindersOn", u.email_verified_at as "emailVerifiedAt"
        from users u where u.id = ${userId}`,
  );
  if (!person) return null;

  const closed = person.deletedAt != null;
  const realEmail = !closed && !isPlaceholderEmail(person.email) ? person.email : null;
  // The same two checks the reminder action and the daily job make: the box, and the evidence.
  let mayRemind = false;
  if (realEmail != null && person.remindersOn === true) {
    try {
      mayRemind = await mayContact(realEmail, "service_reminders");
    } catch (error) {
      log.error("admin.read_failed", error, { read: "storage.contract_consent" });
      throw new AdminReadError("storage.contract_consent");
    }
  }

  const vehicleRow =
    vehicleId == null
      ? undefined
      : await one<{ id: number; year: number; make: string; model: string; trim: string | null; plate: string | null; sizeCode: string | null }>(
          "storage.contract_vehicle",
          sql`select v.id as "id", v.year as "year", v.make as "make", v.model as "model", v.trim as "trim",
                     v.plate as "plate", v.size_code as "sizeCode"
              from vehicles v where v.id = ${vehicleId}`,
        );

  const related = await all<StorageContractDetail["related"][number]>(
    "storage.contract_related",
    sql`
      select s.id as "id", s.reference as "reference", s.bay as "bay", s.season as "season",
             s.status as "status", s.starts_at as "startsAt", s.ends_at as "endsAt"
      from storage_contracts s
      where s.user_id = ${userId} and s.id <> ${id}
      order by s.starts_at desc, s.id desc
      limit 12
    `,
  );

  const appointments = await all<StorageContractDetail["appointments"][number]>(
    "storage.contract_appointments",
    sql`
      select a.id as "id", a.reference as "reference", a.type as "type", a.status as "status", a.starts_at as "startsAt"
      from appointments a
      where a.storage_contract_id = ${id}
      order by a.starts_at desc, a.id desc
      limit 20
    `,
  );

  return {
    actor,
    now,
    contract: { ...contract, treadDepths: parseDepths(treadDepthsJson) },
    customer: {
      id: person.id,
      name: person.name,
      email: realEmail,
      phone: closed ? null : person.phone,
      closed,
      placeholder: !closed && isPlaceholderEmail(person.email),
      emailVerified: person.emailVerifiedAt != null,
      mayRemind,
    },
    reminderOpensAt: reminderOpensAt(contract.endsAt),
    vehicle:
      vehicleRow == null
        ? null
        : {
            id: vehicleRow.id,
            label: vehicleLabel(vehicleRow) ?? "Vehicle",
            plate: vehicleRow.plate,
            sizeCode: vehicleRow.sizeCode,
          },
    related,
    appointments,
    history: await historyOf("storage.contract_history", "storage_contract", id),
    renewal: renewalWindow(contract.season, contract.endsAt, now),
    freeBays: await freeRackBays(6),
  };
}

/* ════════════════════════════════════════════════════════════════════════════
   APPOINTMENTS
   ══════════════════════════════════════════════════════════════════════════*/

export type AppointmentDetail = {
  actor: AdminActor;
  now: number;
  appointment: {
    id: number;
    reference: string;
    type: string;
    bay: number;
    startsAt: number;
    endsAt: number;
    durationMinutes: number;
    status: string;
    customerNote: string | null;
    techNote: string | null;
    createdAt: number;
  };
  customer: { id: number; name: string; email: string | null; phone: string | null } | null;
  vehicle: { label: string; plate: string | null; sizeCode: string | null } | null;
  order: { id: number; reference: string; status: string; paymentStatus: string } | null;
  storage: { id: number; reference: string; bay: string; status: string } | null;
  serviceName: string | null;
  history: HistoryRow[];
  /** Offered slots for a move, when the booking can still be moved. */
  slots: SlotDay[];
};

/** How far ahead the reschedule picker offers slots. */
export const RESCHEDULE_DAYS = 21;

/** One appointment, and the slots it could move to. Owner or staff. */
export async function getAppointmentDetail(id: number): Promise<AppointmentDetail | null> {
  const actor = await adminActor();
  if (!isRowId(id)) return null;
  const now = nowMs();

  const row = await one<
    AppointmentDetail["appointment"] & {
      userId: number | null;
      vehicleId: number | null;
      orderId: number | null;
      storageContractId: number | null;
      serviceName: string | null;
    }
  >(
    "appointment.detail",
    sql`
      select a.id as "id", a.reference as "reference", a.type as "type", a.bay as "bay",
             a.starts_at as "startsAt", a.ends_at as "endsAt", a.duration_minutes as "durationMinutes",
             a.status as "status", a.customer_note as "customerNote", a.tech_note as "techNote",
             a.created_at as "createdAt", a.user_id as "userId", a.vehicle_id as "vehicleId",
             a.order_id as "orderId", a.storage_contract_id as "storageContractId",
             p.name as "serviceName"
      from appointments a
      left join products p on p.id = a.service_product_id
      where a.id = ${id}
    `,
  );
  if (!row) return null;
  const { userId, vehicleId, orderId, storageContractId, serviceName, ...appointment } = row;

  const person =
    userId == null
      ? undefined
      : await one<{ id: number; name: string; email: string; phone: string | null; deletedAt: number | null }>(
          "appointment.customer",
          sql`select u.id as "id", u.name as "name", u.email as "email", u.phone as "phone", u.deleted_at as "deletedAt"
              from users u where u.id = ${userId}`,
        );

  const vehicleRow =
    vehicleId == null
      ? undefined
      : await one<{ year: number; make: string; model: string; trim: string | null; plate: string | null; sizeCode: string | null }>(
          "appointment.vehicle",
          sql`select v.year as "year", v.make as "make", v.model as "model", v.trim as "trim",
                     v.plate as "plate", v.size_code as "sizeCode"
              from vehicles v where v.id = ${vehicleId}`,
        );

  const order =
    orderId == null
      ? undefined
      : await one<NonNullable<AppointmentDetail["order"]>>(
          "appointment.order",
          sql`select o.id as "id", o.reference as "reference", o.status as "status", o.payment_status as "paymentStatus"
              from orders o where o.id = ${orderId}`,
        );

  const storage =
    storageContractId == null
      ? undefined
      : await one<NonNullable<AppointmentDetail["storage"]>>(
          "appointment.storage",
          sql`select s.id as "id", s.reference as "reference", s.bay as "bay", s.status as "status"
              from storage_contracts s where s.id = ${storageContractId}`,
        );

  let slots: SlotDay[] = [];
  if ((APPOINTMENT_MOVABLE as readonly string[]).includes(appointment.status)) {
    try {
      slots = await availableSlots(RESCHEDULE_DAYS, new Date(now));
    } catch (error) {
      log.error("admin.read_failed", error, { read: "appointment.slots" });
      throw new AdminReadError("appointment.slots");
    }
  }

  const closed = person?.deletedAt != null;
  return {
    actor,
    now,
    appointment,
    customer:
      person == null
        ? null
        : {
            id: person.id,
            name: person.name,
            email: closed || isPlaceholderEmail(person.email) ? null : person.email,
            phone: closed ? null : person.phone,
          },
    vehicle:
      vehicleRow == null
        ? null
        : { label: vehicleLabel(vehicleRow) ?? "Vehicle", plate: vehicleRow.plate, sizeCode: vehicleRow.sizeCode },
    order: order ?? null,
    storage: storage ?? null,
    serviceName,
    history: await historyOf("appointment.history", "appointment", id),
    slots,
  };
}
