/**
 * Every read the admin does.
 *
 * Four rules hold across the whole file:
 *
 *  1. **The role check happens here, not in the page.** Each exported function
 *     calls `adminActor()` (owner or staff) or `ownerActor()` (owner only)
 *     before it touches the database. Cost prices and margin are not fetched
 *     and hidden for staff — they are replaced with `null` on the way out, so
 *     the number never reaches the browser in any form. The pages check the
 *     role as well; neither check relies on the other.
 *
 *  2. **Day boundaries are Toronto's.** "Today", "this month" and every chart
 *     bucket come from `./time` (or, for month buckets computed in SQL, from
 *     `torontoMonthStart` below, which is tested against `./time`), never from
 *     the server's local zone and never from the database's UTC.
 *
 *  3. **Revenue is money taken.** An order counts towards revenue when its
 *     `payment_status` says money was taken (`paid` or `partially_refunded`),
 *     net of what has been refunded on it, and it is dated by when it was paid.
 *     A reservation waiting to be paid at the counter is NOT revenue, whatever
 *     its fitting status says; it is reported separately as "awaiting payment".
 *     The old rule — every order not cancelled or refunded — counted unpaid
 *     reservations, including orders Kaissa later refused (P-067).
 *
 *  4. **Raw SQL is Postgres, and Postgres is literal.** Reads are raw SQL
 *     through drizzle's `sql` tag, run by `all()`/`one()` below:
 *       - every alias is double-quoted (`as "placedAt"`), because Postgres folds
 *         an unquoted identifier to lower case and the row would come back
 *         with `placedat` and an undefined `placedAt` (P-015). Every ORDER BY
 *         that names an alias quotes it too, or it names a column that does
 *         not exist;
 *       - `count(*)` and `sum(integer)` are int8 and arrive as numbers (the
 *         client registers the parser); `sum(bigint)` is NUMERIC and arrives
 *         as a string, so every such sum is cast back with `::bigint` (P-016);
 *       - booleans are compared as booleans, never `= 1` (P-017);
 *       - user-facing search is `ilike` (P-053);
 *       - where NULLs can appear in a sort, the query says where they go (P-055).
 *     src/lib/admin/__tests__/queries.test.mjs snapshots the keys and value
 *     types of every read and runs every sort key against Postgres.
 *
 * A failed read is logged with its name and a sanitised error, and rethrown as
 * an `AdminReadError` that carries no SQL and no parameters: the driver's own
 * message quotes bound values (names, emails), and a Server Component error is
 * printed by Next as-is.
 */

import "server-only";

import { asc, eq, inArray, sql, type SQL } from "drizzle-orm";

import {
  coupons,
  db,
  firstRow,
  promotionRules,
  promotions,
  rows,
  users,
  type Coupon,
  type Db,
  type PaymentStatus,
  type Promotion,
  type PromotionRule,
  type PromotionType,
  type Tx,
} from "@/db";
import type { EmailKind } from "@/db/enums";
import { recordStaffAccess } from "@/lib/compliance/access-log";
import { consentHistory, mayContact } from "@/lib/compliance/consent";
import { AUTH_BODY_PLACEHOLDER, KIND_CATEGORY } from "@/lib/email/kinds";
import { emailBacklog, type EmailBacklog } from "@/lib/email/outbox";
import { SETUP_ERROR_SUFFIX } from "@/lib/email/providers";
import { retentionPolicy } from "@/lib/jobs/retention-policy";
import { jobHealth, type JobHealth } from "@/lib/jobs/run";
import { HST_RATE } from "@/lib/money";
import { log } from "@/lib/platform/log";
import { isDemo, salesMode } from "@/lib/platform/settings";

import { adminActor, ownerActor, type AdminActor } from "./access";
import {
  emptyDraft,
  promotionToDraft,
  promotionWindow,
  type PromotionWindow,
} from "./describe";
import {
  SHOP_TIMEZONE,
  addDays,
  addMonths,
  formatMonthYear,
  nowMs,
  parseDayEnd,
  parseDayStart,
  startOfDay,
  startOfMonth,
  startOfNextMonth,
  toDateInput,
} from "./time";
import type {
  AppointmentFilters,
  ChatListFilters,
  CustomerFilters,
  CustomerSort,
  OrderFilters,
  OrderSort,
  OutboxFilters,
  ProductFilters,
  ProductSort,
  PromotionDraft,
  SimulatorCatalogue,
  StorageFilters,
} from "./types";

export type { SimulatorCatalogue } from "./types";

/* ════════════════════════════════════════════════════════════════════════════
   RUNNING A READ
   ══════════════════════════════════════════════════════════════════════════*/

/** Anything that can run a raw statement: the app's `db`, or a transaction's `tx`. */
export type ReadExecutor = Pick<Db, "execute"> | Pick<Tx, "execute">;

/**
 * A read failed. Carries the read's name and nothing else — no SQL, no bound
 * values — so it is safe for Next to print and for an error boundary to show.
 * The sanitised cause has already been logged by the time this is thrown.
 */
export class AdminReadError extends Error {
  readonly read: string;
  constructor(read: string) {
    super(`Admin read failed: ${read}`);
    this.name = "AdminReadError";
    this.read = read;
  }
}

async function all<T>(name: string, query: SQL, executor: ReadExecutor = db): Promise<T[]> {
  try {
    return rows<T>(await executor.execute(query));
  } catch (error) {
    log.error("admin.read_failed", error, { read: name });
    throw new AdminReadError(name);
  }
}

async function one<T>(name: string, query: SQL, executor: ReadExecutor = db): Promise<T | undefined> {
  try {
    return firstRow<T>(await executor.execute(query));
  } catch (error) {
    log.error("admin.read_failed", error, { read: name });
    throw new AdminReadError(name);
  }
}

/** Same contract for the few reads that go through the query builder. */
async function built<T>(name: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    log.error("admin.read_failed", error, { read: name });
    throw new AdminReadError(name);
  }
}

function every(parts: SQL[]): SQL {
  return parts.length === 0 ? sql`true` : sql.join(parts, sql` and `);
}

/**
 * `%query%` for an ilike, with the user's own `%`, `_` and `\` taken literally.
 * A search for "50%" is a search for those three characters, not "50 then
 * anything".
 */
function containsPattern(query: string): string {
  return `%${query.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
}

/** Money-safe average: integer cents in, integer cents out. */
function averageCents(totalCents: number, count: number): number {
  return count > 0 ? Math.round(totalCents / count) : 0;
}

/** The largest value a Postgres `integer` column holds. */
const INT4_MAX = 2_147_483_647;

/**
 * True for a number that can name a row: every table keys on a serial
 * `integer`. A URL like /admin/orders/2147483648 cannot name an order, so the
 * detail readers answer null (a 404) instead of sending it to Postgres, which
 * would raise 22003 and log a false database alert.
 */
export function isRowId(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= INT4_MAX;
}

function pageOf(requested: number, total: number, perPage: number): { page: number; pageCount: number; offset: number } {
  const pageCount = Math.max(1, Math.ceil(total / perPage));
  const page = Math.min(Math.max(1, Number.isInteger(requested) ? requested : 1), pageCount);
  return { page, pageCount, offset: (page - 1) * perPage };
}

/* ════════════════════════════════════════════════════════════════════════════
   WHAT COUNTS AS REVENUE (P-067)
   ══════════════════════════════════════════════════════════════════════════*/

/** Payment states in which money has been taken and not wholly given back. */
export const EARNING_PAYMENT_STATUSES = ["paid", "partially_refunded"] as const satisfies readonly PaymentStatus[];

/** Payment states for an order that is live but has not been paid for yet. */
export const AWAITING_PAYMENT_STATUSES = ["unpaid", "authorised"] as const satisfies readonly PaymentStatus[];

/** Payment states in which a sale happened at some point, for the tax report. */
const SOLD_PAYMENT_STATUSES = ["paid", "partially_refunded", "refunded"] as const satisfies readonly PaymentStatus[];

function inList(values: readonly string[]): SQL {
  return sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  );
}

/** `o` is always the orders alias. */
const PAID_O = sql`o.payment_status in (${inList(EARNING_PAYMENT_STATUSES)})`;
/** When the money came in. `paid_at` is set when payment is taken; a legacy row without it falls back to placement. */
const PAID_AT_O = sql`coalesce(o.paid_at, o.placed_at)`;
/** What the shop kept: the order total less refunds recorded against it. */
const NET_O = sql`(o.total_cents - o.refunded_cents)`;
const AWAITING_O = sql`(o.payment_status in (${inList(AWAITING_PAYMENT_STATUSES)}) and o.status not in ('cancelled', 'refunded'))`;
const SOLD_O = sql`o.payment_status in (${inList(SOLD_PAYMENT_STATUSES)})`;

const STORAGE_LIVE = sql`('active', 'ready_for_swap')`;
const STORAGE_OCCUPYING = sql`('awaiting_dropoff', 'active', 'ready_for_swap')`;

/**
 * The Toronto calendar month containing a millisecond timestamp, as the ms
 * instant that month starts — the same number `startOfMonth()` in ./time
 * returns, so SQL buckets and JS buckets can be matched with `===`. Tested
 * across both DST changes.
 */
export function torontoMonthStart(msExpression: SQL): SQL {
  const zone = sql.raw(`'${SHOP_TIMEZONE}'`);
  return sql`(extract(epoch from (date_trunc('month', to_timestamp(${msExpression}::float8 / 1000) at time zone ${zone}) at time zone ${zone})) * 1000)::bigint`;
}

/** A tire SKU at or below this is one set or fewer on the shelf. */
export const LOW_STOCK_THRESHOLD = 4;

export const ORDERS_PER_PAGE = 25;
export const PRODUCTS_PER_PAGE = 30;
export const CUSTOMERS_PER_PAGE = 50;
export const STORAGE_PER_PAGE = 50;
export const APPOINTMENTS_PER_PAGE = 100;
export const OUTBOX_PER_PAGE = 20;
export const CHATS_PER_PAGE = 30;

/** The storage renewal window, in days. The rack page and the dashboard share it. */
export const RENEWAL_WINDOW_DAYS = 75;


/* ════════════════════════════════════════════════════════════════════════════
   DASHBOARD
   ══════════════════════════════════════════════════════════════════════════*/

export type PeriodTotals = {
  orders: number;
  /** Net of refunds. */
  revenueCents: number;
  /** Before discounts. */
  subtotalCents: number;
  discountCents: number;
  averageOrderCents: number;
  /** Discount as a share of the pre-discount subtotal, in basis points. */
  discountShareBps: number;
};

async function periodTotals(from: number, to: number): Promise<PeriodTotals> {
  const row = await one<{ orders: number; revenue: number; subtotal: number; discount: number }>(
    "dashboard.period",
    sql`
      select count(*)::int as "orders",
             coalesce(sum(${NET_O}), 0)::bigint as "revenue",
             coalesce(sum(o.subtotal_cents), 0)::bigint as "subtotal",
             coalesce(sum(o.discount_total_cents), 0)::bigint as "discount"
      from orders o
      where ${PAID_O} and ${PAID_AT_O} >= ${from} and ${PAID_AT_O} < ${to}
    `,
  );

  const orders = row?.orders ?? 0;
  const revenue = row?.revenue ?? 0;
  const subtotal = row?.subtotal ?? 0;
  const discount = row?.discount ?? 0;

  return {
    orders,
    revenueCents: revenue,
    subtotalCents: subtotal,
    discountCents: discount,
    averageOrderCents: averageCents(revenue, orders),
    // `subtotal_cents` is already the pre-discount figure (engine: total =
    // subtotal − discounts + eco fee + tax): "of every dollar of list price we
    // wrote, this much we gave back". Adding the discount to it again, as this
    // used to, understated the share.
    discountShareBps: subtotal > 0 ? Math.round((discount * 10_000) / subtotal) : 0,
  };
}

export type LowStockRow = {
  sku: string;
  name: string;
  brandName: string | null;
  sizeCode: string | null;
  stock: number;
  priceCents: number;
  soldQty: number;
};

export type UpcomingAppointment = {
  id: number;
  reference: string;
  type: string;
  bay: number;
  startsAt: number;
  endsAt: number;
  status: string;
  customerId: number | null;
  customerName: string | null;
  serviceName: string | null;
  vehicle: string | null;
  orderId: number | null;
  orderReference: string | null;
  customerNote: string | null;
};

export type StorageRow = {
  id: number;
  reference: string;
  bay: string;
  season: string;
  status: string;
  startsAt: number;
  endsAt: number;
  priceCents: number;
  autoRenew: boolean;
  tireCount: number;
  tireDescription: string | null;
  sizeCode: string | null;
  customerId: number;
  customerName: string;
  customerPhone: string | null;
  vehicle: string | null;
  reminderSentAt: number | null;
};

export type RecentOrderRow = {
  id: number;
  reference: string;
  placedAt: number;
  name: string;
  email: string;
  userId: number | null;
  status: string;
  paymentStatus: string;
  fulfilment: string;
  totalCents: number;
  refundedCents: number;
  discountCents: number;
  itemQty: number;
  tireQty: number;
};

const RECENT_ORDER_COLUMNS = sql`
  o.id as "id",
  o.reference as "reference",
  o.placed_at as "placedAt",
  o.name as "name",
  o.email as "email",
  o.user_id as "userId",
  o.status as "status",
  o.payment_status as "paymentStatus",
  o.fulfilment as "fulfilment",
  o.total_cents as "totalCents",
  o.refunded_cents as "refundedCents",
  o.discount_total_cents as "discountCents",
  (select coalesce(sum(l.qty), 0)::int from order_lines l where l.order_id = o.id) as "itemQty",
  (select coalesce(sum(l.qty), 0)::int from order_lines l where l.order_id = o.id and l.kind = 'tire') as "tireQty"
`;

type AppointmentQueryRow = Omit<UpcomingAppointment, "vehicle"> & {
  vehicleYear: number | null;
  vehicleMake: string | null;
  vehicleModel: string | null;
};

function vehicleLabel(row: { vehicleYear: number | null; vehicleMake: string | null; vehicleModel: string | null }): string | null {
  return row.vehicleMake == null
    ? null
    : `${row.vehicleYear ?? ""} ${row.vehicleMake} ${row.vehicleModel ?? ""}`.trim();
}

async function appointmentRows(
  name: string,
  where: SQL,
  options: { limit?: number; offset?: number; newestFirst?: boolean } = {},
): Promise<UpcomingAppointment[]> {
  const direction = options.newestFirst ? sql`desc` : sql`asc`;
  const found = await all<AppointmentQueryRow>(
    name,
    sql`
      select a.id as "id",
             a.reference as "reference",
             a.type as "type",
             a.bay as "bay",
             a.starts_at as "startsAt",
             a.ends_at as "endsAt",
             a.status as "status",
             a.customer_note as "customerNote",
             u.id as "customerId",
             u.name as "customerName",
             p.name as "serviceName",
             v.year as "vehicleYear",
             v.make as "vehicleMake",
             v.model as "vehicleModel",
             o.id as "orderId",
             o.reference as "orderReference"
      from appointments a
      left join users u on u.id = a.user_id
      left join vehicles v on v.id = a.vehicle_id
      left join products p on p.id = a.service_product_id
      left join orders o on o.id = a.order_id
      where ${where}
      order by a.starts_at ${direction}, a.bay asc, a.id ${direction}
      ${options.limit == null ? sql.empty() : sql`limit ${options.limit}`}
      ${options.offset == null ? sql.empty() : sql`offset ${options.offset}`}
    `,
  );

  return found.map(({ vehicleYear, vehicleMake, vehicleModel, ...row }) => ({
    ...row,
    vehicle: vehicleLabel({ vehicleYear, vehicleMake, vehicleModel }),
  }));
}

async function storageRows(
  name: string,
  where: SQL,
  options: { limit?: number; offset?: number } = {},
): Promise<StorageRow[]> {
  const found = await all<
    Omit<StorageRow, "vehicle"> & {
      vehicleYear: number | null;
      vehicleMake: string | null;
      vehicleModel: string | null;
    }
  >(
    name,
    sql`
      select s.id as "id",
             s.reference as "reference",
             s.bay as "bay",
             s.season as "season",
             s.status as "status",
             s.starts_at as "startsAt",
             s.ends_at as "endsAt",
             s.price_cents as "priceCents",
             s.auto_renew as "autoRenew",
             s.tire_count as "tireCount",
             s.tire_description as "tireDescription",
             s.size_code as "sizeCode",
             s.reminder_sent_at as "reminderSentAt",
             u.id as "customerId",
             u.name as "customerName",
             u.phone as "customerPhone",
             v.year as "vehicleYear",
             v.make as "vehicleMake",
             v.model as "vehicleModel"
      from storage_contracts s
      join users u on u.id = s.user_id
      left join vehicles v on v.id = s.vehicle_id
      where ${where}
      order by s.ends_at asc, s.bay asc, s.id asc
      ${options.limit == null ? sql.empty() : sql`limit ${options.limit}`}
      ${options.offset == null ? sql.empty() : sql`offset ${options.offset}`}
    `,
  );

  return found.map(({ vehicleYear, vehicleMake, vehicleModel, ...row }) => ({
    ...row,
    vehicle: vehicleLabel({ vehicleYear, vehicleMake, vehicleModel }),
  }));
}

export type DashboardData = {
  actor: AdminActor;
  now: number;
  today: PeriodTotals;
  monthToDate: PeriodTotals;
  lastThirty: PeriodTotals;
  previousThirty: PeriodTotals;
  monthLabel: string;
  openOrders: { status: string; count: number; valueCents: number }[];
  /** Live orders nobody has paid for yet: reservations for the counter, uncaptured holds. Not revenue. */
  awaitingPayment: { orders: number; valueCents: number };
  /** Owner only. Tire lines only: services carry no landed cost. */
  margin: { revenueCents: number; costCents: number; marginCents: number; marginBps: number } | null;
  lowStock: LowStockRow[];
  lowStockCount: number;
  appointmentsToday: UpcomingAppointment[];
  appointmentsNext: UpcomingAppointment[];
  /** The six soonest-ending live contracts inside the renewal window. */
  storageExpiring: StorageRow[];
  storage: {
    active: number;
    readyForSwap: number;
    seasonValueCents: number;
    autoRenewShareBps: number;
    /** Live contracts ending inside the renewal window, and how many of those are already flagged. */
    expiringSoon: number;
    swapsDue: number;
  };
  recentOrders: RecentOrderRow[];
  topCustomers: { id: number; name: string; orders: number; lifetimeCents: number }[];
  dailyRevenue: { start: number; revenueCents: number; orders: number }[];
};

export async function getDashboard(): Promise<DashboardData> {
  const actor = await adminActor();
  const now = nowMs();
  const dayStart = startOfDay(now);
  const dayEnd = addDays(dayStart, 1);
  const monthStart = startOfMonth(now);
  const monthEnd = startOfNextMonth(now);
  const thirtyStart = addDays(dayStart, -29);
  const sixtyStart = addDays(dayStart, -59);
  const renewalCutoff = addDays(dayStart, RENEWAL_WINDOW_DAYS);

  const openOrders = await all<{ status: string; count: number; valueCents: number }>(
    "dashboard.open_orders",
    sql`
      select o.status as "status", count(*)::int as "count",
             coalesce(sum(o.total_cents), 0)::bigint as "valueCents"
      from orders o
      where o.status in ('pending', 'paid', 'scheduled', 'in_service')
      group by o.status
      order by o.status asc
    `,
  );

  const awaiting = await one<{ orders: number; valueCents: number }>(
    "dashboard.awaiting_payment",
    sql`
      select count(*)::int as "orders", coalesce(sum(${NET_O}), 0)::bigint as "valueCents"
      from orders o
      where ${AWAITING_O}
    `,
  );

  let margin: DashboardData["margin"] = null;
  if (actor.isOwner) {
    const row = await one<{ revenue: number; cost: number }>(
      "dashboard.margin",
      sql`
        select coalesce(sum(l.line_total_cents), 0)::bigint as "revenue",
               coalesce(sum(l.unit_cost_cents::bigint * l.qty), 0)::bigint as "cost"
        from order_lines l
        join orders o on o.id = l.order_id
        where ${PAID_O}
          and l.kind = 'tire'
          and l.unit_cost_cents is not null
          and ${PAID_AT_O} >= ${thirtyStart}
      `,
    );
    const revenue = row?.revenue ?? 0;
    const cost = row?.cost ?? 0;
    margin = {
      revenueCents: revenue,
      costCents: cost,
      marginCents: revenue - cost,
      marginBps: revenue > 0 ? Math.round(((revenue - cost) * 10_000) / revenue) : 0,
    };
  }

  const lowStockWhere = sql`p.kind = 'tire' and p.active and p.stock <= ${LOW_STOCK_THRESHOLD}`;
  const lowStock = await all<LowStockRow>(
    "dashboard.low_stock",
    sql`
      select p.sku as "sku",
             p.name as "name",
             p.size_code as "sizeCode",
             p.stock as "stock",
             p.price_cents as "priceCents",
             b.name as "brandName",
             coalesce((
               select sum(l.qty) from order_lines l
               join orders o on o.id = l.order_id
               where l.product_id = p.id and ${PAID_O} and ${PAID_AT_O} >= ${addDays(dayStart, -89)}
             ), 0)::int as "soldQty"
      from products p
      left join brands b on b.id = p.brand_id
      where ${lowStockWhere}
      order by p.stock asc, "soldQty" desc, p.sku asc
      limit 6
    `,
  );
  const lowStockCount =
    (await one<{ count: number }>(
      "dashboard.low_stock_count",
      sql`select count(*)::int as "count" from products p where ${lowStockWhere}`,
    ))?.count ?? 0;

  const storageSummary = await one<{
    active: number;
    ready: number;
    value: number;
    renewing: number;
    total: number;
    expiring: number;
    swapsDue: number;
  }>(
    "dashboard.storage",
    sql`
      select
        count(*) filter (where s.status = 'active')::int as "active",
        count(*) filter (where s.status = 'ready_for_swap')::int as "ready",
        coalesce(sum(s.price_cents) filter (where s.status in ${STORAGE_LIVE}), 0)::bigint as "value",
        count(*) filter (where s.status in ${STORAGE_LIVE} and s.auto_renew)::int as "renewing",
        count(*) filter (where s.status in ${STORAGE_LIVE})::int as "total",
        count(*) filter (where s.status in ${STORAGE_LIVE} and s.ends_at < ${renewalCutoff})::int as "expiring",
        count(*) filter (where s.status = 'ready_for_swap' and s.ends_at < ${renewalCutoff})::int as "swapsDue"
      from storage_contracts s
    `,
  );

  const recentOrders = await all<RecentOrderRow>(
    "dashboard.recent_orders",
    sql`
      select ${RECENT_ORDER_COLUMNS}
      from orders o
      order by o.placed_at desc, o.id desc
      limit 8
    `,
  );

  const topCustomers = await all<{ id: number; name: string; orders: number; lifetimeCents: number }>(
    "dashboard.top_customers",
    sql`
      select u.id as "id", u.name as "name",
             count(o.id)::int as "orders",
             coalesce(sum(${NET_O}), 0)::bigint as "lifetimeCents"
      from users u
      join orders o on o.user_id = u.id and ${PAID_O}
      where u.role = 'customer' and u.deleted_at is null
      group by u.id
      order by "lifetimeCents" desc, u.id asc
      limit 5
    `,
  );

  // Thirty days of paid orders at most: bounded by the window, bucketed in JS
  // so the day boundaries are ./time's Toronto days.
  const dailyRows = await all<{ paidAt: number; netCents: number }>(
    "dashboard.daily",
    sql`
      select ${PAID_AT_O} as "paidAt", ${NET_O} as "netCents"
      from orders o
      where ${PAID_O} and ${PAID_AT_O} >= ${thirtyStart} and ${PAID_AT_O} < ${dayEnd}
    `,
  );

  const dailyRevenue: { start: number; revenueCents: number; orders: number }[] = [];
  for (let index = 0; index < 30; index += 1) {
    dailyRevenue.push({ start: addDays(thirtyStart, index), revenueCents: 0, orders: 0 });
  }
  for (const row of dailyRows) {
    const bucketStart = startOfDay(row.paidAt);
    const bucket = dailyRevenue.find((entry) => entry.start === bucketStart);
    if (bucket) {
      bucket.revenueCents += row.netCents;
      bucket.orders += 1;
    }
  }

  const total = storageSummary?.total ?? 0;

  return {
    actor,
    now,
    today: await periodTotals(dayStart, dayEnd),
    monthToDate: await periodTotals(monthStart, monthEnd),
    lastThirty: await periodTotals(thirtyStart, dayEnd),
    previousThirty: await periodTotals(sixtyStart, thirtyStart),
    monthLabel: formatMonthYear(now),
    openOrders,
    awaitingPayment: awaiting ?? { orders: 0, valueCents: 0 },
    margin,
    lowStock,
    lowStockCount,
    appointmentsToday: await appointmentRows(
      "dashboard.appointments_today",
      sql`a.starts_at >= ${dayStart} and a.starts_at < ${dayEnd}`,
      { limit: 60 },
    ),
    appointmentsNext: await appointmentRows(
      "dashboard.appointments_next",
      sql`a.starts_at >= ${dayEnd} and a.status in ('booked', 'confirmed')`,
      { limit: 5 },
    ),
    storageExpiring: await storageRows(
      "dashboard.storage_expiring",
      sql`s.status in ${STORAGE_LIVE} and s.ends_at < ${renewalCutoff}`,
      { limit: 6 },
    ),
    storage: {
      active: storageSummary?.active ?? 0,
      readyForSwap: storageSummary?.ready ?? 0,
      seasonValueCents: storageSummary?.value ?? 0,
      autoRenewShareBps:
        total > 0 ? Math.round(((storageSummary?.renewing ?? 0) * 10_000) / total) : 0,
      expiringSoon: storageSummary?.expiring ?? 0,
      swapsDue: storageSummary?.swapsDue ?? 0,
    },
    recentOrders,
    topCustomers,
    dailyRevenue,
  };
}

/* ════════════════════════════════════════════════════════════════════════════
   ORDERS
   ══════════════════════════════════════════════════════════════════════════*/

/** Whitelisted ORDER BY fragments. Only these strings ever reach `sql.raw`. */
export const ORDER_SORT_SQL: Record<OrderSort, string> = {
  recent: "o.placed_at desc",
  oldest: "o.placed_at asc",
  highest: "o.total_cents desc",
  lowest: "o.total_cents asc",
};

/** `"249.95"` or `"250"` from an operator's filter box, as integer cents. */
function amountToCents(value: string): number | null {
  const trimmed = value.trim().replace(/[$,\s]/g, "");
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  // total_cents is an `integer`: a bound past it would make Postgres raise
  // 22003 (or reject "1e+22" outright). No order can exceed it, so clamp.
  return Math.min(Math.round(parsed * 100), INT4_MAX);
}

export type OrderListResult = {
  actor: AdminActor;
  rows: RecentOrderRow[];
  total: number;
  page: number;
  pageCount: number;
  matchedRevenueCents: number;
  matchedDiscountCents: number;
  statusCounts: { status: string; count: number }[];
};

export async function listOrders(filters: OrderFilters): Promise<OrderListResult> {
  const actor = await adminActor();
  const conditions: SQL[] = [];

  if (filters.status !== "all") conditions.push(sql`o.status = ${filters.status}`);

  const from = parseDayStart(filters.from);
  if (from != null) conditions.push(sql`o.placed_at >= ${from}`);
  const to = parseDayEnd(filters.to);
  if (to != null) conditions.push(sql`o.placed_at < ${to}`);

  const query = filters.query.trim();
  if (query !== "") {
    const pattern = containsPattern(query);
    conditions.push(
      sql`(o.reference ilike ${pattern} or o.name ilike ${pattern} or o.email ilike ${pattern} or o.phone ilike ${pattern})`,
    );
  }

  const min = amountToCents(filters.minAmount);
  if (min != null) conditions.push(sql`o.total_cents >= ${min}`);
  const max = amountToCents(filters.maxAmount);
  if (max != null) conditions.push(sql`o.total_cents <= ${max}`);

  const where = every(conditions);

  const summary = await one<{ total: number; revenue: number; discount: number }>(
    "orders.summary",
    sql`
      select count(*)::int as "total",
             coalesce(sum(o.total_cents), 0)::bigint as "revenue",
             coalesce(sum(o.discount_total_cents), 0)::bigint as "discount"
      from orders o
      where ${where}
    `,
  );

  const total = summary?.total ?? 0;
  const { page, pageCount, offset } = pageOf(filters.page, total, ORDERS_PER_PAGE);

  const found = await all<RecentOrderRow>(
    "orders.rows",
    sql`
      select ${RECENT_ORDER_COLUMNS}
      from orders o
      where ${where}
      order by ${sql.raw(ORDER_SORT_SQL[filters.sort] ?? ORDER_SORT_SQL.recent)}, o.id desc
      limit ${ORDERS_PER_PAGE} offset ${offset}
    `,
  );

  const statusCounts = await all<{ status: string; count: number }>(
    "orders.status_counts",
    sql`select o.status as "status", count(*)::int as "count" from orders o group by o.status order by o.status`,
  );

  return {
    actor,
    rows: found,
    total,
    page,
    pageCount,
    matchedRevenueCents: summary?.revenue ?? 0,
    matchedDiscountCents: summary?.discount ?? 0,
    statusCounts,
  };
}

export type OrderLineRow = {
  id: number;
  sku: string;
  name: string;
  kind: string;
  category: string;
  brandSlug: string | null;
  sizeCode: string | null;
  loadIndex: string | null;
  speedRating: string | null;
  qty: number;
  unitPriceCents: number;
  lineSubtotalCents: number;
  lineDiscountCents: number;
  lineTotalCents: number;
  /** Owner only. */
  unitCostCents: number | null;
};

export type OrderRefundRow = {
  id: number;
  amountCents: number;
  method: string;
  reason: string;
  providerRef: string | null;
  restocked: boolean;
  createdAt: number;
  recordedByEmail: string | null;
};

export type OrderDetail = {
  actor: AdminActor;
  now: number;
  order: {
    id: number;
    reference: string;
    status: string;
    paymentStatus: string;
    fulfilment: string;
    name: string;
    email: string;
    phone: string | null;
    userId: number | null;
    /** What the CUSTOMER wrote at checkout. Read-only in admin. */
    notes: string | null;
    /** The shop's own note. Never shown to the customer. */
    staffNote: string | null;
    subtotalCents: number;
    discountTotalCents: number;
    ecoFeeCents: number;
    installationCents: number;
    taxCents: number;
    totalCents: number;
    refundedCents: number;
    paymentMethod: string | null;
    paymentLast4: string | null;
    placedAt: number;
    paidAt: number | null;
    fulfilledAt: number | null;
    cancelledAt: number | null;
    personalDataErasedAt: number | null;
  };
  lines: OrderLineRow[];
  discounts: {
    id: number;
    promotionId: number | null;
    code: string | null;
    label: string;
    amountCents: number;
    scope: string;
    sku: string | null;
  }[];
  refunds: OrderRefundRow[];
  customer: {
    id: number;
    name: string;
    email: string;
    phone: string | null;
    city: string | null;
    accountType: string;
    notes: string | null;
    /** Paid orders only, net of refunds (see "what counts as revenue"). */
    orderCount: number;
    lifetimeCents: number;
  } | null;
  vehicle: {
    id: number;
    year: number;
    make: string;
    model: string;
    trim: string | null;
    plate: string | null;
    sizeCode: string | null;
  } | null;
  address: {
    line1: string;
    line2: string | null;
    city: string;
    province: string;
    postalCode: string;
  } | null;
  appointments: UpcomingAppointment[];
  storage: StorageRow[];
  history: {
    id: number;
    summary: string;
    actorEmail: string | null;
    actorRole: string | null;
    occurredAt: number;
    before: string | null;
    after: string | null;
  }[];
  /** Owner only: what the goods on this order cost us. */
  cost: { costCents: number; marginCents: number; marginBps: number } | null;
  /** Non-null once this order has been handed to Kaissa. Kaissa then owns its status. */
  kaissa: KaissaOrderView | null;
  /**
   * True when the Kaissa lookup itself failed. The page still renders (the
   * lenient path), but it must not offer status changes: it cannot say who
   * owns this order's status.
   */
  kaissaUnknown: boolean;
};

/* ────────────────────────────────────────────────────────────────────────────
   Kaissa: who owns an order's status

   Spec section 1: staff accept, fulfil, cancel and return orders inside
   Kaissa, and *the website cannot change an order's status*. So an order with
   a `kaissa_orders` row is read-only here. `kaissaOrderFor` is the one query
   that decides that, and both the detail page and `advanceOrderStatus` ask it
   — the buttons and the action cannot end up disagreeing about who is in
   charge, because there is only one answer to disagree with.
   ──────────────────────────────────────────────────────────────────────────*/

/** One entry of Kaissa's `exceptions` array, narrowed to what admin shows. */
export type KaissaOrderException = {
  kind: string;
  severity: string;
  detail: string;
};

export type KaissaOrderView = {
  externalOrderId: string;
  /** Our own delivery state: pending | sent | refused | failed | abandoned. */
  state: string;
  orderNumber: string | null;
  /** Kaissa's status, verbatim. Rendered through `kaissaStatusLabel`. */
  kaissaStatus: string | null;
  attempts: number;
  nextAttemptAt: number | null;
  lastErrorCode: string | null;
  lastHttpStatus: number | null;
  /** The id Kaissa's admin asks for when something needs looking up on their side. */
  lastRequestId: string | null;
  lastUserMessage: string | null;
  idempotentReplay: boolean;
  statusCheckedAt: number | null;
  createdAt: number;
  updatedAt: number;
  exceptions: KaissaOrderException[];
  payment: {
    reference: string;
    state: string;
    amountCents: number;
    expiresAt: number | null;
  } | null;
};

type KaissaOrderRowShape = Omit<KaissaOrderView, "exceptions" | "payment"> & {
  exceptionsJson: string | null;
  paymentReference: string | null;
  paymentState: string | null;
  paymentAmountCents: number | null;
  paymentExpiresAt: number | null;
};

/** Kaissa's text is typed by shop staff: keep it a string, and cap it. */
function exceptionText(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() !== "" ? value.slice(0, 300) : fallback;
}

function parseExceptions(json: string | null): KaissaOrderException[] {
  if (json == null || json.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.slice(0, 50).map((entry) => {
    const row = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    return {
      kind: exceptionText(row.kind, "unknown"),
      severity: exceptionText(row.severity, "warning"),
      detail: exceptionText(row.detail, "No detail given."),
    };
  });
}

/**
 * Whether Kaissa holds this order, and what it said about it.
 *
 * Deliberately not role-guarded, the one export here that is not: it runs
 * inside the status action's transaction, where a session lookup on `db`
 * rather than `tx` would break porting rule 10 (and can block on a single
 * connection). Both callers, `getOrderDetail` and the order status action,
 * have already established the caller is owner or staff. It returns Kaissa
 * sync metadata only: no customer data.
 *
 * FAILS CLOSED (P-056). Null means "the query ran and there is no Kaissa row".
 * A failed query throws an `AdminReadError`; it never reads as null. The old
 * version caught every error and returned null, so a transient database blip
 * let staff change the status of — and restock — an order Kaissa owns. A
 * caller that must make a decision (the status action) lets it propagate and
 * refuses; only the detail page catches it, to render read-only.
 *
 * Pass `executor` (a transaction's `tx`) to run it inside a transaction:
 * inside `db.transaction` every query must go through `tx` (porting rule 10).
 */
export async function kaissaOrderFor(
  orderId: number,
  executor: ReadExecutor = db,
): Promise<KaissaOrderView | null> {
  // No order can carry an id outside `integer`, so no Kaissa row can either.
  if (!isRowId(orderId)) return null;
  const row = await one<KaissaOrderRowShape>(
    "orders.kaissa",
    sql`
      select k.external_order_id as "externalOrderId", k.state as "state",
             k.kaissa_order_number as "orderNumber", k.kaissa_status as "kaissaStatus",
             k.attempts as "attempts", k.next_attempt_at as "nextAttemptAt",
             k.last_error_code as "lastErrorCode", k.last_http_status as "lastHttpStatus",
             k.last_request_id as "lastRequestId", k.last_user_message as "lastUserMessage",
             k.idempotent_replay as "idempotentReplay", k.status_checked_at as "statusCheckedAt",
             k.created_at as "createdAt", k.updated_at as "updatedAt",
             k.exceptions as "exceptionsJson",
             p.reference as "paymentReference", p.state as "paymentState",
             p.amount_cents as "paymentAmountCents", p.expires_at as "paymentExpiresAt"
      from kaissa_orders k
      left join payments p on p.id = k.payment_id
      where k.order_id = ${orderId}
      limit 1
    `,
    executor,
  );
  if (!row) return null;

  return {
    externalOrderId: row.externalOrderId,
    state: row.state,
    orderNumber: row.orderNumber,
    kaissaStatus: row.kaissaStatus,
    attempts: row.attempts,
    nextAttemptAt: row.nextAttemptAt,
    lastErrorCode: row.lastErrorCode,
    lastHttpStatus: row.lastHttpStatus,
    lastRequestId: row.lastRequestId,
    lastUserMessage: row.lastUserMessage,
    idempotentReplay: row.idempotentReplay === true,
    statusCheckedAt: row.statusCheckedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    exceptions: parseExceptions(row.exceptionsJson),
    payment:
      row.paymentReference == null
        ? null
        : {
            reference: row.paymentReference,
            state: row.paymentState ?? "unknown",
            amountCents: row.paymentAmountCents ?? 0,
            expiresAt: row.paymentExpiresAt,
          },
  };
}

export async function getOrderDetail(id: number): Promise<OrderDetail | null> {
  const actor = await adminActor();
  if (!isRowId(id)) return null;

  const order = await one<OrderDetail["order"] & { vehicleId: number | null; addressId: number | null }>(
    "order.header",
    sql`
      select o.id as "id", o.reference as "reference", o.status as "status",
             o.payment_status as "paymentStatus", o.fulfilment as "fulfilment",
             o.name as "name", o.email as "email", o.phone as "phone", o.user_id as "userId",
             o.notes as "notes", o.staff_note as "staffNote", o.subtotal_cents as "subtotalCents",
             o.discount_total_cents as "discountTotalCents", o.eco_fee_cents as "ecoFeeCents",
             o.installation_cents as "installationCents", o.tax_cents as "taxCents",
             o.total_cents as "totalCents", o.refunded_cents as "refundedCents",
             o.payment_method as "paymentMethod",
             o.payment_last4 as "paymentLast4", o.placed_at as "placedAt", o.paid_at as "paidAt",
             o.fulfilled_at as "fulfilledAt", o.cancelled_at as "cancelledAt",
             o.personal_data_erased_at as "personalDataErasedAt",
             o.vehicle_id as "vehicleId", o.address_id as "addressId"
      from orders o
      where o.id = ${id}
    `,
  );

  if (!order) return null;
  const { vehicleId, addressId, ...header } = order;

  const lines = await all<OrderLineRow>(
    "order.lines",
    sql`
      select l.id as "id", l.sku as "sku", l.name as "name", l.kind as "kind", l.category as "category",
             l.brand_slug as "brandSlug", l.size_code as "sizeCode", l.load_index as "loadIndex",
             l.speed_rating as "speedRating", l.qty as "qty", l.unit_price_cents as "unitPriceCents",
             l.line_subtotal_cents as "lineSubtotalCents", l.line_discount_cents as "lineDiscountCents",
             l.line_total_cents as "lineTotalCents", l.unit_cost_cents as "unitCostCents"
      from order_lines l
      where l.order_id = ${id}
      order by l.kind desc, l.id asc
    `,
  );

  const discounts = await all<OrderDetail["discounts"][number]>(
    "order.discounts",
    sql`
      select d.id as "id", d.promotion_id as "promotionId", d.code as "code", d.label as "label",
             d.amount_cents as "amountCents", d.scope as "scope", d.sku as "sku"
      from order_discounts d
      where d.order_id = ${id}
      order by d.id asc
    `,
  );

  const refunds = await all<OrderRefundRow>(
    "order.refunds",
    sql`
      select r.id as "id", r.amount_cents as "amountCents", r.method as "method",
             r.reason as "reason", r.provider_ref as "providerRef", r.restocked as "restocked",
             r.created_at as "createdAt", u.email as "recordedByEmail"
      from refunds r
      left join users u on u.id = r.recorded_by
      where r.order_id = ${id}
      order by r.created_at asc, r.id asc
    `,
  );

  const customer =
    header.userId == null
      ? null
      : ((await one<NonNullable<OrderDetail["customer"]>>(
          "order.customer",
          sql`
            select u.id as "id", u.name as "name", u.email as "email", u.phone as "phone",
                   u.city as "city", u.account_type as "accountType", u.notes as "notes",
                   (select count(*)::int from orders o where o.user_id = u.id and ${PAID_O}) as "orderCount",
                   (select coalesce(sum(${NET_O}), 0)::bigint from orders o where o.user_id = u.id and ${PAID_O}) as "lifetimeCents"
            from users u where u.id = ${header.userId}
          `,
        )) ?? null);

  const vehicle =
    vehicleId == null
      ? null
      : ((await one<NonNullable<OrderDetail["vehicle"]>>(
          "order.vehicle",
          sql`
            select v.id as "id", v.year as "year", v.make as "make", v.model as "model", v.trim as "trim",
                   v.plate as "plate", v.size_code as "sizeCode"
            from vehicles v where v.id = ${vehicleId}
          `,
        )) ?? null);

  const address =
    addressId == null
      ? null
      : ((await one<NonNullable<OrderDetail["address"]>>(
          "order.address",
          sql`
            select a.line1 as "line1", a.line2 as "line2", a.city as "city", a.province as "province",
                   a.postal_code as "postalCode"
            from addresses a where a.id = ${addressId}
          `,
        )) ?? null);

  const history = await all<OrderDetail["history"][number]>(
    "order.history",
    sql`
      select h.id as "id", h.summary as "summary", h.actor_email as "actorEmail", h.actor_role as "actorRole",
             h.occurred_at as "occurredAt", h.before as "before", h.after as "after"
      from audit_log h
      where h.entity = 'order' and h.entity_id = ${id}
      order by h.occurred_at desc, h.id desc
      limit 200
    `,
  );

  let cost: OrderDetail["cost"] = null;
  if (actor.isOwner) {
    const costCents = lines.reduce((total, line) => total + (line.unitCostCents ?? 0) * line.qty, 0);
    const goods = lines
      .filter((line) => line.unitCostCents != null)
      .reduce((total, line) => total + line.lineTotalCents, 0);
    cost = {
      costCents,
      marginCents: goods - costCents,
      marginBps: goods > 0 ? Math.round(((goods - costCents) * 10_000) / goods) : 0,
    };
  }

  // The lenient path P-056 allows: the page renders, read-only, and says it
  // could not tell. The status action calls kaissaOrderFor itself and refuses.
  let kaissa: KaissaOrderView | null = null;
  let kaissaUnknown = false;
  try {
    kaissa = await kaissaOrderFor(id);
  } catch {
    kaissaUnknown = true;
  }

  return {
    actor,
    now: nowMs(),
    order: header,
    // Landed cost never leaves the server for a staff session.
    lines: actor.isOwner ? lines : lines.map((line) => ({ ...line, unitCostCents: null })),
    discounts,
    refunds,
    customer,
    vehicle,
    address,
    appointments: await appointmentRows("order.appointments", sql`a.order_id = ${id}`, { limit: 20 }),
    storage: await storageRows("order.storage", sql`s.order_id = ${id}`, { limit: 20 }),
    history,
    cost,
    kaissa,
    kaissaUnknown,
  };
}

/* ════════════════════════════════════════════════════════════════════════════
   CUSTOMERS — "the orders, who ordered it, and how many times"
   ══════════════════════════════════════════════════════════════════════════*/

/**
 * Whitelisted ORDER BY fragments. The aliases are quoted because Postgres
 * folds unquoted identifiers to lower case, and `orderCount` would name a
 * column that does not exist. NULLs (a customer with no paid order) go last.
 */
export const CUSTOMER_SORT_SQL: Record<CustomerSort, string> = {
  orders: `"orderCount" desc, "lifetimeCents" desc`,
  value: `"lifetimeCents" desc, "orderCount" desc`,
  aov: `"averageCents" desc, "lifetimeCents" desc`,
  recent: `"lastOrderAt" desc nulls last`,
  name: "u.name asc",
};

export type CustomerRow = {
  id: number;
  name: string;
  email: string;
  phone: string | null;
  city: string | null;
  accountType: string;
  createdAt: number;
  /** Paid orders, net of refunds. */
  orderCount: number;
  lifetimeCents: number;
  discountCents: number;
  averageCents: number;
  firstOrderAt: number | null;
  lastOrderAt: number | null;
  vehicleCount: number;
  storageCount: number;
  /** Set when the account was closed. Only the owner's "closed" view lists these. */
  deletedAt: number | null;
};

export type CustomerListResult = {
  actor: AdminActor;
  now: number;
  rows: CustomerRow[];
  page: number;
  pageCount: number;
  /** Which accounts are listed. Staff always get "open". */
  view: "open" | "closed";
  repeatCount: number;
  totals: { customers: number; orders: number; lifetimeCents: number };
  guests: { orders: number; revenueCents: number };
};

export async function listCustomers(filters: CustomerFilters): Promise<CustomerListResult> {
  const actor = await adminActor();
  /* P-089: the list shows names, emails and phones. Recorded as a list view
     (no single id): recordStaffAccess's contract is one record per row, and a
     page of fifty customers would cost a hundred queries per load to log
     individually. The breach review reads "viewed the customer list at T". */
  await recordStaffAccess(actor.user, "customer", null, { ip: actor.ip ?? null });

  // Closed accounts are de-identified shells; they inflate counts and invite a
  // call to someone who asked to be forgotten (P-092). Only the owner can list them.
  const view: "open" | "closed" = actor.isOwner && filters.view === "closed" ? "closed" : "open";

  const conditions: SQL[] = [
    sql`u.role = 'customer'`,
    view === "closed" ? sql`u.deleted_at is not null` : sql`u.deleted_at is null`,
  ];
  const trimmed = filters.query.trim();
  if (trimmed !== "") {
    const pattern = containsPattern(trimmed);
    conditions.push(
      sql`(u.name ilike ${pattern} or u.email ilike ${pattern} or u.phone ilike ${pattern} or u.city ilike ${pattern})`,
    );
  }
  const where = every(conditions);

  const summary = await one<{ customers: number; orders: number; lifetimeCents: number; repeat: number }>(
    "customers.summary",
    sql`
      select count(*)::int as "customers",
             coalesce(sum(t.n), 0)::bigint as "orders",
             coalesce(sum(t.v), 0)::bigint as "lifetimeCents",
             count(*) filter (where t.n >= 2)::int as "repeat"
      from (
        select u.id, count(o.id) as n, coalesce(sum(${NET_O}), 0) as v
        from users u
        left join orders o on o.user_id = u.id and ${PAID_O}
        where ${where}
        group by u.id
      ) as t
    `,
  );

  const total = summary?.customers ?? 0;
  const { page, pageCount, offset } = pageOf(filters.page, total, CUSTOMERS_PER_PAGE);
  const sort = CUSTOMER_SORT_SQL[filters.sort] ?? CUSTOMER_SORT_SQL.orders;

  const found = await all<CustomerRow>(
    "customers.rows",
    sql`
      select u.id as "id", u.name as "name", u.email as "email", u.phone as "phone", u.city as "city",
             u.account_type as "accountType", u.created_at as "createdAt", u.deleted_at as "deletedAt",
             count(o.id)::int as "orderCount",
             coalesce(sum(${NET_O}), 0)::bigint as "lifetimeCents",
             coalesce(sum(o.discount_total_cents), 0)::bigint as "discountCents",
             (case when count(o.id) = 0 then 0 else sum(${NET_O}) / count(o.id) end)::bigint as "averageCents",
             min(o.placed_at) as "firstOrderAt",
             max(o.placed_at) as "lastOrderAt",
             (select count(*)::int from vehicles v where v.user_id = u.id) as "vehicleCount",
             (select count(*)::int from storage_contracts s where s.user_id = u.id
                and s.status in ${STORAGE_OCCUPYING}) as "storageCount"
      from users u
      left join orders o on o.user_id = u.id and ${PAID_O}
      where ${where}
      group by u.id
      order by ${sql.raw(sort)}, u.id asc
      limit ${CUSTOMERS_PER_PAGE} offset ${offset}
    `,
  );

  const guests = await one<{ orders: number; revenueCents: number }>(
    "customers.guests",
    sql`
      select count(*)::int as "orders", coalesce(sum(${NET_O}), 0)::bigint as "revenueCents"
      from orders o where o.user_id is null and ${PAID_O}
    `,
  );

  return {
    actor,
    now: nowMs(),
    rows: found.map((row) => ({
      ...row,
      averageCents: averageCents(row.lifetimeCents, row.orderCount),
    })),
    page,
    pageCount,
    view,
    repeatCount: summary?.repeat ?? 0,
    totals: {
      customers: total,
      orders: summary?.orders ?? 0,
      lifetimeCents: summary?.lifetimeCents ?? 0,
    },
    guests: guests ?? { orders: 0, revenueCents: 0 },
  };
}

export type CustomerDetail = {
  actor: AdminActor;
  now: number;
  customer: CustomerRow & { notes: string | null; marketingOptIn: boolean; role: string };
  /** The most recent 100 orders, every payment state. */
  orders: RecentOrderRow[];
  cancelled: { orders: number; valueCents: number };
  vehicles: {
    id: number;
    year: number;
    make: string;
    model: string;
    trim: string | null;
    plate: string | null;
    nickname: string | null;
    sizeCode: string | null;
    isDefault: boolean;
  }[];
  addresses: {
    id: number;
    label: string | null;
    line1: string;
    line2: string | null;
    city: string;
    province: string;
    postalCode: string;
  }[];
  storage: StorageRow[];
  appointments: UpcomingAppointment[];
  redemptions: {
    id: number;
    code: string | null;
    amountCents: number;
    redeemedAt: number;
    promotionId: number;
    promotionName: string;
    promotionType: string;
    orderId: number | null;
    orderReference: string | null;
  }[];
  categories: { category: string; qty: number; revenueCents: number }[];
  cadenceDays: number | null;
  /**
   * The contact-consent trail for the account's address (consent_events, the
   * record of truth — `users.marketing_opt_in` is only a cache of it), newest
   * first, and what it adds up to today.
   */
  consent: {
    serviceReminders: boolean;
    marketingEmail: boolean;
    events: CustomerConsentEvent[];
  };
};

export type CustomerConsentEvent = {
  id: number;
  kind: string;
  action: string;
  source: string;
  wording: string;
  occurredAt: number;
  /** Staff member who recorded it (a phone or counter opt-out), else null. */
  recordedBy: number | null;
  recordedByName: string | null;
};

/** The newest consent events shown on the customer page. The full trail is in the customer's data export. */
export const CUSTOMER_CONSENT_EVENTS = 50;

/**
 * One customer. Customers only (P-092): the owner's and staff members' own
 * user rows are not "customers" and are not opened here — a staff member has
 * no business reading the owner's account through the customer screen. A
 * closed account opens for the owner only. Every successful read is recorded
 * as a staff access (P-089).
 */
export async function getCustomerDetail(id: number): Promise<CustomerDetail | null> {
  const actor = await adminActor();
  if (!isRowId(id)) return null;

  const customer = await one<CustomerRow & { notes: string | null; marketingOptIn: boolean; role: string }>(
    "customer.header",
    sql`
      select u.id as "id", u.name as "name", u.email as "email", u.phone as "phone", u.city as "city",
             u.account_type as "accountType", u.created_at as "createdAt", u.notes as "notes",
             u.marketing_opt_in as "marketingOptIn", u.role as "role", u.deleted_at as "deletedAt",
             count(o.id)::int as "orderCount",
             coalesce(sum(${NET_O}), 0)::bigint as "lifetimeCents",
             coalesce(sum(o.discount_total_cents), 0)::bigint as "discountCents",
             0 as "averageCents",
             min(o.placed_at) as "firstOrderAt",
             max(o.placed_at) as "lastOrderAt",
             (select count(*)::int from vehicles v where v.user_id = u.id) as "vehicleCount",
             (select count(*)::int from storage_contracts s where s.user_id = u.id
                and s.status in ${STORAGE_OCCUPYING}) as "storageCount"
      from users u
      left join orders o on o.user_id = u.id and ${PAID_O}
      where u.id = ${id} and u.role = 'customer'
        ${actor.isOwner ? sql.empty() : sql`and u.deleted_at is null`}
      group by u.id
    `,
  );

  if (!customer) return null;

  /* P-089: who on staff read whose details, recorded where the read happens so
     no page that shows them can forget it. Fails open (never throws); the
     access control is adminActor() above, this is the record of it. */
  await recordStaffAccess(actor.user, "customer", id, { ip: actor.ip ?? null });

  const orders = await all<RecentOrderRow>(
    "customer.orders",
    sql`
      select ${RECENT_ORDER_COLUMNS}
      from orders o
      where o.user_id = ${id}
      order by o.placed_at desc, o.id desc
      limit 100
    `,
  );

  const cancelled = await one<{ orders: number; valueCents: number }>(
    "customer.cancelled",
    sql`
      select count(*)::int as "orders", coalesce(sum(o.total_cents), 0)::bigint as "valueCents"
      from orders o where o.user_id = ${id} and o.status in ('cancelled', 'refunded')
    `,
  );

  const vehicles = await all<CustomerDetail["vehicles"][number]>(
    "customer.vehicles",
    sql`
      select v.id as "id", v.year as "year", v.make as "make", v.model as "model", v.trim as "trim",
             v.plate as "plate", v.nickname as "nickname", v.size_code as "sizeCode", v.is_default as "isDefault"
      from vehicles v where v.user_id = ${id} order by v.is_default desc, v.year desc, v.id asc
      limit 50
    `,
  );

  const addresses = await all<CustomerDetail["addresses"][number]>(
    "customer.addresses",
    sql`
      select a.id as "id", a.label as "label", a.line1 as "line1", a.line2 as "line2", a.city as "city",
             a.province as "province", a.postal_code as "postalCode"
      from addresses a where a.user_id = ${id} order by a.is_default desc, a.id asc
      limit 50
    `,
  );

  const redemptions = await all<CustomerDetail["redemptions"][number]>(
    "customer.redemptions",
    sql`
      select r.id as "id", r.code as "code", r.amount_cents as "amountCents",
             r.redeemed_at as "redeemedAt", p.id as "promotionId", p.name as "promotionName",
             p.type as "promotionType", o.id as "orderId", o.reference as "orderReference"
      from promotion_redemptions r
      join promotions p on p.id = r.promotion_id
      left join orders o on o.id = r.order_id
      where r.user_id = ${id}
      order by r.redeemed_at desc, r.id desc
      limit 200
    `,
  );

  const categories = await all<{ category: string; qty: number; revenueCents: number }>(
    "customer.categories",
    sql`
      select l.category as "category", sum(l.qty)::int as "qty", sum(l.line_total_cents)::bigint as "revenueCents"
      from order_lines l
      join orders o on o.id = l.order_id
      where o.user_id = ${id} and ${PAID_O}
      group by l.category
      order by "revenueCents" desc, l.category asc
    `,
  );

  // Average gap between orders — the number that says whether a customer is on
  // a seasonal rhythm or bought once and vanished.
  const consent = await built("customer.consent", async () => {
    const trail = await consentHistory({ userId: id, email: customer.email });
    const recent = trail.slice(-CUSTOMER_CONSENT_EVENTS).reverse();
    const staffIds = [...new Set(recent.map((event) => event.recordedBy).filter((value): value is number => value != null))];
    const names = new Map<number, string>();
    if (staffIds.length > 0) {
      const found = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, staffIds));
      for (const row of found) names.set(row.id, row.name);
    }
    return {
      serviceReminders: await mayContact(customer.email, "service_reminders"),
      marketingEmail: await mayContact(customer.email, "marketing_email"),
      events: recent.map((event) => ({
        id: event.id,
        kind: event.kind,
        action: event.action,
        source: event.source,
        wording: event.wording,
        occurredAt: event.occurredAt,
        recordedBy: event.recordedBy,
        recordedByName: event.recordedBy == null ? null : (names.get(event.recordedBy) ?? null),
      })),
    };
  });

  const cadenceDays =
    customer.orderCount >= 2 && customer.firstOrderAt != null && customer.lastOrderAt != null
      ? Math.round(
          (customer.lastOrderAt - customer.firstOrderAt) / 86_400_000 / (customer.orderCount - 1),
        )
      : null;

  return {
    actor,
    now: nowMs(),
    customer: {
      ...customer,
      averageCents: averageCents(customer.lifetimeCents, customer.orderCount),
    },
    orders,
    cancelled: cancelled ?? { orders: 0, valueCents: 0 },
    vehicles,
    addresses,
    storage: await storageRows("customer.storage", sql`s.user_id = ${id}`, { limit: 50 }),
    appointments: await appointmentRows("customer.appointments", sql`a.user_id = ${id}`, {
      limit: 50,
      newestFirst: true,
    }),
    redemptions,
    categories,
    cadenceDays,
    consent,
  };
}

/* ════════════════════════════════════════════════════════════════════════════
   PRODUCTS
   ══════════════════════════════════════════════════════════════════════════*/

/** Whitelisted ORDER BY fragments; aliases quoted, NULL margins last. */
export const PRODUCT_SORT_SQL: Record<ProductSort, string> = {
  sku: "p.sku asc",
  name: "p.name asc, p.size_code asc nulls last",
  price: "p.price_cents desc",
  stock: `p.stock asc, "soldQty" desc`,
  sold: `"soldQty" desc`,
  revenue: `"soldCents" desc`,
  margin: `"marginBps" desc nulls last`,
};

/** "Sold" on the catalogue list is the trailing twelve months, not all time (P-060). */
export const PRODUCT_SOLD_WINDOW_MONTHS = 12;

export type ProductRow = {
  id: number;
  sku: string;
  name: string;
  kind: string;
  category: string;
  unit: string;
  sizeCode: string | null;
  loadIndex: string | null;
  speedRating: string | null;
  priceCents: number;
  compareAtCents: number | null;
  /** Owner only. */
  costCents: number | null;
  /** Owner only. Basis points. */
  marginBps: number | null;
  stock: number;
  active: boolean;
  featured: boolean;
  brandName: string | null;
  brandSlug: string | null;
  soldQty: number;
  soldCents: number;
};

export type ProductListResult = {
  actor: AdminActor;
  rows: ProductRow[];
  total: number;
  page: number;
  pageCount: number;
  categories: { category: string; kind: string; count: number }[];
  brands: { slug: string; name: string; count: number }[];
  lowStockCount: number;
  outOfStockCount: number;
  stockValueCents: number | null;
};

/**
 * Margin in basis points, in bigint: `(price - cost) * 10000` overflows a
 * 32-bit integer once the per-unit margin passes $2,147.48 — a wheel-and-tire
 * package — and Postgres raises rather than wraps (P-087).
 */
const MARGIN_BPS = sql`case when p.cost_cents is null or p.price_cents = 0 then null
  else ((p.price_cents - p.cost_cents)::bigint * 10000) / p.price_cents end`;

export async function listProducts(filters: ProductFilters): Promise<ProductListResult> {
  const actor = await adminActor();

  /* Margin is owner-only, and so is ORDERING by it: ranking the catalogue by a
     hidden number leaks it just as surely as printing it. Hardened here rather
     than only at the page, so a future caller cannot reopen the hole. */
  const sort: ProductSort = !actor.isOwner && filters.sort === "margin" ? "sku" : filters.sort;

  const conditions: SQL[] = [];

  if (filters.kind !== "all") conditions.push(sql`p.kind = ${filters.kind}`);
  if (filters.category !== "" && filters.category !== "all") {
    conditions.push(sql`p.category = ${filters.category}`);
  }
  if (filters.brand !== "" && filters.brand !== "all") {
    conditions.push(sql`b.slug = ${filters.brand}`);
  }
  /* The same definition the chip counts, the stock tiles and the dashboard use:
     an ACTIVE tire. A tire taken off sale is not something to reorder, and the
     filter must not show more rows than its "Low (N)" chip promises. */
  if (filters.stock === "low") {
    conditions.push(sql`p.kind = 'tire' and p.active and p.stock <= ${LOW_STOCK_THRESHOLD}`);
  }
  if (filters.stock === "out") conditions.push(sql`p.kind = 'tire' and p.active and p.stock = 0`);

  const query = filters.query.trim();
  if (query !== "") {
    const pattern = containsPattern(query);
    conditions.push(
      sql`(p.sku ilike ${pattern} or p.name ilike ${pattern} or p.size_code ilike ${pattern} or p.line ilike ${pattern})`,
    );
  }

  const where = every(conditions);

  const summary = await one<{ total: number }>(
    "products.count",
    sql`
      select count(*)::int as "total" from products p
      left join brands b on b.id = p.brand_id
      where ${where}
    `,
  );

  const total = summary?.total ?? 0;
  const { page, pageCount, offset } = pageOf(filters.page, total, PRODUCTS_PER_PAGE);
  const soldSince = addMonths(startOfDay(nowMs()), -PRODUCT_SOLD_WINDOW_MONTHS);

  const found = await all<ProductRow>(
    "products.rows",
    sql`
      select p.id as "id", p.sku as "sku", p.name as "name", p.kind as "kind", p.category as "category",
             p.unit as "unit", p.size_code as "sizeCode", p.load_index as "loadIndex",
             p.speed_rating as "speedRating", p.price_cents as "priceCents",
             p.compare_at_cents as "compareAtCents", p.cost_cents as "costCents",
             ${MARGIN_BPS} as "marginBps",
             p.stock as "stock", p.active as "active", p.featured as "featured",
             b.name as "brandName", b.slug as "brandSlug",
             coalesce(sold.qty, 0)::int as "soldQty", coalesce(sold.rev, 0)::bigint as "soldCents"
      from products p
      left join brands b on b.id = p.brand_id
      left join (
        select l.product_id as pid, sum(l.qty) as qty, sum(l.line_total_cents) as rev
        from order_lines l join orders o on o.id = l.order_id
        where ${PAID_O} and ${PAID_AT_O} >= ${soldSince} and l.product_id is not null
        group by l.product_id
      ) as sold on sold.pid = p.id
      where ${where}
      order by ${sql.raw(PRODUCT_SORT_SQL[sort] ?? PRODUCT_SORT_SQL.sku)}, p.sku asc
      limit ${PRODUCTS_PER_PAGE} offset ${offset}
    `,
  );

  const categories = await all<{ category: string; kind: string; count: number }>(
    "products.categories",
    sql`
      select p.category as "category", p.kind as "kind", count(*)::int as "count"
      from products p group by p.category, p.kind order by p.kind desc, p.category asc
    `,
  );

  const brands = await all<{ slug: string; name: string; count: number }>(
    "products.brands",
    sql`
      select b.slug as "slug", b.name as "name", count(p.id)::int as "count"
      from brands b left join products p on p.brand_id = b.id
      group by b.id order by b.sort_order asc, b.name asc
    `,
  );

  const stockCounts = await one<{ low: number; out: number; value: number }>(
    "products.stock",
    sql`
      select count(*) filter (where p.stock <= ${LOW_STOCK_THRESHOLD})::int as "low",
             count(*) filter (where p.stock = 0)::int as "out",
             coalesce(sum(p.stock::bigint * coalesce(p.cost_cents, 0)), 0)::bigint as "value"
      from products p where p.kind = 'tire' and p.active
    `,
  );

  return {
    actor,
    rows: found.map((row) => ({
      ...row,
      // Landed cost and margin are stripped server-side for staff.
      costCents: actor.isOwner ? row.costCents : null,
      marginBps: actor.isOwner ? row.marginBps : null,
    })),
    total,
    page,
    pageCount,
    categories,
    brands,
    lowStockCount: stockCounts?.low ?? 0,
    outOfStockCount: stockCounts?.out ?? 0,
    stockValueCents: actor.isOwner ? (stockCounts?.value ?? 0) : null,
  };
}

/**
 * Tires of one product that have left `products.stock` but not the building:
 * what the ledger shows sold to orders still open (`sale` movements less
 * `return` movements, the same reading order-effects.ts restocks by), for
 * orders not yet fulfilled, cancelled or refunded.
 *
 * Standalone checkout takes a reservation's tires off stock the moment it is
 * placed, but they stay on the rack — or in a bay — until the customer
 * collects them or drives away on them. So the shelf holds `stock + reserved`,
 * and a physical count has to subtract the reserved figure before it becomes
 * sellable stock, or the site would sell the same tires twice
 * (catalogue-actions.ts adjustStockAction).
 *
 * No actor check of its own, like kaissaOrderFor: it is read by
 * getProductDetail (which has one) and inside the stock action's transaction
 * (which has one). Pass `tx` there.
 */
export async function reservedOnShelf(productId: number, executor: ReadExecutor = db): Promise<number> {
  const row = await one<{ reserved: number }>(
    "product.reserved",
    sql`
      select greatest(coalesce(sum(-m.delta), 0), 0)::int as "reserved"
      from inventory_movements m
      join orders o on o.id = m.order_id
      where m.product_id = ${productId}
        and m.reason in ('sale', 'return')
        and o.status not in ('fulfilled', 'cancelled', 'refunded')
    `,
    executor,
  );
  return row?.reserved ?? 0;
}

export type ProductDetail = {
  actor: AdminActor;
  now: number;
  /** Tires off stock but still in the building for open orders (reservedOnShelf). */
  reserved: number;
  product: ProductRow & {
    slug: string;
    line: string | null;
    blurb: string | null;
    features: string[];
    treadPattern: string | null;
    width: number | null;
    aspect: number | null;
    rim: number | null;
    severeSnow: boolean;
    mudSnow: boolean;
    runFlat: boolean;
    utqgTreadwear: number | null;
    utqgTraction: string | null;
    utqgTemperature: string | null;
    warrantyKm: number | null;
  };
  movements: {
    id: number;
    delta: number;
    reason: string;
    balanceAfter: number;
    reference: string | null;
    note: string | null;
    occurredAt: number;
    orderId: number | null;
  }[];
  orders: { id: number; reference: string; placedAt: number; name: string; qty: number; lineTotalCents: number }[];
  monthly: { start: number; qty: number; revenueCents: number }[];
  promotions: { id: number; name: string; type: string; status: string; via: string }[];
  fitment: { year: number; make: string; model: string; trim: string | null }[];
};

export async function getProductDetail(sku: string): Promise<ProductDetail | null> {
  const actor = await adminActor();
  const now = nowMs();

  const row = await one<
    Omit<ProductRow, "soldQty" | "soldCents"> & {
      soldQty: number;
      soldCents: number;
      slug: string;
      line: string | null;
      blurb: string | null;
      features: string | null;
      treadPattern: string | null;
      width: number | null;
      aspect: number | null;
      rim: number | null;
      severeSnow: boolean;
      mudSnow: boolean;
      runFlat: boolean;
      utqgTreadwear: number | null;
      utqgTraction: string | null;
      utqgTemperature: string | null;
      warrantyKm: number | null;
    }
  >(
    "product.header",
    sql`
      select p.id as "id", p.sku as "sku", p.slug as "slug", p.name as "name", p.kind as "kind",
             p.category as "category", p.unit as "unit", p.line as "line", p.blurb as "blurb",
             p.features as "features", p.size_code as "sizeCode", p.load_index as "loadIndex",
             p.speed_rating as "speedRating", p.price_cents as "priceCents",
             p.compare_at_cents as "compareAtCents", p.cost_cents as "costCents",
             ${MARGIN_BPS} as "marginBps",
             p.stock as "stock", p.active as "active", p.featured as "featured",
             p.tread_pattern as "treadPattern", p.width as "width", p.aspect as "aspect", p.rim as "rim",
             p.severe_snow as "severeSnow", p.mud_snow as "mudSnow", p.run_flat as "runFlat",
             p.utqg_treadwear as "utqgTreadwear", p.utqg_traction as "utqgTraction",
             p.utqg_temperature as "utqgTemperature", p.warranty_km as "warrantyKm",
             b.name as "brandName", b.slug as "brandSlug",
             coalesce((select sum(l.qty) from order_lines l join orders o on o.id = l.order_id
                       where l.product_id = p.id and ${PAID_O}), 0)::int as "soldQty",
             coalesce((select sum(l.line_total_cents) from order_lines l join orders o on o.id = l.order_id
                       where l.product_id = p.id and ${PAID_O}), 0)::bigint as "soldCents"
      from products p
      left join brands b on b.id = p.brand_id
      where p.sku = ${sku}
    `,
  );

  if (!row) return null;

  const movements = await all<ProductDetail["movements"][number]>(
    "product.movements",
    sql`
      select m.id as "id", m.delta as "delta", m.reason as "reason", m.balance_after as "balanceAfter",
             m.reference as "reference", m.note as "note", m.occurred_at as "occurredAt", m.order_id as "orderId"
      from inventory_movements m
      where m.product_id = ${row.id}
      order by m.occurred_at desc, m.id desc
      limit 20
    `,
  );

  const orders = await all<ProductDetail["orders"][number]>(
    "product.orders",
    sql`
      select o.id as "id", o.reference as "reference", o.placed_at as "placedAt", o.name as "name",
             l.qty as "qty", l.line_total_cents as "lineTotalCents"
      from order_lines l
      join orders o on o.id = l.order_id
      where l.product_id = ${row.id}
      order by o.placed_at desc, o.id desc
      limit 12
    `,
  );

  // Twelve months only, grouped by Toronto month in SQL: the chart has twelve
  // bars, so there is no reason to ship every order line this SKU ever had.
  const buckets = monthBuckets(now, 12);
  const salesByMonth = await all<{ start: number; qty: number; cents: number }>(
    "product.monthly",
    sql`
      select ${torontoMonthStart(PAID_AT_O)} as "start",
             sum(l.qty)::int as "qty", sum(l.line_total_cents)::bigint as "cents"
      from order_lines l join orders o on o.id = l.order_id
      where l.product_id = ${row.id} and ${PAID_O} and ${PAID_AT_O} >= ${buckets[0].start}
      group by 1
    `,
  );
  const monthly = buckets.map((bucket) => {
    const found = salesByMonth.find((entry) => entry.start === bucket.start);
    return { ...bucket, qty: found?.qty ?? 0, revenueCents: found?.cents ?? 0 };
  });

  /* SELECT DISTINCT ... ORDER BY p.priority is invalid in Postgres unless the
     sort key is selected, so it is (P-054). */
  const promotionMatches = await all<{
    id: number;
    name: string;
    type: string;
    status: string;
    priority: number;
    scope: string;
    value: string | null;
  }>(
    "product.promotions",
    sql`
      select distinct p.id as "id", p.name as "name", p.type as "type", p.status as "status",
             p.priority as "priority", r.scope as "scope", r.selector_value as "value"
      from promotion_rules r
      join promotions p on p.id = r.promotion_id
      where r.rule_type = 'target'
        and (
          (r.scope = 'product' and r.selector_value = ${row.sku})
          or (r.scope = 'brand' and r.selector_value = ${row.brandSlug})
          or (r.scope = 'category' and r.selector_value = ${row.category})
          or (r.scope = 'kind' and r.selector_value = ${row.kind})
        )
      order by "priority" asc, "id" asc
      limit 50
    `,
  );

  const fitment =
    row.sizeCode == null
      ? []
      : await all<ProductDetail["fitment"][number]>(
          "product.fitment",
          sql`
            select distinct v.year as "year", v.make as "make", v.model as "model", v.trim as "trim"
            from fitment_sizes f
            join fitment_vehicles v on v.id = f.vehicle_id
            where f.size_code = ${row.sizeCode}
            order by "make" asc, "model" asc, "year" desc, "trim" asc nulls first
            limit 12
          `,
        );

  return {
    actor,
    now,
    reserved: row.kind === "tire" ? await reservedOnShelf(row.id) : 0,
    product: {
      ...row,
      features: parseFeatures(row.features),
      costCents: actor.isOwner ? row.costCents : null,
      marginBps: actor.isOwner ? row.marginBps : null,
    },
    movements,
    orders,
    monthly,
    promotions: promotionMatches.map((match) => ({
      id: match.id,
      name: match.name,
      type: match.type,
      status: match.status,
      via:
        match.scope === "product"
          ? "this SKU"
          : match.scope === "brand"
            ? `the ${match.value} brand`
            : match.scope === "category"
              ? `the ${match.value} category`
              : `all ${match.value}s`,
    })),
    fitment,
  };
}

function parseFeatures(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map((entry) => String(entry)) : [];
  } catch {
    return [];
  }
}

/* ════════════════════════════════════════════════════════════════════════════
   PROMOTIONS
   ══════════════════════════════════════════════════════════════════════════*/

export type PromotionSummary = {
  promotion: Promotion;
  draft: PromotionDraft;
  window: PromotionWindow;
  codes: string[];
  redemptions: number;
  customers: number;
  givenAwayCents: number;
  lastRedeemedAt: number | null;
  /** Revenue on the paid orders this promotion appeared on — the other half of the trade. */
  attributedRevenueCents: number;
};

type PromotionStatRow = {
  promotionId: number;
  redemptions: number;
  customers: number;
  givenAway: number;
  lastAt: number | null;
};

async function promotionStats(promotionId?: number): Promise<Map<number, PromotionStatRow>> {
  const found = await all<PromotionStatRow>(
    "promotions.stats",
    sql`
      select r.promotion_id as "promotionId",
             count(*)::int as "redemptions",
             count(distinct r.user_id)::int as "customers",
             coalesce(sum(r.amount_cents), 0)::bigint as "givenAway",
             max(r.redeemed_at) as "lastAt"
      from promotion_redemptions r
      ${promotionId == null ? sql.empty() : sql`where r.promotion_id = ${promotionId}`}
      group by r.promotion_id
    `,
  );
  return new Map(found.map((row) => [row.promotionId, row]));
}

async function attributedRevenue(promotionId?: number): Promise<Map<number, number>> {
  const found = await all<{ promotionId: number; revenue: number }>(
    "promotions.attributed",
    sql`
      select d.promotion_id as "promotionId", coalesce(sum(${NET_O}), 0)::bigint as "revenue"
      from (
        select distinct od.order_id, od.promotion_id from order_discounts od
        where od.promotion_id is not null
          ${promotionId == null ? sql.empty() : sql`and od.promotion_id = ${promotionId}`}
      ) as d
      join orders o on o.id = d.order_id
      where ${PAID_O}
      group by d.promotion_id
    `,
  );
  return new Map(found.map((row) => [row.promotionId, row.revenue]));
}

function groupByPromotion<T extends { promotionId: number }>(list: T[]): Map<number, T[]> {
  const map = new Map<number, T[]>();
  for (const row of list) {
    const entries = map.get(row.promotionId) ?? [];
    entries.push(row);
    map.set(row.promotionId, entries);
  }
  return map;
}

/** The SKUs a set of rules names, so the lookup only carries those. */
function skusNamedBy(rules: readonly PromotionRule[]): string[] {
  const skus = new Set<string>();
  for (const rule of rules) {
    if (rule.scope === "product" && rule.selectorValue) {
      if (rule.comparator === "in" || rule.comparator === "not_in") {
        try {
          const parsed: unknown = JSON.parse(rule.selectorValue);
          if (Array.isArray(parsed)) for (const value of parsed) skus.add(String(value));
        } catch {
          skus.add(rule.selectorValue);
        }
      } else {
        skus.add(rule.selectorValue);
      }
    }
    if (rule.freeSku) skus.add(rule.freeSku);
  }
  return [...skus];
}

export type PromotionListResult = {
  actor: AdminActor;
  now: number;
  rows: PromotionSummary[];
  totals: { redemptions: number; givenAwayCents: number; live: number };
  lookup: { brandNames: Record<string, string>; productNames: Record<string, string> };
};

export async function listPromotions(): Promise<PromotionListResult> {
  const actor = await adminActor();
  const now = nowMs();

  const everyPromotion = await built("promotions.list", () =>
    db.select().from(promotions).orderBy(asc(promotions.priority), asc(promotions.id)),
  );
  const ruleRows = await built("promotions.rules", () => db.select().from(promotionRules));
  const couponRows = await built("promotions.coupons", () =>
    db.select().from(coupons).orderBy(asc(coupons.id)),
  );
  const rules = groupByPromotion(ruleRows);
  const couponMap = groupByPromotion(couponRows);
  const stats = await promotionStats();
  const revenue = await attributedRevenue();
  const lookup = await describeLookup(skusNamedBy(ruleRows));

  const found: PromotionSummary[] = everyPromotion.map((promotion) => {
    const promotionCoupons: Coupon[] = couponMap.get(promotion.id) ?? [];
    const first = promotionCoupons[0];
    const stat = stats.get(promotion.id);
    return {
      promotion,
      draft: promotionToDraft(
        promotion,
        rules.get(promotion.id) ?? [],
        first
          ? {
              code: first.code,
              usageLimit: first.usageLimit,
              perCustomerLimit: first.perCustomerLimit,
            }
          : null,
        toDateInput,
      ),
      window: promotionWindow(promotion, now),
      codes: promotionCoupons.map((coupon) => coupon.code),
      redemptions: stat?.redemptions ?? 0,
      customers: stat?.customers ?? 0,
      givenAwayCents: stat?.givenAway ?? 0,
      lastRedeemedAt: stat?.lastAt ?? null,
      attributedRevenueCents: revenue.get(promotion.id) ?? 0,
    };
  });

  return {
    actor,
    now,
    rows: found,
    totals: {
      redemptions: found.reduce((total, row) => total + row.redemptions, 0),
      givenAwayCents: found.reduce((total, row) => total + row.givenAwayCents, 0),
      live: found.filter((row) => row.window === "live").length,
    },
    lookup,
  };
}

/**
 * Brand and product names keyed by the id a rule stores, for readable
 * sentences. Every brand (a short list), and only the products named in
 * `skus` — the rules being described — rather than the whole catalogue.
 */
export async function describeLookup(skus: readonly string[]): Promise<{
  brandNames: Record<string, string>;
  productNames: Record<string, string>;
}> {
  await adminActor();
  const brandRows = await all<{ slug: string; name: string }>(
    "promotions.brand_names",
    sql`select b.slug as "slug", b.name as "name" from brands b order by b.sort_order asc, b.name asc`,
  );
  const wanted = [...new Set(skus)].filter((sku) => sku !== "").slice(0, 500);
  const productRows =
    wanted.length === 0
      ? []
      : await all<{ sku: string; name: string }>(
          "promotions.product_names",
          sql`select p.sku as "sku", p.name as "name" from products p where p.sku in (${inList(wanted)})`,
        );
  return {
    brandNames: Object.fromEntries(brandRows.map((row) => [row.slug, row.name])),
    productNames: Object.fromEntries(productRows.map((row) => [row.sku, row.name])),
  };
}

export type PromotionEditorData = {
  actor: AdminActor;
  now: number;
  promotion: Promotion | null;
  draft: PromotionDraft;
  window: PromotionWindow | null;
  stats: {
    redemptions: number;
    customers: number;
    givenAwayCents: number;
    attributedRevenueCents: number;
  };
  /** The most recent redemptions, at most `EDITOR_REDEMPTIONS`. `stats.redemptions` is the full count. */
  redemptions: {
    id: number;
    code: string | null;
    amountCents: number;
    redeemedAt: number;
    customerId: number | null;
    customerName: string | null;
    orderId: number | null;
    orderReference: string | null;
  }[];
  monthly: { start: number; givenAwayCents: number; redemptions: number }[];
  lookup: { brandNames: Record<string, string>; productNames: Record<string, string> };
  catalogue: SimulatorCatalogue;
};

export const EDITOR_REDEMPTIONS = 50;

/** Owner only — this is the editor. */
export async function getPromotionEditor(id: number | null): Promise<PromotionEditorData | null> {
  const actor = await ownerActor();
  if (id != null && !isRowId(id)) return null;
  const now = nowMs();
  const buckets = monthBuckets(now, 12);

  /* The stored rules are read first so the SKUs they name are pinned into
     the capped simulator catalogue: the starter basket anchors on them. */
  const rules =
    id == null
      ? []
      : await built("promotion.rules", () =>
          db.select().from(promotionRules).where(eq(promotionRules.promotionId, id)),
        );
  const catalogue = await simulatorCatalogue(skusNamedBy(rules));

  /* Names for the SKUs this promotion's stored rules name, and nothing else
     (P-060). The catalogue already carries a name on every product it sends,
     so copying all of them into `productNames` as well sent each name twice
     (about a quarter of the payload at the product cap). A SKU the owner
     picks live is named from `catalogue.products` by the editor itself; a
     rule SKU that has since been deactivated, and so left the catalogue, is
     still named here. */
  const ruleLookup = (rules: readonly PromotionRule[]) => describeLookup(skusNamedBy(rules));

  if (id == null) {
    return {
      actor,
      now,
      promotion: null,
      draft: emptyDraft(),
      window: null,
      stats: { redemptions: 0, customers: 0, givenAwayCents: 0, attributedRevenueCents: 0 },
      redemptions: [],
      monthly: buckets.map((bucket) => ({ ...bucket, givenAwayCents: 0, redemptions: 0 })),
      lookup: await ruleLookup([]),
      catalogue,
    };
  }

  const [promotion] = await built("promotion.header", () =>
    db.select().from(promotions).where(eq(promotions.id, id)).limit(1),
  );
  if (!promotion) return null;

  const promotionCoupons = await built("promotion.coupons", () =>
    db.select().from(coupons).where(eq(coupons.promotionId, id)).orderBy(asc(coupons.id)),
  );

  const first = promotionCoupons[0];
  const stat = (await promotionStats(id)).get(id);

  const redemptions = await all<PromotionEditorData["redemptions"][number]>(
    "promotion.redemptions",
    sql`
      select r.id as "id", r.code as "code", r.amount_cents as "amountCents",
             r.redeemed_at as "redeemedAt", u.id as "customerId", u.name as "customerName",
             o.id as "orderId", o.reference as "orderReference"
      from promotion_redemptions r
      left join users u on u.id = r.user_id
      left join orders o on o.id = r.order_id
      where r.promotion_id = ${id}
      order by r.redeemed_at desc, r.id desc
      limit ${EDITOR_REDEMPTIONS}
    `,
  );

  const byMonth = await all<{ start: number; givenAwayCents: number; redemptions: number }>(
    "promotion.monthly",
    sql`
      select ${torontoMonthStart(sql`r.redeemed_at`)} as "start",
             coalesce(sum(r.amount_cents), 0)::bigint as "givenAwayCents",
             count(*)::int as "redemptions"
      from promotion_redemptions r
      where r.promotion_id = ${id} and r.redeemed_at >= ${buckets[0].start}
      group by 1
    `,
  );
  const monthly = buckets.map((bucket) => {
    const found = byMonth.find((entry) => entry.start === bucket.start);
    return {
      ...bucket,
      givenAwayCents: found?.givenAwayCents ?? 0,
      redemptions: found?.redemptions ?? 0,
    };
  });

  return {
    actor,
    now,
    promotion,
    draft: promotionToDraft(
      promotion,
      rules,
      first
        ? {
            code: first.code,
            usageLimit: first.usageLimit,
            perCustomerLimit: first.perCustomerLimit,
          }
        : null,
      toDateInput,
    ),
    window: promotionWindow(promotion, now),
    stats: {
      redemptions: stat?.redemptions ?? 0,
      customers: stat?.customers ?? 0,
      givenAwayCents: stat?.givenAway ?? 0,
      attributedRevenueCents: (await attributedRevenue(id)).get(id) ?? 0,
    },
    redemptions,
    monthly,
    lookup: await ruleLookup(rules),
    catalogue,
  };
}

/* ════════════════════════════════════════════════════════════════════════════
   SIMULATOR CATALOGUE
   ══════════════════════════════════════════════════════════════════════════*/

/** How many accounts the simulator's "Buying as" picker offers. */
export const SIMULATOR_CUSTOMERS = 150;

/**
 * How many active products the editor's pickers are sent. A cap, not a page:
 * past it the page says the list is short (`productTotal`), and
 * `searchSimulatorProducts` finds any active SKU by text for a typeahead.
 */
export const SIMULATOR_PRODUCTS = 5000;

/** Most rows one `searchSimulatorProducts` call returns. */
export const SIMULATOR_SEARCH_LIMIT = 25;

/**
 * The price the storefront charges for a product, as a SQL expression over
 * `p`: Kaissa's price in Kaissa mode (P-094), the local price otherwise.
 */
function storefrontPriceSql(): SQL {
  return salesMode() === "kaissa"
    ? sql`coalesce((select kl.price_cents from kaissa_listings kl where kl.sku = p.sku), p.price_cents)`
    : sql`p.price_cents`;
}

/**
 * What the promotion simulator can be pointed at. Owner-only, enforced here:
 * it names up to 150 customers. Only `getPromotionEditor` loads it. The
 * simulate action, which staff may call, prices through `simulatorPrices`.
 *
 * Bounded (P-060): up to SIMULATOR_PRODUCTS active products (priced as the
 * storefront prices it — Kaissa's price in Kaissa mode, P-094), with the SKUs
 * in `pinned` (the promotion's own rules) always among them; the most
 * recently active open customer accounts plus one example of each audience
 * the engine distinguishes; and at most fifty shared codes. It used to ship
 * every customer the shop has ever had into the page.
 *
 * The product list is still a cap, not a search: the pickers that render it
 * are client components in the write unit's files. `searchSimulatorProducts`
 * is the server half of the typeahead that replaces it.
 */
export async function simulatorCatalogue(pinned: readonly string[] = []): Promise<SimulatorCatalogue> {
  await ownerActor();
  const price = storefrontPriceSql();

  const wanted = [...new Set(pinned)].filter((sku) => sku !== "").slice(0, 100);
  // Postgres refuses a bare constant in ORDER BY, so with nothing pinned the key is left out.
  const pinnedFirst = wanted.length === 0 ? sql`` : sql`(p.sku in (${inList(wanted)})) desc, `;

  /* When the active catalogue is longer than the cap, what is dropped is
     chosen, not whatever sorts last: the SKUs this promotion's rules name
     come first (the starter basket anchors on them), then every service and
     other non-tire line (a short list, and the add-ons most offers hand
     over — sorted last alphabetically by kind, they were the first to go),
     then featured tires, then tires by name. `count(*) over ()` is taken
     before the limit, so `productTotal` is the whole active catalogue and
     the page can say the picker is short. */
  const productRows = await all<SimulatorCatalogue["products"][number] & { total: number }>(
    "simulator.products",
    sql`
      select t."sku", t."name", t."kind", t."category", t."sizeCode", t."priceCents", t."brandName", t."total"
      from (
        select p.sku as "sku", p.name as "name", p.kind as "kind", p.category as "category",
               p.size_code as "sizeCode", ${price} as "priceCents", b.name as "brandName",
               count(*) over ()::int as "total"
        from products p
        left join brands b on b.id = p.brand_id
        where p.active
        order by ${pinnedFirst}(p.kind = 'tire') asc, p.featured desc, p.name asc, p.sku asc
        limit ${SIMULATOR_PRODUCTS}
      ) as t
      order by t."kind" desc, t."category" asc, t."name" asc, t."sizeCode" asc nulls last, t."sku" asc
    `,
  );
  const productTotal = productRows[0]?.total ?? 0;
  const products = productRows.map((row) => ({
    sku: row.sku,
    name: row.name,
    kind: row.kind,
    category: row.category,
    sizeCode: row.sizeCode,
    priceCents: row.priceCents,
    brandName: row.brandName,
  }));

  /* Order count as the promotions engine counts it for audience rules: every
     order that was not cancelled. */
  const customerColumns = sql`
    u.id as "id", u.name as "name", u.account_type as "accountType",
    (select count(*)::int from orders o where o.user_id = u.id and o.status <> 'cancelled') as "orderCount"
  `;
  const open = sql`u.role = 'customer' and u.deleted_at is null`;

  const recent = await all<SimulatorCatalogue["customers"][number]>(
    "simulator.customers",
    sql`
      select ${customerColumns}
      from users u
      where ${open}
      order by coalesce((select max(o.placed_at) from orders o where o.user_id = u.id), u.created_at) desc, u.id desc
      limit ${SIMULATOR_CUSTOMERS}
    `,
  );
  const examples = await all<SimulatorCatalogue["customers"][number]>(
    "simulator.customer_examples",
    sql`
      (select ${customerColumns} from users u where ${open} and u.account_type = 'trade' order by u.id limit 1)
      union all
      (select ${customerColumns} from users u where ${open}
         and not exists (select 1 from orders o where o.user_id = u.id and o.status <> 'cancelled')
         order by u.id limit 1)
      union all
      (select ${customerColumns} from users u where ${open}
         and exists (select 1 from orders o where o.user_id = u.id and o.status <> 'cancelled')
         order by u.id limit 1)
    `,
  );
  const byId = new Map<number, SimulatorCatalogue["customers"][number]>();
  for (const customer of [...recent, ...examples]) byId.set(customer.id, customer);
  const customers = [...byId.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);

  const codes = (
    await all<{ code: string }>(
      "simulator.codes",
      sql`
        select c.code as "code" from coupons c
        where c.active and c.restricted_to_user_id is null
        order by c.code asc
        limit 50
      `,
    )
  ).map((row) => row.code);

  return { products, productTotal, customers, codes };
}

/**
 * Active products whose SKU, name, size or line contains `query`, for a
 * server-side typeahead in the promotion editor and simulator (P-060), so a
 * catalogue longer than SIMULATOR_PRODUCTS is still fully reachable. Same row
 * shape and price as `simulatorCatalogue().products`. Catalogue data only,
 * no customers, so owner and staff may call it. Fewer than two characters
 * returns nothing rather than the head of the catalogue.
 */
export async function searchSimulatorProducts(
  query: string,
  limit: number = SIMULATOR_SEARCH_LIMIT,
): Promise<SimulatorCatalogue["products"]> {
  await adminActor();
  const text = query.trim().slice(0, 80);
  if (text.length < 2) return [];
  const cap = Math.min(Math.max(1, Math.trunc(Number.isFinite(limit) ? limit : SIMULATOR_SEARCH_LIMIT)), SIMULATOR_SEARCH_LIMIT);
  const pattern = containsPattern(text);
  return all<SimulatorCatalogue["products"][number]>(
    "simulator.search",
    sql`
      select p.sku as "sku", p.name as "name", p.kind as "kind", p.category as "category",
             p.size_code as "sizeCode", ${storefrontPriceSql()} as "priceCents", b.name as "brandName"
      from products p
      left join brands b on b.id = p.brand_id
      where p.active
        and (p.sku ilike ${pattern} or p.name ilike ${pattern} or p.size_code ilike ${pattern} or p.line ilike ${pattern})
      order by (lower(p.sku) = lower(${text})) desc, p.kind desc, p.name asc, p.sku asc
      limit ${cap}
    `,
  );
}

export type SimulatorPrice = {
  id: number;
  sku: string;
  name: string;
  kind: string;
  category: string;
  brandSlug: string | null;
  /** What the storefront charges: Kaissa's price in Kaissa mode (P-094). */
  priceCents: number;
};

/**
 * The products a simulated basket names, priced as the storefront prices them.
 * For `simulateCart` (owner and staff): catalogue data only, no customers.
 * At most 100 distinct SKUs; an unknown SKU is simply absent from the result.
 */
export async function simulatorPrices(skus: readonly string[]): Promise<SimulatorPrice[]> {
  await adminActor();
  const wanted = [...new Set(skus)].filter((sku) => sku !== "").slice(0, 100);
  if (wanted.length === 0) return [];
  return all<SimulatorPrice>(
    "simulator.prices",
    sql`
      select p.id as "id", p.sku as "sku", p.name as "name", p.kind as "kind", p.category as "category",
             b.slug as "brandSlug", ${storefrontPriceSql()} as "priceCents"
      from products p
      left join brands b on b.id = p.brand_id
      where p.sku in (${inList(wanted)})
      order by p.sku asc
    `,
  );
}

/* ════════════════════════════════════════════════════════════════════════════
   STORAGE AND APPOINTMENTS
   ══════════════════════════════════════════════════════════════════════════*/

export type StorageListResult = {
  actor: AdminActor;
  now: number;
  rows: StorageRow[];
  total: number;
  page: number;
  pageCount: number;
  counts: { status: string; count: number }[];
  occupancy: { block: string; contracts: number }[];
  seasonValueCents: number;
  autoRenewShareBps: number;
  /** Across every live contract, not just this page. */
  renewal: {
    due: number;
    dueValueCents: number;
    dueAutoRenew: number;
    toChase: number;
  };
};

export async function listStorage(filters: StorageFilters): Promise<StorageListResult> {
  const actor = await adminActor();
  const now = nowMs();
  const conditions: SQL[] = [];

  // "live" is the default view (P-060): the sets actually on the rack or about
  // to be. Completed, expired and cancelled contracts are one filter away.
  if (filters.status === "live") conditions.push(sql`s.status in ${STORAGE_OCCUPYING}`);
  else if (filters.status !== "all") conditions.push(sql`s.status = ${filters.status}`);
  if (filters.season !== "all") conditions.push(sql`s.season = ${filters.season}`);

  const query = filters.query.trim();
  if (query !== "") {
    const pattern = containsPattern(query);
    conditions.push(sql`(s.reference ilike ${pattern} or s.bay ilike ${pattern} or u.name ilike ${pattern})`);
  }
  const where = every(conditions);

  const matched = await one<{ total: number }>(
    "storage.count",
    sql`
      select count(*)::int as "total"
      from storage_contracts s join users u on u.id = s.user_id
      where ${where}
    `,
  );
  const total = matched?.total ?? 0;
  const { page, pageCount, offset } = pageOf(filters.page, total, STORAGE_PER_PAGE);

  const found = await storageRows("storage.rows", where, { limit: STORAGE_PER_PAGE, offset });

  const counts = await all<{ status: string; count: number }>(
    "storage.status_counts",
    sql`select s.status as "status", count(*)::int as "count" from storage_contracts s group by s.status order by s.status`,
  );

  const occupancy = await all<{ block: string; contracts: number }>(
    "storage.occupancy",
    sql`
      select substr(s.bay, 1, 1) as "block", count(*)::int as "contracts"
      from storage_contracts s
      where s.status in ${STORAGE_OCCUPYING}
      group by 1 order by 1 asc
    `,
  );

  const renewalCutoff = addDays(startOfDay(now), RENEWAL_WINDOW_DAYS);
  const summary = await one<{
    value: number;
    renewing: number;
    total: number;
    due: number;
    dueValue: number;
    dueAutoRenew: number;
    toChase: number;
  }>(
    "storage.summary",
    sql`
      select coalesce(sum(s.price_cents), 0)::bigint as "value",
             count(*) filter (where s.auto_renew)::int as "renewing",
             count(*)::int as "total",
             count(*) filter (where s.ends_at < ${renewalCutoff})::int as "due",
             coalesce(sum(s.price_cents) filter (where s.ends_at < ${renewalCutoff}), 0)::bigint as "dueValue",
             count(*) filter (where s.ends_at < ${renewalCutoff} and s.auto_renew)::int as "dueAutoRenew",
             count(*) filter (where s.ends_at < ${renewalCutoff} and s.reminder_sent_at is null)::int as "toChase"
      from storage_contracts s where s.status in ${STORAGE_LIVE}
    `,
  );

  const liveTotal = summary?.total ?? 0;

  return {
    actor,
    now,
    rows: found,
    total,
    page,
    pageCount,
    counts,
    occupancy,
    seasonValueCents: summary?.value ?? 0,
    autoRenewShareBps: liveTotal > 0 ? Math.round(((summary?.renewing ?? 0) * 10_000) / liveTotal) : 0,
    renewal: {
      due: summary?.due ?? 0,
      dueValueCents: summary?.dueValue ?? 0,
      dueAutoRenew: summary?.dueAutoRenew ?? 0,
      toChase: summary?.toChase ?? 0,
    },
  };
}

export type AppointmentListResult = {
  actor: AdminActor;
  now: number;
  rows: UpcomingAppointment[];
  total: number;
  page: number;
  pageCount: number;
  counts: { status: string; count: number }[];
  bayLoad: { bay: number; upcoming: number }[];
  nextSevenDays: number;
};

export async function listAppointments(filters: AppointmentFilters): Promise<AppointmentListResult> {
  const actor = await adminActor();
  const now = nowMs();
  const dayStart = startOfDay(now);
  const conditions: SQL[] = [];

  if (filters.window === "upcoming") conditions.push(sql`a.starts_at >= ${dayStart}`);
  if (filters.window === "past") conditions.push(sql`a.starts_at < ${dayStart}`);
  if (filters.type !== "all") conditions.push(sql`a.type = ${filters.type}`);
  if (filters.status !== "all") conditions.push(sql`a.status = ${filters.status}`);
  const where = every(conditions);

  const matched = await one<{ total: number }>(
    "appointments.count",
    sql`select count(*)::int as "total" from appointments a where ${where}`,
  );
  const total = matched?.total ?? 0;
  const { page, pageCount, offset } = pageOf(filters.page, total, APPOINTMENTS_PER_PAGE);

  // Upcoming reads forwards from today; the past and the whole book read
  // backwards from the most recent, so page one is always the part in use.
  const found = await appointmentRows("appointments.rows", where, {
    limit: APPOINTMENTS_PER_PAGE,
    offset,
    newestFirst: filters.window !== "upcoming",
  });

  const counts = await all<{ status: string; count: number }>(
    "appointments.status_counts",
    sql`select a.status as "status", count(*)::int as "count" from appointments a group by a.status order by a.status`,
  );

  const bayLoad = await all<{ bay: number; upcoming: number }>(
    "appointments.bay_load",
    sql`
      select a.bay as "bay", count(*)::int as "upcoming"
      from appointments a
      where a.starts_at >= ${dayStart} and a.status in ('booked', 'confirmed', 'in_service')
      group by a.bay order by a.bay asc
    `,
  );

  const nextSeven = await one<{ count: number }>(
    "appointments.next_seven",
    sql`
      select count(*)::int as "count" from appointments a
      where a.starts_at >= ${dayStart} and a.starts_at < ${addDays(dayStart, 7)}
        and a.status in ('booked', 'confirmed', 'in_service')
    `,
  );

  return {
    actor,
    now,
    rows: found,
    total,
    page,
    pageCount,
    counts,
    bayLoad,
    nextSevenDays: nextSeven?.count ?? 0,
  };
}

/* ════════════════════════════════════════════════════════════════════════════
   REPORTS
   ══════════════════════════════════════════════════════════════════════════*/

function monthBuckets(now: number, count: number): { start: number; label: string }[] {
  const buckets: { start: number; label: string }[] = [];
  const current = startOfMonth(now);
  for (let index = count - 1; index >= 0; index -= 1) {
    const start = startOfMonth(addMonths(current, -index));
    buckets.push({ start, label: formatMonthYear(start) });
  }
  return buckets;
}

export type TaxMonth = {
  start: number;
  label: string;
  /** Orders paid in the month (including any since refunded: a refund is its own line, in its own month). */
  orders: number;
  /** Goods and services after discounts, before eco fee and HST. */
  netSalesCents: number;
  ecoFeeCents: number;
  /** HST charged on those orders. */
  taxCents: number;
  /** What was charged: net sales + eco fee + HST. */
  grossCents: number;
  refunds: number;
  /** Refunds recorded in the month, HST included; the refund table does not split out tax. */
  refundedCents: number;
};

/**
 * The monthly tax summary (P-066): sales dated by when they were PAID, refunds
 * dated by when they were RECORDED. Used by /admin/reports and by the HST CSV
 * export, so the screen and the file cannot disagree.
 */
export async function taxSummary(from: number, to: number): Promise<TaxMonth[]> {
  // Staff see the tax table on /admin/reports; the HST file is owner-only (hstExport).
  await adminActor();
  const buckets: { start: number; label: string }[] = [];
  for (let start = startOfMonth(from); start < to; start = startOfNextMonth(start)) {
    buckets.push({ start, label: formatMonthYear(start) });
  }

  const sales = await all<Omit<TaxMonth, "label" | "refunds" | "refundedCents">>(
    "reports.tax_sales",
    sql`
      select ${torontoMonthStart(PAID_AT_O)} as "start",
             count(*)::int as "orders",
             coalesce(sum(o.subtotal_cents - o.discount_total_cents), 0)::bigint as "netSalesCents",
             coalesce(sum(o.eco_fee_cents), 0)::bigint as "ecoFeeCents",
             coalesce(sum(o.tax_cents), 0)::bigint as "taxCents",
             coalesce(sum(o.total_cents), 0)::bigint as "grossCents"
      from orders o
      where ${SOLD_O} and ${PAID_AT_O} >= ${buckets[0]?.start ?? from} and ${PAID_AT_O} < ${to}
      group by 1
    `,
  );

  const refunded = await all<{ start: number; refunds: number; refundedCents: number }>(
    "reports.tax_refunds",
    sql`
      select ${torontoMonthStart(sql`r.created_at`)} as "start",
             count(*)::int as "refunds",
             coalesce(sum(r.amount_cents), 0)::bigint as "refundedCents"
      from refunds r
      where r.created_at >= ${buckets[0]?.start ?? from} and r.created_at < ${to}
      group by 1
    `,
  );

  return buckets.map((bucket) => {
    const sale = sales.find((row) => row.start === bucket.start);
    const refund = refunded.find((row) => row.start === bucket.start);
    return {
      ...bucket,
      orders: sale?.orders ?? 0,
      netSalesCents: sale?.netSalesCents ?? 0,
      ecoFeeCents: sale?.ecoFeeCents ?? 0,
      taxCents: sale?.taxCents ?? 0,
      grossCents: sale?.grossCents ?? 0,
      refunds: refund?.refunds ?? 0,
      refundedCents: refund?.refundedCents ?? 0,
    };
  });
}

export type ReportsData = {
  actor: AdminActor;
  now: number;
  monthly: {
    start: number;
    label: string;
    /** Paid orders dated by payment, net of refunds. */
    revenueCents: number;
    discountCents: number;
    orders: number;
    /** Owner only. */
    marginCents: number | null;
  }[];
  topSkus: {
    sku: string;
    name: string;
    category: string;
    qty: number;
    revenueCents: number;
    marginCents: number | null;
  }[];
  byCategory: { category: string; kind: string; qty: number; revenueCents: number }[];
  byBrand: { brand: string; qty: number; revenueCents: number }[];
  discountByPromotion: {
    promotionId: number | null;
    name: string;
    type: string;
    orders: number;
    givenAwayCents: number;
    attributedRevenueCents: number;
  }[];
  storageRenewals: {
    start: number;
    label: string;
    expiring: number;
    autoRenewing: number;
    valueCents: number;
  }[];
  fulfilmentSplit: { fulfilment: string; orders: number; revenueCents: number }[];
  repeatSplit: { firstOrders: number; repeatOrders: number; firstCents: number; repeatCents: number };
  /** Live orders not yet paid for. Reported beside revenue, never inside it. */
  awaitingPayment: { orders: number; valueCents: number };
  tax: TaxMonth[];
  taxNote: string;
};

export async function getReports(months = 12): Promise<ReportsData> {
  const actor = await adminActor();
  const now = nowMs();
  const buckets = monthBuckets(now, months);
  const windowStart = buckets[0].start;
  const windowEnd = startOfNextMonth(now);
  const inWindow = sql`${PAID_O} and ${PAID_AT_O} >= ${windowStart} and ${PAID_AT_O} < ${windowEnd}`;

  const byMonth = await all<{ start: number; revenueCents: number; discountCents: number; orders: number }>(
    "reports.monthly",
    sql`
      select ${torontoMonthStart(PAID_AT_O)} as "start",
             coalesce(sum(${NET_O}), 0)::bigint as "revenueCents",
             coalesce(sum(o.discount_total_cents), 0)::bigint as "discountCents",
             count(*)::int as "orders"
      from orders o
      where ${inWindow}
      group by 1
    `,
  );

  const marginByMonth = actor.isOwner
    ? await all<{ start: number; marginCents: number }>(
        "reports.margin",
        sql`
          select ${torontoMonthStart(PAID_AT_O)} as "start",
                 (sum(l.line_total_cents) - sum(l.unit_cost_cents::bigint * l.qty))::bigint as "marginCents"
          from order_lines l join orders o on o.id = l.order_id
          where ${inWindow} and l.unit_cost_cents is not null
          group by 1
        `,
      )
    : [];

  const monthly = buckets.map((bucket) => {
    const found = byMonth.find((row) => row.start === bucket.start);
    const margin = marginByMonth.find((row) => row.start === bucket.start);
    return {
      ...bucket,
      revenueCents: found?.revenueCents ?? 0,
      discountCents: found?.discountCents ?? 0,
      orders: found?.orders ?? 0,
      marginCents: actor.isOwner ? (margin?.marginCents ?? 0) : null,
    };
  });

  const topSkuRows = await all<ReportsData["topSkus"][number]>(
    "reports.top_skus",
    sql`
      select l.sku as "sku", max(l.name) as "name", max(l.category) as "category",
             sum(l.qty)::int as "qty", sum(l.line_total_cents)::bigint as "revenueCents",
             (case when count(l.unit_cost_cents) = 0 then null
                   else sum(l.line_total_cents) - sum(coalesce(l.unit_cost_cents, 0)::bigint * l.qty) end)::bigint as "marginCents"
      from order_lines l join orders o on o.id = l.order_id
      where ${inWindow}
      group by l.sku
      order by "revenueCents" desc, l.sku asc
      limit 12
    `,
  );

  const byCategory = await all<ReportsData["byCategory"][number]>(
    "reports.by_category",
    sql`
      select l.category as "category", l.kind as "kind", sum(l.qty)::int as "qty",
             sum(l.line_total_cents)::bigint as "revenueCents"
      from order_lines l join orders o on o.id = l.order_id
      where ${inWindow}
      group by l.category, l.kind
      order by "revenueCents" desc, l.category asc
    `,
  );

  const byBrand = await all<ReportsData["byBrand"][number]>(
    "reports.by_brand",
    sql`
      select coalesce(b.name, 'Service') as "brand", sum(l.qty)::int as "qty",
             sum(l.line_total_cents)::bigint as "revenueCents"
      from order_lines l
      join orders o on o.id = l.order_id
      left join brands b on b.slug = l.brand_slug
      where ${inWindow}
      group by 1
      order by "revenueCents" desc, 1 asc
    `,
  );

  const attributed = await attributedRevenue();
  const discountByPromotion = (
    await all<Omit<ReportsData["discountByPromotion"][number], "attributedRevenueCents">>(
      "reports.discount_by_promotion",
      sql`
        select d.promotion_id as "promotionId",
               coalesce(max(p.name), max(d.label)) as "name",
               coalesce(max(p.type), 'manual') as "type",
               count(distinct d.order_id)::int as "orders",
               sum(d.amount_cents)::bigint as "givenAwayCents"
        from order_discounts d
        join orders o on o.id = d.order_id
        left join promotions p on p.id = d.promotion_id
        where ${PAID_O}
        group by d.promotion_id
        order by "givenAwayCents" desc, d.promotion_id asc nulls last
      `,
    )
  ).map((row) => ({
    ...row,
    attributedRevenueCents: row.promotionId == null ? 0 : (attributed.get(row.promotionId) ?? 0),
  }));

  const renewalBuckets = monthBuckets(addMonths(now, 8), 12);
  const renewalRows = await all<{ start: number; expiring: number; autoRenewing: number; valueCents: number }>(
    "reports.renewals",
    sql`
      select ${torontoMonthStart(sql`s.ends_at`)} as "start",
             count(*)::int as "expiring",
             count(*) filter (where s.auto_renew)::int as "autoRenewing",
             coalesce(sum(s.price_cents), 0)::bigint as "valueCents"
      from storage_contracts s
      where s.status in ${STORAGE_OCCUPYING}
        and s.ends_at >= ${renewalBuckets[0].start}
        and s.ends_at < ${startOfNextMonth(renewalBuckets[renewalBuckets.length - 1].start)}
      group by 1
    `,
  );
  const storageRenewals = renewalBuckets.map((bucket) => {
    const found = renewalRows.find((row) => row.start === bucket.start);
    return {
      ...bucket,
      expiring: found?.expiring ?? 0,
      autoRenewing: found?.autoRenewing ?? 0,
      valueCents: found?.valueCents ?? 0,
    };
  });

  const fulfilmentSplit = await all<ReportsData["fulfilmentSplit"][number]>(
    "reports.fulfilment",
    sql`
      select o.fulfilment as "fulfilment", count(*)::int as "orders", sum(${NET_O})::bigint as "revenueCents"
      from orders o where ${inWindow}
      group by o.fulfilment order by "revenueCents" desc, o.fulfilment asc
    `,
  );

  /* The derived table carries an alias: Postgres before 16 refuses a
     subquery in FROM without one (P-085). */
  const repeat = await one<ReportsData["repeatSplit"]>(
    "reports.repeat",
    sql`
      select
        count(*) filter (where t.prior = 0)::int as "firstOrders",
        count(*) filter (where t.prior > 0)::int as "repeatOrders",
        coalesce(sum(t.net) filter (where t.prior = 0), 0)::bigint as "firstCents",
        coalesce(sum(t.net) filter (where t.prior > 0), 0)::bigint as "repeatCents"
      from (
        select ${NET_O} as net,
               (select count(*) from orders p
                 where p.user_id = o.user_id and o.user_id is not null
                   and p.placed_at < o.placed_at
                   and p.payment_status in (${inList(EARNING_PAYMENT_STATUSES)})) as prior
        from orders o
        where ${inWindow}
      ) as t
    `,
  );

  const awaiting = await one<{ orders: number; valueCents: number }>(
    "reports.awaiting_payment",
    sql`
      select count(*)::int as "orders", coalesce(sum(${NET_O}), 0)::bigint as "valueCents"
      from orders o where ${AWAITING_O}
    `,
  );

  return {
    actor,
    now,
    monthly,
    topSkus: topSkuRows.map((row) => ({
      ...row,
      marginCents: actor.isOwner ? row.marginCents : null,
    })),
    byCategory,
    byBrand,
    discountByPromotion,
    storageRenewals,
    fulfilmentSplit,
    repeatSplit: repeat ?? { firstOrders: 0, repeatOrders: 0, firstCents: 0, repeatCents: 0 },
    awaitingPayment: awaiting ?? { orders: 0, valueCents: 0 },
    tax: await taxSummary(windowStart, windowEnd),
    taxNote:
      `Revenue is money taken: orders whose payment is recorded as paid, dated by when it was paid, ` +
      `less any refund recorded against them, HST at ${(HST_RATE * 100).toFixed(0)}% included. ` +
      `Reservations still to be paid at the counter are shown separately and are not revenue. ` +
      `Line-level figures (SKUs, categories, brands) are before HST and are not reduced by partial refunds.`,
  };
}

/* ════════════════════════════════════════════════════════════════════════════
   EMAIL OUTBOX
   ══════════════════════════════════════════════════════════════════════════*/

/** Shown in place of anything an auth email row must not reveal to this viewer. */
export const WITHHELD = "[withheld]";

/** What an auth row's body always reads as in admin, whatever the row holds. */
export const AUTH_BODY_NOTICE =
  "Not stored. Sign-in and account emails carry credentials or security notices; the body exists only while it is being sent.";

export type OutboxRow = {
  id: number;
  kind: string;
  category: string;
  /** True for an auth-category row (by its stored category OR its kind). */
  auth: boolean;
  toAddress: string;
  subject: string;
  bodyText: string;
  orderId: number | null;
  orderReference: string | null;
  relatedRef: string | null;
  status: string;
  attempts: number;
  createdAt: number;
  sentAt: number | null;
  lastError: string | null;
  /** The provider refused the shop's own sender setup for this row; it is held, not lost. */
  heldForSetup: boolean;
};

export type OutboxListResult = {
  actor: AdminActor;
  /**
   * True only in a demo (isDemo()) for the owner: auth rows then carry the
   * body the demo stored for /demo/inbox, so the demo's invite and reset
   * emails can be followed from here. Never true anywhere else.
   */
  demoAuthBodies: boolean;
  rows: OutboxRow[];
  total: number;
  page: number;
  pageCount: number;
  counts: { kind: string; count: number }[];
  backlog: EmailBacklog;
};

/** What an auth row shows: the notice, unless this is the demo and the demo kept a real body. */
function authBodyFor(stored: string | null, demoAuthBodies: boolean): string {
  if (!demoAuthBodies || stored == null || stored === "" || stored === AUTH_BODY_PLACEHOLDER) return AUTH_BODY_NOTICE;
  return stored;
}

/** Every kind whose category is auth, from the one table that decides it. */
function authKinds(): EmailKind[] {
  return (Object.keys(KIND_CATEGORY) as EmailKind[]).filter((kind) => KIND_CATEGORY[kind] === "auth");
}

/**
 * The shop's email log.
 *
 * Auth mail (password resets, verification links, invites) never shows a
 * body here, whatever the row holds: bodies are no longer stored, but an old
 * row from before that rule — or a future bug that stored one — must not put
 * a working reset link in front of staff (P-003). The body of an auth row is
 * not even selected. For STAFF, an auth row's recipient, subject and reference
 * are withheld too: which account asked for a reset is the owner's business.
 * Search never looks inside a withheld field, so it cannot be used to probe
 * one.
 *
 * The one exception is a demo, where the outbox stores auth bodies on purpose
 * (email/demo-inbox.ts: the data is fake and the demo inbox is how a visitor
 * follows a link). There, and only there, the OWNER sees those bodies here
 * too. Outside a demo the column is still never selected for an auth row.
 */
export async function listOutbox(filters: OutboxFilters): Promise<OutboxListResult> {
  const actor = await adminActor();
  const demoAuthBodies = isDemo() && actor.isOwner;
  // P-089: the log names customers and quotes their orders. A list, so no single id.
  await recordStaffAccess(actor.user, "email_outbox", null, { ip: actor.ip ?? null });

  const kinds = authKinds();
  // `in ()` is a syntax error in Postgres; with no auth kinds, the category alone decides.
  const auth =
    kinds.length === 0
      ? sql`(e.category = 'auth')`
      : sql`(e.category = 'auth' or e.kind in (${inList(kinds)}))`;
  const conditions: SQL[] = [];
  if (filters.kind !== "all") conditions.push(sql`e.kind = ${filters.kind}`);
  const query = filters.query.trim();
  if (query !== "") {
    const pattern = containsPattern(query);
    const visibleFields = sql`(e.to_address ilike ${pattern} or e.subject ilike ${pattern} or e.related_ref ilike ${pattern})`;
    conditions.push(
      actor.isOwner
        ? sql`(${visibleFields} or (not ${auth} and e.body_text ilike ${pattern}))`
        : sql`(not ${auth} and (${visibleFields} or e.body_text ilike ${pattern}))`,
    );
  }
  const where = every(conditions);

  const matched = await one<{ total: number }>(
    "outbox.count",
    sql`select count(*)::int as "total" from email_outbox e where ${where}`,
  );
  const total = matched?.total ?? 0;
  const { page, pageCount, offset } = pageOf(filters.page, total, OUTBOX_PER_PAGE);

  const hideFromStaff = (column: SQL) =>
    actor.isOwner ? column : sql`case when ${auth} then null else ${column} end`;

  const found = await all<Omit<OutboxRow, "heldForSetup">>(
    "outbox.rows",
    sql`
      select e.id as "id", e.kind as "kind", e.category as "category", ${auth} as "auth",
             ${hideFromStaff(sql`e.to_address`)} as "toAddress",
             ${hideFromStaff(sql`e.subject`)} as "subject",
             case when ${auth} then ${demoAuthBodies ? sql`e.body_text` : sql`null`} else e.body_text end as "bodyText",
             e.order_id as "orderId", o.reference as "orderReference",
             ${hideFromStaff(sql`e.related_ref`)} as "relatedRef",
             e.status as "status", e.attempts as "attempts", e.created_at as "createdAt",
             e.sent_at as "sentAt", e.last_error as "lastError"
      from email_outbox e
      left join orders o on o.id = e.order_id
      where ${where}
      order by e.created_at desc, e.id desc
      limit ${OUTBOX_PER_PAGE} offset ${offset}
    `,
  );

  const counts = await all<{ kind: string; count: number }>(
    "outbox.kind_counts",
    sql`select e.kind as "kind", count(*)::int as "count" from email_outbox e group by e.kind order by e.kind`,
  );

  let backlog: EmailBacklog;
  try {
    backlog = await emailBacklog();
  } catch (error) {
    log.error("admin.read_failed", error, { read: "outbox.backlog" });
    throw new AdminReadError("outbox.backlog");
  }

  return {
    actor,
    demoAuthBodies,
    rows: found.map((row) => ({
      ...row,
      toAddress: row.auth && !actor.isOwner ? WITHHELD : (row.toAddress ?? ""),
      subject: row.auth && !actor.isOwner ? WITHHELD : (row.subject ?? ""),
      relatedRef: row.auth && !actor.isOwner ? null : row.relatedRef,
      bodyText: row.auth ? authBodyFor(row.bodyText, demoAuthBodies) : (row.bodyText ?? ""),
      heldForSetup:
        row.status === "failed" && row.lastError != null && row.lastError.endsWith(SETUP_ERROR_SUFFIX),
    })),
    total,
    page,
    pageCount,
    counts,
    backlog,
  };
}

/* ════════════════════════════════════════════════════════════════════════════
   INTEGRATIONS (owner)
   ══════════════════════════════════════════════════════════════════════════*/

export type SyncRunRow = {
  id: number;
  kind: string;
  startedAt: number;
  finishedAt: number | null;
  status: string;
  pages: number;
  productsSeen: number;
  productsUpserted: number;
  productsDeactivated: number;
  errorCode: string | null;
  requestId: string | null;
  message: string | null;
};

export type KaissaOrderRowView = {
  orderId: number;
  reference: string | null;
  externalOrderId: string;
  state: string;
  orderNumber: string | null;
  kaissaStatus: string | null;
  attempts: number;
  lastErrorCode: string | null;
  lastHttpStatus: number | null;
  lastRequestId: string | null;
  lastUserMessage: string | null;
  exceptionsJson: string | null;
  updatedAt: number;
};

export type IntegrationsOverview = {
  syncRuns: SyncRunRow[];
  orderStates: { state: string; count: number; latestAt: number | null }[];
  kaissaOrders: KaissaOrderRowView[];
  listings: { listings: number; orderable: number };
  email: EmailBacklog;
};

/**
 * The Kaissa panels' reads. Owner only. Nothing here swallows an error: the
 * old page wrapped each read in a catch-all that rendered "0 orderable
 * listings" when the query itself was broken (P-017).
 */
export async function getIntegrationsOverview(): Promise<IntegrationsOverview> {
  await ownerActor();

  const syncRuns = await all<SyncRunRow>(
    "integrations.sync_runs",
    sql`
      select r.id as "id", r.kind as "kind", r.started_at as "startedAt", r.finished_at as "finishedAt",
             r.status as "status", r.pages as "pages", r.products_seen as "productsSeen",
             r.products_upserted as "productsUpserted", r.products_deactivated as "productsDeactivated",
             r.error_code as "errorCode", r.request_id as "requestId", r.message as "message"
      from kaissa_sync_runs r
      order by r.started_at desc, r.id desc
      limit 5
    `,
  );

  const orderStates = await all<IntegrationsOverview["orderStates"][number]>(
    "integrations.order_states",
    sql`
      select k.state as "state", count(*)::int as "count", max(k.updated_at) as "latestAt"
      from kaissa_orders k
      group by k.state
      order by "count" desc, k.state asc
    `,
  );

  const kaissaOrders = await all<KaissaOrderRowView>(
    "integrations.kaissa_orders",
    sql`
      select k.order_id as "orderId", o.reference as "reference",
             k.external_order_id as "externalOrderId", k.state as "state",
             k.kaissa_order_number as "orderNumber", k.kaissa_status as "kaissaStatus",
             k.attempts as "attempts", k.last_error_code as "lastErrorCode",
             k.last_http_status as "lastHttpStatus", k.last_request_id as "lastRequestId",
             k.last_user_message as "lastUserMessage", k.exceptions as "exceptionsJson",
             k.updated_at as "updatedAt"
      from kaissa_orders k
      left join orders o on o.id = k.order_id
      order by k.updated_at desc, k.id desc
      limit 15
    `,
  );

  const listings = await one<{ listings: number; orderable: number }>(
    "integrations.listings",
    sql`
      select count(*)::int as "listings", count(*) filter (where kl.orderable)::int as "orderable"
      from kaissa_listings kl
    `,
  );

  let email: EmailBacklog;
  try {
    email = await emailBacklog();
  } catch (error) {
    log.error("admin.read_failed", error, { read: "integrations.email_backlog" });
    throw new AdminReadError("integrations.email_backlog");
  }

  return {
    syncRuns,
    orderStates,
    kaissaOrders,
    listings: listings ?? { listings: 0, orderable: 0 },
    email,
  };
}

/**
 * The scheduled jobs' heartbeats (P-006): when each last ran, whether it is
 * late or failing. Owner only, like the rest of /admin/integrations.
 */
export async function getJobHealth(): Promise<JobHealth[]> {
  await ownerActor();
  return built("integrations.job_health", () => jobHealth(nowMs()));
}

/* ════════════════════════════════════════════════════════════════════════════
   STAFF (owner, P-026)
   ══════════════════════════════════════════════════════════════════════════*/

export type StaffMember = {
  id: number;
  name: string;
  email: string;
  role: string;
  createdAt: number;
  lastLoginAt: number | null;
  /** When the address was proved (taking up the invite does it). Null: the invite is still out. */
  emailVerifiedAt: number | null;
  /** When an authenticator was enrolled. Null: the next sign-in asks for one. */
  totpEnabledAt: number | null;
  /** Expiry of the live, unspent set-password link, if one is out. */
  inviteExpiresAt: number | null;
  /** Fully signed-in sessions that have not expired. */
  liveSessions: number;
  /** Set when the login was removed. */
  removedAt: number | null;
  /** The latest change this person made in the back office (page views excluded). */
  lastActionAt: number | null;
};

export type StaffOverview = {
  actor: AdminActor;
  now: number;
  /** Live owner and staff logins, owners first. */
  members: StaffMember[];
  /** Removed staff logins, most recently removed first. */
  removed: StaffMember[];
  ownerCount: number;
  /**
   * Owners who can sign in (address proved). The last-owner guard counts these
   * (staff-actions.ts): an owner row behind an invitation nobody took up is
   * not a way into the shop.
   */
  usableOwnerCount: number;
};

/**
 * Everyone with a back-office login, live and removed. Owner only: it lists
 * the owner's own colleagues' sign-in state, and every action on the page it
 * feeds is the owner's. Closed CUSTOMER accounts are never here — a removed
 * login keeps role 'staff', a closed customer keeps role 'customer'.
 */
export async function listStaff(): Promise<StaffOverview> {
  const actor = await ownerActor();
  const now = nowMs();

  const found = await all<StaffMember>(
    "staff.rows",
    sql`
      select u.id as "id", u.name as "name", u.email as "email", u.role as "role",
             u.created_at as "createdAt", u.last_login_at as "lastLoginAt",
             u.email_verified_at as "emailVerifiedAt", u.totp_enabled_at as "totpEnabledAt",
             (select max(t.expires_at) from auth_tokens t
               where t.user_id = u.id and t.purpose = 'staff_invite' and t.used_at is null
                 and t.expires_at > ${now}) as "inviteExpiresAt",
             (select count(*)::int from sessions s
               where s.user_id = u.id and s.expires_at > ${now} and not s.mfa_pending) as "liveSessions",
             u.deleted_at as "removedAt",
             (select max(a.occurred_at) from audit_log a
               where a.user_id = u.id and a.action <> 'view') as "lastActionAt"
      from users u
      where u.role in ('owner', 'staff')
      order by (u.deleted_at is not null) asc, (u.role = 'owner') desc, u.deleted_at desc nulls last,
               u.name asc, u.id asc
      limit 500
    `,
  );

  const members = found.filter((row) => row.removedAt == null);
  return {
    actor,
    now,
    members,
    removed: found.filter((row) => row.removedAt != null),
    ownerCount: members.filter((row) => row.role === "owner").length,
    usableOwnerCount: members.filter((row) => row.role === "owner" && row.emailVerifiedAt != null).length,
  };
}

/* ════════════════════════════════════════════════════════════════════════════
   CHAT TRANSCRIPTS (owner, P-091)
   ══════════════════════════════════════════════════════════════════════════*/

export type ChatConversationRow = {
  id: number;
  provider: string;
  startedAt: number;
  lastMessageAt: number;
  messageCount: number;
  customerId: number | null;
  customerName: string | null;
  /** The visitor's first message, cut to 160 characters. Stored redacted by the chat route. */
  opening: string | null;
};

export type ChatListResult = {
  rows: ChatConversationRow[];
  total: number;
  page: number;
  pageCount: number;
  retentionDays: number;
};

/**
 * How far back the chat viewer reaches: the chat retention period
 * (CHAT_RETENTION_DAYS, read through retentionPolicy() — the same number the
 * retention job deletes by and the chat widget states). Anything older is due
 * for deletion and is not shown even if the job has fallen behind.
 */
function chatRetentionDays(): number {
  return retentionPolicy().chatDays;
}

function chatCutoff(now: number): number {
  return now - chatRetentionDays() * 86_400_000;
}

/** Read-only. What the shop assistant told whom, newest conversation first. */
export async function listChatConversations(filters: ChatListFilters): Promise<ChatListResult> {
  await ownerActor();
  const cutoff = chatCutoff(nowMs());

  const matched = await one<{ total: number }>(
    "chat.count",
    sql`select count(*)::int as "total" from chat_conversations c where c.last_message_at >= ${cutoff}`,
  );
  const total = matched?.total ?? 0;
  const { page, pageCount, offset } = pageOf(filters.page, total, CHATS_PER_PAGE);

  const found = await all<ChatConversationRow>(
    "chat.rows",
    sql`
      select c.id as "id", c.provider as "provider", c.started_at as "startedAt",
             c.last_message_at as "lastMessageAt", c.message_count as "messageCount",
             u.id as "customerId", u.name as "customerName",
             (select left(m.content, 160) from chat_messages m
               where m.conversation_id = c.id and m.role = 'user'
               order by m.id asc limit 1) as "opening"
      from chat_conversations c
      left join users u on u.id = c.user_id
      where c.last_message_at >= ${cutoff}
      order by c.last_message_at desc, c.id desc
      limit ${CHATS_PER_PAGE} offset ${offset}
    `,
  );

  return { rows: found, total, page, pageCount, retentionDays: chatRetentionDays() };
}

export type ChatTranscript = {
  conversation: ChatConversationRow;
  messages: {
    id: number;
    role: string;
    content: string;
    toolsUsed: string[];
    latencyMs: number | null;
    createdAt: number;
  }[];
  /** True when the thread is longer than the viewer shows. */
  truncated: boolean;
};

export const CHAT_TRANSCRIPT_LIMIT = 400;

export async function getChatTranscript(id: number): Promise<ChatTranscript | null> {
  await ownerActor();
  if (!isRowId(id)) return null;
  const cutoff = chatCutoff(nowMs());

  const conversation = await one<ChatConversationRow>(
    "chat.conversation",
    sql`
      select c.id as "id", c.provider as "provider", c.started_at as "startedAt",
             c.last_message_at as "lastMessageAt", c.message_count as "messageCount",
             u.id as "customerId", u.name as "customerName", null as "opening"
      from chat_conversations c
      left join users u on u.id = c.user_id
      where c.id = ${id} and c.last_message_at >= ${cutoff}
    `,
  );
  if (!conversation) return null;

  const found = await all<{
    id: number;
    role: string;
    content: string;
    toolsUsed: string | null;
    latencyMs: number | null;
    createdAt: number;
  }>(
    "chat.messages",
    sql`
      select m.id as "id", m.role as "role", m.content as "content", m.tools_used as "toolsUsed",
             m.latency_ms as "latencyMs", m.created_at as "createdAt"
      from chat_messages m
      where m.conversation_id = ${id}
      order by m.id asc
      limit ${CHAT_TRANSCRIPT_LIMIT + 1}
    `,
  );

  return {
    conversation,
    messages: found.slice(0, CHAT_TRANSCRIPT_LIMIT).map((message) => ({
      ...message,
      toolsUsed: parseToolList(message.toolsUsed),
    })),
    truncated: found.length > CHAT_TRANSCRIPT_LIMIT,
  };
}

function parseToolList(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map((entry) => String(entry).slice(0, 60)).slice(0, 20) : [];
  } catch {
    return [];
  }
}

/* ════════════════════════════════════════════════════════════════════════════
   OWNER EXPORTS (P-066)

   Each export opens with the owner check, then hands back a cursor that reads
   one keyset page at a time (`id > after order by id limit n`), so a route can
   stream a file of any length without holding it in memory and without an
   OFFSET that slows down as it goes.
   ══════════════════════════════════════════════════════════════════════════*/

export const EXPORT_BATCH = 500;

export type ExportRange = { from: number | null; to: number | null };

export type ExportCursor<T extends { id: number }> = {
  next(after: number): Promise<T[]>;
};

function rangeOn(column: SQL, range: ExportRange): SQL[] {
  const parts: SQL[] = [];
  if (range.from != null) parts.push(sql`${column} >= ${range.from}`);
  if (range.to != null) parts.push(sql`${column} < ${range.to}`);
  return parts;
}

export type OrderExportRow = {
  id: number;
  reference: string;
  placedAt: number;
  paidAt: number | null;
  status: string;
  paymentStatus: string;
  paymentMethod: string | null;
  fulfilment: string;
  customerId: number | null;
  name: string;
  email: string;
  phone: string | null;
  subtotalCents: number;
  discountCents: number;
  ecoFeeCents: number;
  installationCents: number;
  taxCents: number;
  totalCents: number;
  refundedCents: number;
  kaissaOrderNumber: string | null;
};

/** Orders placed in the range, every status. */
export async function openOrdersExport(range: ExportRange): Promise<ExportCursor<OrderExportRow>> {
  await ownerActor();
  const where = rangeOn(sql`o.placed_at`, range);
  return {
    next: (after) =>
      all<OrderExportRow>(
        "export.orders",
        sql`
          select o.id as "id", o.reference as "reference", o.placed_at as "placedAt", o.paid_at as "paidAt",
                 o.status as "status", o.payment_status as "paymentStatus", o.payment_method as "paymentMethod",
                 o.fulfilment as "fulfilment", o.user_id as "customerId", o.name as "name", o.email as "email",
                 o.phone as "phone", o.subtotal_cents as "subtotalCents", o.discount_total_cents as "discountCents",
                 o.eco_fee_cents as "ecoFeeCents", o.installation_cents as "installationCents",
                 o.tax_cents as "taxCents", o.total_cents as "totalCents", o.refunded_cents as "refundedCents",
                 (select k.kaissa_order_number from kaissa_orders k where k.order_id = o.id limit 1) as "kaissaOrderNumber"
          from orders o
          where ${every([sql`o.id > ${after}`, ...where])}
          order by o.id asc
          limit ${EXPORT_BATCH}
        `,
      ),
  };
}

export type OrderLineExportRow = {
  id: number;
  orderReference: string;
  placedAt: number;
  paidAt: number | null;
  status: string;
  paymentStatus: string;
  sku: string;
  name: string;
  kind: string;
  category: string;
  brandSlug: string | null;
  sizeCode: string | null;
  qty: number;
  unitPriceCents: number;
  lineSubtotalCents: number;
  lineDiscountCents: number;
  lineTotalCents: number;
  unitCostCents: number | null;
};

/** Lines of the orders placed in the range. Includes landed cost: owner only. */
export async function openOrderLinesExport(range: ExportRange): Promise<ExportCursor<OrderLineExportRow>> {
  await ownerActor();
  const where = rangeOn(sql`o.placed_at`, range);
  return {
    next: (after) =>
      all<OrderLineExportRow>(
        "export.order_lines",
        sql`
          select l.id as "id", o.reference as "orderReference", o.placed_at as "placedAt", o.paid_at as "paidAt",
                 o.status as "status", o.payment_status as "paymentStatus",
                 l.sku as "sku", l.name as "name", l.kind as "kind", l.category as "category",
                 l.brand_slug as "brandSlug", l.size_code as "sizeCode", l.qty as "qty",
                 l.unit_price_cents as "unitPriceCents", l.line_subtotal_cents as "lineSubtotalCents",
                 l.line_discount_cents as "lineDiscountCents", l.line_total_cents as "lineTotalCents",
                 l.unit_cost_cents as "unitCostCents"
          from order_lines l
          join orders o on o.id = l.order_id
          where ${every([sql`l.id > ${after}`, ...where])}
          order by l.id asc
          limit ${EXPORT_BATCH}
        `,
      ),
  };
}

export type CustomerExportRow = {
  id: number;
  name: string;
  email: string;
  phone: string | null;
  city: string | null;
  accountType: string;
  marketingOptIn: boolean;
  createdAt: number;
  orderCount: number;
  lifetimeCents: number;
  lastOrderAt: number | null;
};

/** Open customer accounts. Closed accounts are de-identified and left out. */
export async function openCustomersExport(): Promise<ExportCursor<CustomerExportRow>> {
  await ownerActor();
  return {
    next: (after) =>
      all<CustomerExportRow>(
        "export.customers",
        sql`
          select u.id as "id", u.name as "name", u.email as "email", u.phone as "phone", u.city as "city",
                 u.account_type as "accountType", u.marketing_opt_in as "marketingOptIn",
                 u.created_at as "createdAt",
                 (select count(*)::int from orders o where o.user_id = u.id and ${PAID_O}) as "orderCount",
                 (select coalesce(sum(${NET_O}), 0)::bigint from orders o where o.user_id = u.id and ${PAID_O}) as "lifetimeCents",
                 (select max(o.placed_at) from orders o where o.user_id = u.id) as "lastOrderAt"
          from users u
          where u.id > ${after} and u.role = 'customer' and u.deleted_at is null
          order by u.id asc
          limit ${EXPORT_BATCH}
        `,
      ),
  };
}

export type StorageExportRow = {
  id: number;
  reference: string;
  bay: string;
  season: string;
  status: string;
  startsAt: number;
  endsAt: number;
  priceCents: number;
  autoRenew: boolean;
  tireCount: number;
  tireDescription: string | null;
  sizeCode: string | null;
  reminderSentAt: number | null;
  customerId: number;
  customerName: string;
  customerEmail: string;
  customerPhone: string | null;
};

/** Every storage contract, every status. */
export async function openStorageExport(): Promise<ExportCursor<StorageExportRow>> {
  await ownerActor();
  return {
    next: (after) =>
      all<StorageExportRow>(
        "export.storage",
        sql`
          select s.id as "id", s.reference as "reference", s.bay as "bay", s.season as "season",
                 s.status as "status", s.starts_at as "startsAt", s.ends_at as "endsAt",
                 s.price_cents as "priceCents", s.auto_renew as "autoRenew", s.tire_count as "tireCount",
                 s.tire_description as "tireDescription", s.size_code as "sizeCode",
                 s.reminder_sent_at as "reminderSentAt", u.id as "customerId", u.name as "customerName",
                 u.email as "customerEmail", u.phone as "customerPhone"
          from storage_contracts s
          join users u on u.id = s.user_id
          where s.id > ${after}
          order by s.id asc
          limit ${EXPORT_BATCH}
        `,
      ),
  };
}

/** The HST report: one row per Toronto month. Owner only. */
export async function hstExport(range: { from: number; to: number }): Promise<TaxMonth[]> {
  await ownerActor();
  return taxSummary(range.from, range.to);
}

/** The status values a promotion type is allowed to be, for the editor's selects. */
export const PROMOTION_TYPE_ORDER: PromotionType[] = [
  "percent_off",
  "amount_off",
  "quantity_tier",
  "bogo",
  "bundle",
  "threshold_reward",
];
