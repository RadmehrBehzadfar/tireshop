/**
 * Every read the admin does.
 *
 * Two rules hold across the whole file:
 *
 *  1. **The role check happens here, not in the page.** Each exported function
 *     calls `adminActor()` (owner or staff) or `ownerActor()` (owner only)
 *     before it touches the database. Cost prices and margin are not fetched
 *     and hidden for staff — they are replaced with `null` on the way out, so
 *     the number never reaches the browser in any form.
 *
 *  2. **Day boundaries are Toronto's.** "Today", "this month" and every chart
 *     bucket come from `./time`, never from the server's local zone and never
 *     from SQLite's UTC `strftime`. Time-bucketed reports pull the raw
 *     `(placed_at, cents)` pairs and bucket them in JS for exactly that reason.
 *
 * Reads are raw SQL through drizzle's `sql` tag with every column aliased to
 * its camelCase name; writes (in `actions.ts`) go through the query builder so
 * boolean and JSON column modes are handled for us. better-sqlite3 is a
 * synchronous driver, so `db.all` / `db.get` return their rows directly — the
 * functions are `async` because the session lookup is, not because the queries
 * are.
 */

import { eq, sql, type SQL } from "drizzle-orm";

import {
  coupons,
  db,
  promotionRules,
  promotions,
  type Coupon,
  type Promotion,
  type PromotionRule,
  type PromotionType,
} from "@/db";
import { HST_RATE } from "@/lib/money";

import { adminActor, ownerActor, type AdminActor } from "./access";
import {
  emptyDraft,
  promotionToDraft,
  promotionWindow,
  type PromotionWindow,
} from "./describe";
import {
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
  CustomerSort,
  OrderFilters,
  OrderSort,
  ProductFilters,
  ProductSort,
  PromotionDraft,
  SimulatorCatalogue,
  StorageFilters,
} from "./types";

export type { SimulatorCatalogue } from "./types";

/** Cancelled and refunded orders are not revenue. Stated once, used everywhere. */
const EARNED = sql`status not in ('cancelled', 'refunded')`;
const EARNED_O = sql`o.status not in ('cancelled', 'refunded')`;

/** A tire SKU at or below this is one set or fewer on the shelf. */
export const LOW_STOCK_THRESHOLD = 4;

export const ORDERS_PER_PAGE = 25;
export const PRODUCTS_PER_PAGE = 30;

function boolOf(value: number | boolean | null | undefined): boolean {
  return value === true || value === 1;
}

function every(parts: SQL[]): SQL {
  return parts.length === 0 ? sql`1 = 1` : sql.join(parts, sql` and `);
}

/** Money-safe average: integer cents in, integer cents out. */
function averageCents(totalCents: number, count: number): number {
  return count > 0 ? Math.round(totalCents / count) : 0;
}

/* ════════════════════════════════════════════════════════════════════════════
   DASHBOARD
   ══════════════════════════════════════════════════════════════════════════*/

export type PeriodTotals = {
  orders: number;
  revenueCents: number;
  subtotalCents: number;
  discountCents: number;
  averageOrderCents: number;
  /** Discount as a share of what was actually earned, in basis points. */
  discountShareBps: number;
};

function periodTotals(from: number, to: number): PeriodTotals {
  const row = db.get<{
    orders: number;
    revenue: number;
    subtotal: number;
    discount: number;
  }>(sql`
    select count(*) as orders,
           coalesce(sum(total_cents), 0) as revenue,
           coalesce(sum(subtotal_cents), 0) as subtotal,
           coalesce(sum(discount_total_cents), 0) as discount
    from orders
    where ${EARNED} and placed_at >= ${from} and placed_at < ${to}
  `);

  const revenue = row?.revenue ?? 0;
  const discount = row?.discount ?? 0;
  const subtotal = row?.subtotal ?? 0;

  return {
    orders: row?.orders ?? 0,
    revenueCents: revenue,
    subtotalCents: subtotal,
    discountCents: discount,
    averageOrderCents: averageCents(revenue, row?.orders ?? 0),
    // Against the pre-discount subtotal: "of every dollar of list price we
    // wrote, this much we gave back". Revenue as the base would flatter it.
    discountShareBps: subtotal + discount > 0
      ? Math.round((discount * 10_000) / (subtotal + discount))
      : 0,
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
  fulfilment: string;
  totalCents: number;
  discountCents: number;
  itemQty: number;
  tireQty: number;
};

const RECENT_ORDER_COLUMNS = sql`
  o.id as id,
  o.reference as reference,
  o.placed_at as placedAt,
  o.name as name,
  o.email as email,
  o.user_id as userId,
  o.status as status,
  o.fulfilment as fulfilment,
  o.total_cents as totalCents,
  o.discount_total_cents as discountCents,
  (select coalesce(sum(l.qty), 0) from order_lines l where l.order_id = o.id) as itemQty,
  (select coalesce(sum(l.qty), 0) from order_lines l where l.order_id = o.id and l.kind = 'tire') as tireQty
`;

type AppointmentQueryRow = Omit<UpcomingAppointment, "vehicle"> & {
  vehicleYear: number | null;
  vehicleMake: string | null;
  vehicleModel: string | null;
};

function appointmentRows(where: SQL, limit: number | null): UpcomingAppointment[] {
  const rows = db.all<AppointmentQueryRow>(sql`
    select a.id as id,
           a.reference as reference,
           a.type as type,
           a.bay as bay,
           a.starts_at as startsAt,
           a.ends_at as endsAt,
           a.status as status,
           a.customer_note as customerNote,
           u.id as customerId,
           u.name as customerName,
           p.name as serviceName,
           v.year as vehicleYear,
           v.make as vehicleMake,
           v.model as vehicleModel,
           o.id as orderId,
           o.reference as orderReference
    from appointments a
    left join users u on u.id = a.user_id
    left join vehicles v on v.id = a.vehicle_id
    left join products p on p.id = a.service_product_id
    left join orders o on o.id = a.order_id
    where ${where}
    order by a.starts_at asc
    ${limit == null ? sql.empty() : sql`limit ${limit}`}
  `);

  return rows.map((row) => ({
    ...row,
    vehicle:
      row.vehicleMake == null
        ? null
        : `${row.vehicleYear ?? ""} ${row.vehicleMake} ${row.vehicleModel ?? ""}`.trim(),
  }));
}

function storageRows(where: SQL): StorageRow[] {
  const rows = db.all<
    Omit<StorageRow, "autoRenew" | "vehicle"> & {
      autoRenew: number;
      vehicleYear: number | null;
      vehicleMake: string | null;
      vehicleModel: string | null;
    }
  >(sql`
    select s.id as id,
           s.reference as reference,
           s.bay as bay,
           s.season as season,
           s.status as status,
           s.starts_at as startsAt,
           s.ends_at as endsAt,
           s.price_cents as priceCents,
           s.auto_renew as autoRenew,
           s.tire_count as tireCount,
           s.tire_description as tireDescription,
           s.size_code as sizeCode,
           s.reminder_sent_at as reminderSentAt,
           u.id as customerId,
           u.name as customerName,
           u.phone as customerPhone,
           v.year as vehicleYear,
           v.make as vehicleMake,
           v.model as vehicleModel
    from storage_contracts s
    join users u on u.id = s.user_id
    left join vehicles v on v.id = s.vehicle_id
    where ${where}
    order by s.ends_at asc, s.bay asc
  `);

  return rows.map((row) => ({
    ...row,
    autoRenew: boolOf(row.autoRenew),
    vehicle:
      row.vehicleMake == null
        ? null
        : `${row.vehicleYear ?? ""} ${row.vehicleMake} ${row.vehicleModel ?? ""}`.trim(),
  }));
}

export type DashboardData = {
  actor: AdminActor;
  now: number;
  today: PeriodTotals;
  monthToDate: PeriodTotals;
  lastThirty: PeriodTotals;
  previousThirty: PeriodTotals;
  allTime: PeriodTotals;
  monthLabel: string;
  openOrders: { status: string; count: number; valueCents: number }[];
  /** Owner only. Tire lines only: services carry no landed cost. */
  margin: { revenueCents: number; costCents: number; marginCents: number; marginBps: number } | null;
  lowStock: LowStockRow[];
  lowStockCount: number;
  appointmentsToday: UpcomingAppointment[];
  appointmentsNext: UpcomingAppointment[];
  storageExpiring: StorageRow[];
  storage: {
    active: number;
    readyForSwap: number;
    seasonValueCents: number;
    autoRenewShareBps: number;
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

  const openOrders = db.all<{ status: string; count: number; valueCents: number }>(sql`
    select status as status, count(*) as count, coalesce(sum(total_cents), 0) as valueCents
    from orders
    where status in ('pending', 'paid', 'scheduled', 'in_service')
    group by status
  `);

  const margin = actor.isOwner
    ? (() => {
        const row = db.get<{ revenue: number; cost: number }>(sql`
          select coalesce(sum(l.line_total_cents), 0) as revenue,
                 coalesce(sum(l.unit_cost_cents * l.qty), 0) as cost
          from order_lines l
          join orders o on o.id = l.order_id
          where ${EARNED_O}
            and l.kind = 'tire'
            and l.unit_cost_cents is not null
            and o.placed_at >= ${thirtyStart}
        `);
        const revenue = row?.revenue ?? 0;
        const cost = row?.cost ?? 0;
        return {
          revenueCents: revenue,
          costCents: cost,
          marginCents: revenue - cost,
          marginBps: revenue > 0 ? Math.round(((revenue - cost) * 10_000) / revenue) : 0,
        };
      })()
    : null;

  const lowStock = db.all<LowStockRow>(sql`
    select p.sku as sku,
           p.name as name,
           p.size_code as sizeCode,
           p.stock as stock,
           p.price_cents as priceCents,
           b.name as brandName,
           coalesce((
             select sum(l.qty) from order_lines l
             join orders o on o.id = l.order_id
             where l.product_id = p.id and ${EARNED_O} and o.placed_at >= ${addDays(dayStart, -89)}
           ), 0) as soldQty
    from products p
    left join brands b on b.id = p.brand_id
    where p.kind = 'tire' and p.active = 1 and p.stock <= ${LOW_STOCK_THRESHOLD}
    order by p.stock asc, soldQty desc, p.sku asc
  `);

  const storageSummary = db.get<{
    active: number;
    ready: number;
    value: number;
    renewing: number;
    total: number;
  }>(sql`
    select
      sum(case when status = 'active' then 1 else 0 end) as active,
      sum(case when status = 'ready_for_swap' then 1 else 0 end) as ready,
      coalesce(sum(case when status in ('active', 'ready_for_swap') then price_cents else 0 end), 0) as value,
      sum(case when status in ('active', 'ready_for_swap') and auto_renew = 1 then 1 else 0 end) as renewing,
      sum(case when status in ('active', 'ready_for_swap') then 1 else 0 end) as total
    from storage_contracts
  `);

  const recentOrders = db.all<RecentOrderRow>(sql`
    select ${RECENT_ORDER_COLUMNS}
    from orders o
    order by o.placed_at desc
    limit 8
  `);

  const topCustomers = db.all<{ id: number; name: string; orders: number; lifetimeCents: number }>(sql`
    select u.id as id, u.name as name,
           count(o.id) as orders,
           coalesce(sum(o.total_cents), 0) as lifetimeCents
    from users u
    join orders o on o.user_id = u.id and ${EARNED_O}
    where u.role = 'customer'
    group by u.id
    order by lifetimeCents desc
    limit 5
  `);

  const dailyRows = db.all<{ placedAt: number; totalCents: number }>(sql`
    select placed_at as placedAt, total_cents as totalCents
    from orders
    where ${EARNED} and placed_at >= ${thirtyStart} and placed_at < ${dayEnd}
  `);

  const dailyRevenue: { start: number; revenueCents: number; orders: number }[] = [];
  for (let index = 0; index < 30; index += 1) {
    dailyRevenue.push({ start: addDays(thirtyStart, index), revenueCents: 0, orders: 0 });
  }
  for (const row of dailyRows) {
    const bucketStart = startOfDay(row.placedAt);
    const bucket = dailyRevenue.find((entry) => entry.start === bucketStart);
    if (bucket) {
      bucket.revenueCents += row.totalCents;
      bucket.orders += 1;
    }
  }

  const total = storageSummary?.total ?? 0;

  return {
    actor,
    now,
    today: periodTotals(dayStart, dayEnd),
    monthToDate: periodTotals(monthStart, monthEnd),
    lastThirty: periodTotals(thirtyStart, dayEnd),
    previousThirty: periodTotals(sixtyStart, thirtyStart),
    allTime: periodTotals(0, dayEnd),
    monthLabel: formatMonthYear(now),
    openOrders,
    margin,
    lowStock: lowStock.slice(0, 6),
    lowStockCount: lowStock.length,
    appointmentsToday: appointmentRows(
      sql`a.starts_at >= ${dayStart} and a.starts_at < ${dayEnd}`,
      null,
    ),
    appointmentsNext: appointmentRows(
      sql`a.starts_at >= ${dayEnd} and a.status in ('booked', 'confirmed')`,
      5,
    ),
    storageExpiring: storageRows(
      sql`s.status in ('active', 'ready_for_swap') and s.ends_at < ${addDays(dayStart, 75)}`,
    ),
    storage: {
      active: storageSummary?.active ?? 0,
      readyForSwap: storageSummary?.ready ?? 0,
      seasonValueCents: storageSummary?.value ?? 0,
      autoRenewShareBps:
        total > 0 ? Math.round(((storageSummary?.renewing ?? 0) * 10_000) / total) : 0,
    },
    recentOrders,
    topCustomers,
    dailyRevenue,
  };
}

/* ════════════════════════════════════════════════════════════════════════════
   ORDERS
   ══════════════════════════════════════════════════════════════════════════*/

const ORDER_SORT_SQL: Record<OrderSort, string> = {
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
  return Math.round(parsed * 100);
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
    const like = `%${query}%`;
    conditions.push(
      sql`(o.reference like ${like} or o.name like ${like} or o.email like ${like} or o.phone like ${like})`,
    );
  }

  const min = amountToCents(filters.minAmount);
  if (min != null) conditions.push(sql`o.total_cents >= ${min}`);
  const max = amountToCents(filters.maxAmount);
  if (max != null) conditions.push(sql`o.total_cents <= ${max}`);

  const where = every(conditions);

  const summary = db.get<{ total: number; revenue: number; discount: number }>(sql`
    select count(*) as total,
           coalesce(sum(o.total_cents), 0) as revenue,
           coalesce(sum(o.discount_total_cents), 0) as discount
    from orders o
    where ${where}
  `);

  const total = summary?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / ORDERS_PER_PAGE));
  const page = Math.min(Math.max(1, filters.page), pageCount);

  const rows = db.all<RecentOrderRow>(sql`
    select ${RECENT_ORDER_COLUMNS}
    from orders o
    where ${where}
    order by ${sql.raw(ORDER_SORT_SQL[filters.sort])}, o.id desc
    limit ${ORDERS_PER_PAGE} offset ${(page - 1) * ORDERS_PER_PAGE}
  `);

  const statusCounts = db.all<{ status: string; count: number }>(sql`
    select status as status, count(*) as count from orders group by status
  `);

  return {
    actor,
    rows,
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

export type OrderDetail = {
  actor: AdminActor;
  now: number;
  order: {
    id: number;
    reference: string;
    status: string;
    fulfilment: string;
    name: string;
    email: string;
    phone: string | null;
    userId: number | null;
    notes: string | null;
    subtotalCents: number;
    discountTotalCents: number;
    ecoFeeCents: number;
    installationCents: number;
    taxCents: number;
    totalCents: number;
    paymentMethod: string | null;
    paymentLast4: string | null;
    placedAt: number;
    paidAt: number | null;
    fulfilledAt: number | null;
    cancelledAt: number | null;
    syncState: string;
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
  customer: {
    id: number;
    name: string;
    email: string;
    phone: string | null;
    city: string | null;
    accountType: string;
    notes: string | null;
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
 * Not role-guarded, and deliberately not exported as an endpoint: it is a
 * plain helper called by `getOrderDetail` and `advanceOrderStatus`, both of
 * which have already established the caller is owner or staff.
 *
 * Returns null when the table is not there — an older database file predates
 * the Kaissa tables, and a missing table must read as "no Kaissa order", not
 * as a crashed order page.
 */
export function kaissaOrderFor(orderId: number): KaissaOrderView | null {
  let row: KaissaOrderRowShape | undefined;
  try {
    row = db.get<KaissaOrderRowShape>(sql`
      select k.external_order_id as externalOrderId, k.state as state,
             k.kaissa_order_number as orderNumber, k.kaissa_status as kaissaStatus,
             k.attempts as attempts, k.next_attempt_at as nextAttemptAt,
             k.last_error_code as lastErrorCode, k.last_http_status as lastHttpStatus,
             k.last_request_id as lastRequestId, k.last_user_message as lastUserMessage,
             k.idempotent_replay as idempotentReplay, k.status_checked_at as statusCheckedAt,
             k.created_at as createdAt, k.updated_at as updatedAt,
             k.exceptions as exceptionsJson,
             p.reference as paymentReference, p.state as paymentState,
             p.amount_cents as paymentAmountCents, p.expires_at as paymentExpiresAt
      from kaissa_orders k
      left join payments p on p.id = k.payment_id
      where k.order_id = ${orderId}
    `);
  } catch {
    return null;
  }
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
    idempotentReplay: Boolean(row.idempotentReplay),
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

  const order = db.get<OrderDetail["order"] & { vehicleId: number | null; addressId: number | null }>(sql`
    select o.id as id, o.reference as reference, o.status as status, o.fulfilment as fulfilment,
           o.name as name, o.email as email, o.phone as phone, o.user_id as userId,
           o.notes as notes, o.subtotal_cents as subtotalCents,
           o.discount_total_cents as discountTotalCents, o.eco_fee_cents as ecoFeeCents,
           o.installation_cents as installationCents, o.tax_cents as taxCents,
           o.total_cents as totalCents, o.payment_method as paymentMethod,
           o.payment_last4 as paymentLast4, o.placed_at as placedAt, o.paid_at as paidAt,
           o.fulfilled_at as fulfilledAt, o.cancelled_at as cancelledAt,
           o.sync_state as syncState, o.vehicle_id as vehicleId, o.address_id as addressId
    from orders o
    where o.id = ${id}
  `);

  if (!order) return null;

  const lines = db.all<OrderLineRow>(sql`
    select l.id as id, l.sku as sku, l.name as name, l.kind as kind, l.category as category,
           l.brand_slug as brandSlug, l.size_code as sizeCode, l.load_index as loadIndex,
           l.speed_rating as speedRating, l.qty as qty, l.unit_price_cents as unitPriceCents,
           l.line_subtotal_cents as lineSubtotalCents, l.line_discount_cents as lineDiscountCents,
           l.line_total_cents as lineTotalCents, l.unit_cost_cents as unitCostCents
    from order_lines l
    where l.order_id = ${id}
    order by l.kind desc, l.id asc
  `);

  const discounts = db.all<OrderDetail["discounts"][number]>(sql`
    select d.id as id, d.promotion_id as promotionId, d.code as code, d.label as label,
           d.amount_cents as amountCents, d.scope as scope, d.sku as sku
    from order_discounts d
    where d.order_id = ${id}
    order by d.id asc
  `);

  const customer =
    order.userId == null
      ? null
      : (db.get<OrderDetail["customer"]>(sql`
          select u.id as id, u.name as name, u.email as email, u.phone as phone,
                 u.city as city, u.account_type as accountType, u.notes as notes,
                 (select count(*) from orders o2 where o2.user_id = u.id and o2.status not in ('cancelled','refunded')) as orderCount,
                 (select coalesce(sum(o2.total_cents), 0) from orders o2 where o2.user_id = u.id and o2.status not in ('cancelled','refunded')) as lifetimeCents
          from users u where u.id = ${order.userId}
        `) ?? null);

  const vehicle =
    order.vehicleId == null
      ? null
      : (db.get<OrderDetail["vehicle"]>(sql`
          select id as id, year as year, make as make, model as model, trim as trim,
                 plate as plate, size_code as sizeCode
          from vehicles where id = ${order.vehicleId}
        `) ?? null);

  const address =
    order.addressId == null
      ? null
      : (db.get<OrderDetail["address"]>(sql`
          select line1 as line1, line2 as line2, city as city, province as province,
                 postal_code as postalCode
          from addresses where id = ${order.addressId}
        `) ?? null);

  const history = db.all<OrderDetail["history"][number]>(sql`
    select id as id, summary as summary, actor_email as actorEmail, actor_role as actorRole,
           occurred_at as occurredAt, before as before, after as after
    from audit_log
    where entity = 'order' and entity_id = ${id}
    order by occurred_at desc, id desc
  `);

  const cost = actor.isOwner
    ? (() => {
        const costCents = lines.reduce(
          (total, line) => total + (line.unitCostCents ?? 0) * line.qty,
          0,
        );
        const goods = lines
          .filter((line) => line.unitCostCents != null)
          .reduce((total, line) => total + line.lineTotalCents, 0);
        return {
          costCents,
          marginCents: goods - costCents,
          marginBps: goods > 0 ? Math.round(((goods - costCents) * 10_000) / goods) : 0,
        };
      })()
    : null;

  return {
    actor,
    now: nowMs(),
    order,
    // Landed cost never leaves the server for a staff session.
    lines: actor.isOwner ? lines : lines.map((line) => ({ ...line, unitCostCents: null })),
    discounts,
    customer,
    vehicle,
    address,
    appointments: appointmentRows(sql`a.order_id = ${id}`, null),
    storage: storageRows(sql`s.order_id = ${id}`),
    history,
    cost,
    kaissa: kaissaOrderFor(id),
  };
}

/* ════════════════════════════════════════════════════════════════════════════
   CUSTOMERS — "the orders, who ordered it, and how many times"
   ══════════════════════════════════════════════════════════════════════════*/

const CUSTOMER_SORT_SQL: Record<CustomerSort, string> = {
  orders: "orderCount desc, lifetimeCents desc",
  value: "lifetimeCents desc, orderCount desc",
  aov: "averageCents desc, lifetimeCents desc",
  recent: "lastOrderAt desc",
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
  orderCount: number;
  lifetimeCents: number;
  discountCents: number;
  averageCents: number;
  firstOrderAt: number | null;
  lastOrderAt: number | null;
  vehicleCount: number;
  storageCount: number;
};

export type CustomerListResult = {
  actor: AdminActor;
  now: number;
  rows: CustomerRow[];
  repeatCount: number;
  totals: { customers: number; orders: number; lifetimeCents: number };
  guests: { orders: number; revenueCents: number };
};

export async function listCustomers(
  sort: CustomerSort,
  query: string,
): Promise<CustomerListResult> {
  const actor = await adminActor();

  const conditions: SQL[] = [sql`u.role = 'customer'`];
  const trimmed = query.trim();
  if (trimmed !== "") {
    const like = `%${trimmed}%`;
    conditions.push(
      sql`(u.name like ${like} or u.email like ${like} or u.phone like ${like} or u.city like ${like})`,
    );
  }

  const rows = db.all<CustomerRow>(sql`
    select u.id as id, u.name as name, u.email as email, u.phone as phone, u.city as city,
           u.account_type as accountType, u.created_at as createdAt,
           count(o.id) as orderCount,
           coalesce(sum(o.total_cents), 0) as lifetimeCents,
           coalesce(sum(o.discount_total_cents), 0) as discountCents,
           case when count(o.id) = 0 then 0 else sum(o.total_cents) / count(o.id) end as averageCents,
           min(o.placed_at) as firstOrderAt,
           max(o.placed_at) as lastOrderAt,
           (select count(*) from vehicles v where v.user_id = u.id) as vehicleCount,
           (select count(*) from storage_contracts s where s.user_id = u.id
              and s.status in ('awaiting_dropoff', 'active', 'ready_for_swap')) as storageCount
    from users u
    left join orders o on o.user_id = u.id and ${EARNED_O}
    where ${every(conditions)}
    group by u.id
    order by ${sql.raw(CUSTOMER_SORT_SQL[sort])}
  `);

  const guests = db.get<{ orders: number; revenueCents: number }>(sql`
    select count(*) as orders, coalesce(sum(total_cents), 0) as revenueCents
    from orders where user_id is null and ${EARNED}
  `);

  return {
    actor,
    now: nowMs(),
    rows: rows.map((row) => ({
      ...row,
      averageCents: averageCents(row.lifetimeCents, row.orderCount),
    })),
    repeatCount: rows.filter((row) => row.orderCount >= 2).length,
    totals: {
      customers: rows.length,
      orders: rows.reduce((total, row) => total + row.orderCount, 0),
      lifetimeCents: rows.reduce((total, row) => total + row.lifetimeCents, 0),
    },
    guests: guests ?? { orders: 0, revenueCents: 0 },
  };
}

export type CustomerDetail = {
  actor: AdminActor;
  now: number;
  customer: CustomerRow & { notes: string | null; marketingOptIn: boolean; role: string };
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
};

export async function getCustomerDetail(id: number): Promise<CustomerDetail | null> {
  const actor = await adminActor();

  const customer = db.get<
    CustomerRow & { notes: string | null; marketingOptIn: number; role: string }
  >(sql`
    select u.id as id, u.name as name, u.email as email, u.phone as phone, u.city as city,
           u.account_type as accountType, u.created_at as createdAt, u.notes as notes,
           u.marketing_opt_in as marketingOptIn, u.role as role,
           count(o.id) as orderCount,
           coalesce(sum(o.total_cents), 0) as lifetimeCents,
           coalesce(sum(o.discount_total_cents), 0) as discountCents,
           0 as averageCents,
           min(o.placed_at) as firstOrderAt,
           max(o.placed_at) as lastOrderAt,
           (select count(*) from vehicles v where v.user_id = u.id) as vehicleCount,
           (select count(*) from storage_contracts s where s.user_id = u.id
              and s.status in ('awaiting_dropoff', 'active', 'ready_for_swap')) as storageCount
    from users u
    left join orders o on o.user_id = u.id and ${EARNED_O}
    where u.id = ${id}
    group by u.id
  `);

  if (!customer) return null;

  const orders = db.all<RecentOrderRow>(sql`
    select ${RECENT_ORDER_COLUMNS}
    from orders o
    where o.user_id = ${id}
    order by o.placed_at desc
  `);

  const cancelled = db.get<{ orders: number; valueCents: number }>(sql`
    select count(*) as orders, coalesce(sum(total_cents), 0) as valueCents
    from orders where user_id = ${id} and status in ('cancelled', 'refunded')
  `);

  const vehicles = db
    .all<Omit<CustomerDetail["vehicles"][number], "isDefault"> & { isDefault: number }>(sql`
      select id as id, year as year, make as make, model as model, trim as trim,
             plate as plate, nickname as nickname, size_code as sizeCode, is_default as isDefault
      from vehicles where user_id = ${id} order by is_default desc, year desc
    `)
    .map((row) => ({ ...row, isDefault: boolOf(row.isDefault) }));

  const addresses = db.all<CustomerDetail["addresses"][number]>(sql`
    select id as id, label as label, line1 as line1, line2 as line2, city as city,
           province as province, postal_code as postalCode
    from addresses where user_id = ${id} order by is_default desc, id asc
  `);

  const redemptions = db.all<CustomerDetail["redemptions"][number]>(sql`
    select r.id as id, r.code as code, r.amount_cents as amountCents,
           r.redeemed_at as redeemedAt, p.id as promotionId, p.name as promotionName,
           p.type as promotionType, o.id as orderId, o.reference as orderReference
    from promotion_redemptions r
    join promotions p on p.id = r.promotion_id
    left join orders o on o.id = r.order_id
    where r.user_id = ${id}
    order by r.redeemed_at desc
  `);

  const categories = db.all<{ category: string; qty: number; revenueCents: number }>(sql`
    select l.category as category, sum(l.qty) as qty, sum(l.line_total_cents) as revenueCents
    from order_lines l
    join orders o on o.id = l.order_id
    where o.user_id = ${id} and ${EARNED_O}
    group by l.category
    order by revenueCents desc
  `);

  // Average gap between orders — the number that says whether a customer is on
  // a seasonal rhythm or bought once and vanished.
  const cadenceDays =
    customer.orderCount >= 2 && customer.firstOrderAt != null && customer.lastOrderAt != null
      ? Math.round(
          (customer.lastOrderAt - customer.firstOrderAt) /
            86_400_000 /
            (customer.orderCount - 1),
        )
      : null;

  return {
    actor,
    now: nowMs(),
    customer: {
      ...customer,
      marketingOptIn: boolOf(customer.marketingOptIn),
      averageCents: averageCents(customer.lifetimeCents, customer.orderCount),
    },
    orders,
    cancelled: cancelled ?? { orders: 0, valueCents: 0 },
    vehicles,
    addresses,
    storage: storageRows(sql`s.user_id = ${id}`),
    appointments: appointmentRows(sql`a.user_id = ${id}`, null),
    redemptions,
    categories,
    cadenceDays,
  };
}

/* ════════════════════════════════════════════════════════════════════════════
   PRODUCTS
   ══════════════════════════════════════════════════════════════════════════*/

const PRODUCT_SORT_SQL: Record<ProductSort, string> = {
  sku: "p.sku asc",
  name: "p.name asc, p.size_code asc",
  price: "p.price_cents desc",
  stock: "p.stock asc, soldQty desc",
  sold: "soldQty desc",
  revenue: "soldCents desc",
  margin: "marginBps desc",
};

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
  if (filters.stock === "low") {
    conditions.push(sql`p.kind = 'tire' and p.stock <= ${LOW_STOCK_THRESHOLD}`);
  }
  if (filters.stock === "out") conditions.push(sql`p.kind = 'tire' and p.stock = 0`);

  const query = filters.query.trim();
  if (query !== "") {
    const like = `%${query}%`;
    conditions.push(
      sql`(p.sku like ${like} or p.name like ${like} or p.size_code like ${like} or p.line like ${like})`,
    );
  }

  const where = every(conditions);

  const summary = db.get<{ total: number }>(sql`
    select count(*) as total from products p
    left join brands b on b.id = p.brand_id
    where ${where}
  `);

  const total = summary?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / PRODUCTS_PER_PAGE));
  const page = Math.min(Math.max(1, filters.page), pageCount);

  const rows = db.all<Omit<ProductRow, "active" | "featured"> & { active: number; featured: number }>(sql`
    select p.id as id, p.sku as sku, p.name as name, p.kind as kind, p.category as category,
           p.unit as unit, p.size_code as sizeCode, p.load_index as loadIndex,
           p.speed_rating as speedRating, p.price_cents as priceCents,
           p.compare_at_cents as compareAtCents, p.cost_cents as costCents,
           case when p.cost_cents is null or p.price_cents = 0 then null
                else ((p.price_cents - p.cost_cents) * 10000) / p.price_cents end as marginBps,
           p.stock as stock, p.active as active, p.featured as featured,
           b.name as brandName, b.slug as brandSlug,
           coalesce(sold.qty, 0) as soldQty, coalesce(sold.rev, 0) as soldCents
    from products p
    left join brands b on b.id = p.brand_id
    left join (
      select l.product_id as pid, sum(l.qty) as qty, sum(l.line_total_cents) as rev
      from order_lines l join orders o on o.id = l.order_id
      where ${EARNED_O}
      group by l.product_id
    ) sold on sold.pid = p.id
    where ${where}
    order by ${sql.raw(PRODUCT_SORT_SQL[sort])}, p.sku asc
    limit ${PRODUCTS_PER_PAGE} offset ${(page - 1) * PRODUCTS_PER_PAGE}
  `);

  const categories = db.all<{ category: string; kind: string; count: number }>(sql`
    select category as category, kind as kind, count(*) as count
    from products group by category, kind order by kind desc, category asc
  `);

  const brands = db.all<{ slug: string; name: string; count: number }>(sql`
    select b.slug as slug, b.name as name, count(p.id) as count
    from brands b left join products p on p.brand_id = b.id
    group by b.id order by b.sort_order asc, b.name asc
  `);

  const stockCounts = db.get<{ low: number; out: number; value: number }>(sql`
    select sum(case when stock <= ${LOW_STOCK_THRESHOLD} then 1 else 0 end) as low,
           sum(case when stock = 0 then 1 else 0 end) as out,
           coalesce(sum(stock * coalesce(cost_cents, 0)), 0) as value
    from products where kind = 'tire' and active = 1
  `);

  return {
    actor,
    rows: rows.map((row) => ({
      ...row,
      active: boolOf(row.active),
      featured: boolOf(row.featured),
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

export type ProductDetail = {
  actor: AdminActor;
  now: number;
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

  const row = db.get<
    Omit<ProductRow, "active" | "featured"> & {
      active: number;
      featured: number;
      slug: string;
      line: string | null;
      blurb: string | null;
      features: string | null;
      treadPattern: string | null;
      width: number | null;
      aspect: number | null;
      rim: number | null;
      severeSnow: number;
      mudSnow: number;
      runFlat: number;
      utqgTreadwear: number | null;
      utqgTraction: string | null;
      utqgTemperature: string | null;
      warrantyKm: number | null;
    }
  >(sql`
    select p.id as id, p.sku as sku, p.slug as slug, p.name as name, p.kind as kind,
           p.category as category, p.unit as unit, p.line as line, p.blurb as blurb,
           p.features as features, p.size_code as sizeCode, p.load_index as loadIndex,
           p.speed_rating as speedRating, p.price_cents as priceCents,
           p.compare_at_cents as compareAtCents, p.cost_cents as costCents,
           case when p.cost_cents is null or p.price_cents = 0 then null
                else ((p.price_cents - p.cost_cents) * 10000) / p.price_cents end as marginBps,
           p.stock as stock, p.active as active, p.featured as featured,
           p.tread_pattern as treadPattern, p.width as width, p.aspect as aspect, p.rim as rim,
           p.severe_snow as severeSnow, p.mud_snow as mudSnow, p.run_flat as runFlat,
           p.utqg_treadwear as utqgTreadwear, p.utqg_traction as utqgTraction,
           p.utqg_temperature as utqgTemperature, p.warranty_km as warrantyKm,
           b.name as brandName, b.slug as brandSlug,
           coalesce((select sum(l.qty) from order_lines l join orders o on o.id = l.order_id
                     where l.product_id = p.id and ${EARNED_O}), 0) as soldQty,
           coalesce((select sum(l.line_total_cents) from order_lines l join orders o on o.id = l.order_id
                     where l.product_id = p.id and ${EARNED_O}), 0) as soldCents
    from products p
    left join brands b on b.id = p.brand_id
    where p.sku = ${sku}
  `);

  if (!row) return null;

  const movements = db.all<ProductDetail["movements"][number]>(sql`
    select id as id, delta as delta, reason as reason, balance_after as balanceAfter,
           reference as reference, note as note, occurred_at as occurredAt, order_id as orderId
    from inventory_movements
    where product_id = ${row.id}
    order by occurred_at desc, id desc
    limit 20
  `);

  const orders = db.all<ProductDetail["orders"][number]>(sql`
    select o.id as id, o.reference as reference, o.placed_at as placedAt, o.name as name,
           l.qty as qty, l.line_total_cents as lineTotalCents
    from order_lines l
    join orders o on o.id = l.order_id
    where l.product_id = ${row.id}
    order by o.placed_at desc
    limit 12
  `);

  const salesRows = db.all<{ placedAt: number; qty: number; cents: number }>(sql`
    select o.placed_at as placedAt, l.qty as qty, l.line_total_cents as cents
    from order_lines l join orders o on o.id = l.order_id
    where l.product_id = ${row.id} and ${EARNED_O}
  `);

  const monthly = monthBuckets(nowMs(), 12).map((bucket) => ({ ...bucket, qty: 0, revenueCents: 0 }));
  for (const sale of salesRows) {
    const bucketStart = startOfMonth(sale.placedAt);
    const bucket = monthly.find((entry) => entry.start === bucketStart);
    if (bucket) {
      bucket.qty += sale.qty;
      bucket.revenueCents += sale.cents;
    }
  }

  const promotionMatches = db.all<{ id: number; name: string; type: string; status: string; scope: string; value: string | null }>(sql`
    select distinct p.id as id, p.name as name, p.type as type, p.status as status,
           r.scope as scope, r.selector_value as value
    from promotion_rules r
    join promotions p on p.id = r.promotion_id
    where r.rule_type = 'target'
      and (
        (r.scope = 'product' and r.selector_value = ${row.sku})
        or (r.scope = 'brand' and r.selector_value = ${row.brandSlug})
        or (r.scope = 'category' and r.selector_value = ${row.category})
        or (r.scope = 'kind' and r.selector_value = ${row.kind})
      )
    order by p.priority asc
  `);

  const fitment =
    row.sizeCode == null
      ? []
      : db.all<ProductDetail["fitment"][number]>(sql`
          select distinct v.year as year, v.make as make, v.model as model, v.trim as trim
          from fitment_sizes f
          join fitment_vehicles v on v.id = f.vehicle_id
          where f.size_code = ${row.sizeCode}
          order by v.make asc, v.model asc, v.year desc
          limit 12
        `);

  return {
    actor,
    now: nowMs(),
    product: {
      ...row,
      active: boolOf(row.active),
      featured: boolOf(row.featured),
      severeSnow: boolOf(row.severeSnow),
      mudSnow: boolOf(row.mudSnow),
      runFlat: boolOf(row.runFlat),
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
  /** Revenue on the orders this promotion appeared on — the other half of the trade. */
  attributedRevenueCents: number;
};

type PromotionStatRow = {
  promotionId: number;
  redemptions: number;
  customers: number;
  givenAway: number;
  lastAt: number | null;
};

function promotionStats(): Map<number, PromotionStatRow> {
  const rows = db.all<PromotionStatRow>(sql`
    select promotion_id as promotionId,
           count(*) as redemptions,
           count(distinct user_id) as customers,
           coalesce(sum(amount_cents), 0) as givenAway,
           max(redeemed_at) as lastAt
    from promotion_redemptions
    group by promotion_id
  `);
  return new Map(rows.map((row) => [row.promotionId, row]));
}

function attributedRevenue(): Map<number, number> {
  const rows = db.all<{ promotionId: number; revenue: number }>(sql`
    select d.promotion_id as promotionId, coalesce(sum(o.total_cents), 0) as revenue
    from (select distinct order_id, promotion_id from order_discounts where promotion_id is not null) d
    join orders o on o.id = d.order_id
    where ${EARNED_O}
    group by d.promotion_id
  `);
  return new Map(rows.map((row) => [row.promotionId, row.revenue]));
}

function couponsByPromotion(): Map<number, Coupon[]> {
  const rows = db.select().from(coupons).all();
  const map = new Map<number, Coupon[]>();
  for (const row of rows) {
    const list = map.get(row.promotionId) ?? [];
    list.push(row);
    map.set(row.promotionId, list);
  }
  return map;
}

function rulesByPromotion(): Map<number, PromotionRule[]> {
  const rows = db.select().from(promotionRules).all();
  const map = new Map<number, PromotionRule[]>();
  for (const row of rows) {
    const list = map.get(row.promotionId) ?? [];
    list.push(row);
    map.set(row.promotionId, list);
  }
  return map;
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

  const all = db.select().from(promotions).orderBy(promotions.priority, promotions.id).all();
  const rules = rulesByPromotion();
  const couponMap = couponsByPromotion();
  const stats = promotionStats();
  const revenue = attributedRevenue();
  const lookup = describeLookup();

  const rows: PromotionSummary[] = all.map((promotion) => {
    const promotionCoupons = couponMap.get(promotion.id) ?? [];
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
    rows,
    totals: {
      redemptions: rows.reduce((total, row) => total + row.redemptions, 0),
      givenAwayCents: rows.reduce((total, row) => total + row.givenAwayCents, 0),
      live: rows.filter((row) => row.window === "live").length,
    },
    lookup,
  };
}

/** Brand and product names keyed by the id a rule stores, for readable sentences. */
export function describeLookup(): {
  brandNames: Record<string, string>;
  productNames: Record<string, string>;
} {
  const brandRows = db.all<{ slug: string; name: string }>(
    sql`select slug as slug, name as name from brands`,
  );
  const productRows = db.all<{ sku: string; name: string }>(
    sql`select sku as sku, name as name from products`,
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

/** Owner only — this is the editor. */
export async function getPromotionEditor(id: number | null): Promise<PromotionEditorData | null> {
  const actor = await ownerActor();
  const now = nowMs();
  const lookup = describeLookup();
  const catalogue = simulatorCatalogue();

  if (id == null) {
    return {
      actor,
      now,
      promotion: null,
      draft: emptyDraft(),
      window: null,
      stats: { redemptions: 0, customers: 0, givenAwayCents: 0, attributedRevenueCents: 0 },
      redemptions: [],
      monthly: monthBuckets(now, 12).map((bucket) => ({
        ...bucket,
        givenAwayCents: 0,
        redemptions: 0,
      })),
      lookup,
      catalogue,
    };
  }

  const promotion = db.select().from(promotions).where(eq(promotions.id, id)).get() ?? null;
  if (!promotion) return null;

  const rules = db
    .select()
    .from(promotionRules)
    .where(eq(promotionRules.promotionId, id))
    .all();

  const promotionCoupons = db.select().from(coupons).where(eq(coupons.promotionId, id)).all();

  const first = promotionCoupons[0];
  const stat = promotionStats().get(id);

  const redemptions = db.all<PromotionEditorData["redemptions"][number]>(sql`
    select r.id as id, r.code as code, r.amount_cents as amountCents,
           r.redeemed_at as redeemedAt, u.id as customerId, u.name as customerName,
           o.id as orderId, o.reference as orderReference
    from promotion_redemptions r
    left join users u on u.id = r.user_id
    left join orders o on o.id = r.order_id
    where r.promotion_id = ${id}
    order by r.redeemed_at desc
  `);

  const monthly = monthBuckets(now, 12).map((bucket) => ({
    ...bucket,
    givenAwayCents: 0,
    redemptions: 0,
  }));
  for (const redemption of redemptions) {
    const bucketStart = startOfMonth(redemption.redeemedAt);
    const bucket = monthly.find((entry) => entry.start === bucketStart);
    if (bucket) {
      bucket.givenAwayCents += redemption.amountCents;
      bucket.redemptions += 1;
    }
  }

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
      attributedRevenueCents: attributedRevenue().get(id) ?? 0,
    },
    redemptions,
    monthly,
    lookup,
    catalogue,
  };
}

/* ════════════════════════════════════════════════════════════════════════════
   SIMULATOR CATALOGUE
   ══════════════════════════════════════════════════════════════════════════*/

export function simulatorCatalogue(): SimulatorCatalogue {
  const products = db.all<SimulatorCatalogue["products"][number]>(sql`
    select p.sku as sku, p.name as name, p.kind as kind, p.category as category,
           p.size_code as sizeCode, p.price_cents as priceCents, b.name as brandName
    from products p
    left join brands b on b.id = p.brand_id
    where p.active = 1
    order by p.kind desc, p.category asc, p.name asc, p.size_code asc
  `);

  const customers = db.all<SimulatorCatalogue["customers"][number]>(sql`
    select u.id as id, u.name as name, u.account_type as accountType,
           (select count(*) from orders o where o.user_id = u.id and ${EARNED_O}) as orderCount
    from users u
    where u.role = 'customer'
    order by u.name asc
  `);

  const codes = db
    .all<{ code: string }>(sql`select code as code from coupons where active = 1 order by code`)
    .map((row) => row.code);

  return { products, customers, codes };
}

/* ════════════════════════════════════════════════════════════════════════════
   STORAGE AND APPOINTMENTS
   ══════════════════════════════════════════════════════════════════════════*/

export type StorageListResult = {
  actor: AdminActor;
  now: number;
  rows: StorageRow[];
  counts: { status: string; count: number }[];
  occupancy: { block: string; contracts: number }[];
  seasonValueCents: number;
  autoRenewShareBps: number;
  expiringSoon: number;
};

export async function listStorage(filters: StorageFilters): Promise<StorageListResult> {
  const actor = await adminActor();
  const now = nowMs();
  const conditions: SQL[] = [];

  if (filters.status !== "all") conditions.push(sql`s.status = ${filters.status}`);
  if (filters.season !== "all") conditions.push(sql`s.season = ${filters.season}`);

  const query = filters.query.trim();
  if (query !== "") {
    const like = `%${query}%`;
    conditions.push(sql`(s.reference like ${like} or s.bay like ${like} or u.name like ${like})`);
  }

  const rows = storageRows(every(conditions));

  const counts = db.all<{ status: string; count: number }>(sql`
    select status as status, count(*) as count from storage_contracts group by status
  `);

  const occupancy = db.all<{ block: string; contracts: number }>(sql`
    select substr(bay, 1, 1) as block, count(*) as contracts
    from storage_contracts
    where status in ('active', 'ready_for_swap', 'awaiting_dropoff')
    group by block order by block asc
  `);

  const live = rows.filter(
    (row) => row.status === "active" || row.status === "ready_for_swap",
  );

  const summary = db.get<{ value: number; renewing: number; total: number }>(sql`
    select coalesce(sum(price_cents), 0) as value,
           sum(case when auto_renew = 1 then 1 else 0 end) as renewing,
           count(*) as total
    from storage_contracts where status in ('active', 'ready_for_swap')
  `);

  const total = summary?.total ?? 0;

  return {
    actor,
    now,
    rows,
    counts,
    occupancy,
    seasonValueCents: summary?.value ?? 0,
    autoRenewShareBps: total > 0 ? Math.round(((summary?.renewing ?? 0) * 10_000) / total) : 0,
    expiringSoon: live.filter((row) => row.endsAt < addDays(startOfDay(now), 75)).length,
  };
}

export type AppointmentListResult = {
  actor: AdminActor;
  now: number;
  rows: UpcomingAppointment[];
  counts: { status: string; count: number }[];
  bayLoad: { bay: number; upcoming: number }[];
  nextSevenDays: number;
};

export async function listAppointments(
  filters: AppointmentFilters,
): Promise<AppointmentListResult> {
  const actor = await adminActor();
  const now = nowMs();
  const dayStart = startOfDay(now);
  const conditions: SQL[] = [];

  if (filters.window === "upcoming") conditions.push(sql`a.starts_at >= ${dayStart}`);
  if (filters.window === "past") conditions.push(sql`a.starts_at < ${dayStart}`);
  if (filters.type !== "all") conditions.push(sql`a.type = ${filters.type}`);
  if (filters.status !== "all") conditions.push(sql`a.status = ${filters.status}`);

  const rows = appointmentRows(every(conditions), null);
  if (filters.window === "past") rows.reverse();

  const counts = db.all<{ status: string; count: number }>(sql`
    select status as status, count(*) as count from appointments group by status
  `);

  const bayLoad = db.all<{ bay: number; upcoming: number }>(sql`
    select bay as bay, count(*) as upcoming
    from appointments
    where starts_at >= ${dayStart} and status in ('booked', 'confirmed', 'in_service')
    group by bay order by bay asc
  `);

  const nextSeven = db.get<{ count: number }>(sql`
    select count(*) as count from appointments
    where starts_at >= ${dayStart} and starts_at < ${addDays(dayStart, 7)}
      and status in ('booked', 'confirmed', 'in_service')
  `);

  return { actor, now, rows, counts, bayLoad, nextSevenDays: nextSeven?.count ?? 0 };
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

export type ReportsData = {
  actor: AdminActor;
  now: number;
  monthly: {
    start: number;
    label: string;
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
  taxNote: string;
};

export async function getReports(months = 12): Promise<ReportsData> {
  const actor = await adminActor();
  const now = nowMs();
  const buckets = monthBuckets(now, months);
  const windowStart = buckets[0].start;
  const windowEnd = startOfNextMonth(now);

  const orderRows = db.all<{
    id: number;
    placedAt: number;
    totalCents: number;
    discountCents: number;
  }>(sql`
    select id as id, placed_at as placedAt, total_cents as totalCents,
           discount_total_cents as discountCents
    from orders
    where ${EARNED} and placed_at >= ${windowStart} and placed_at < ${windowEnd}
  `);

  const marginRows = actor.isOwner
    ? db.all<{ placedAt: number; revenue: number; cost: number }>(sql`
        select o.placed_at as placedAt,
               sum(l.line_total_cents) as revenue,
               sum(l.unit_cost_cents * l.qty) as cost
        from order_lines l join orders o on o.id = l.order_id
        where ${EARNED_O} and l.unit_cost_cents is not null
          and o.placed_at >= ${windowStart} and o.placed_at < ${windowEnd}
        group by o.id
      `)
    : [];

  const monthly = buckets.map((bucket) => ({
    ...bucket,
    revenueCents: 0,
    discountCents: 0,
    orders: 0,
    marginCents: actor.isOwner ? 0 : null,
  }));

  for (const order of orderRows) {
    const bucket = monthly.find((entry) => entry.start === startOfMonth(order.placedAt));
    if (!bucket) continue;
    bucket.revenueCents += order.totalCents;
    bucket.discountCents += order.discountCents;
    bucket.orders += 1;
  }
  for (const row of marginRows) {
    const bucket = monthly.find((entry) => entry.start === startOfMonth(row.placedAt));
    if (bucket && bucket.marginCents != null) {
      bucket.marginCents += row.revenue - row.cost;
    }
  }

  const topSkuRows = db.all<{
    sku: string;
    name: string;
    category: string;
    qty: number;
    revenueCents: number;
    marginCents: number | null;
  }>(sql`
    select l.sku as sku, max(l.name) as name, max(l.category) as category,
           sum(l.qty) as qty, sum(l.line_total_cents) as revenueCents,
           case when count(l.unit_cost_cents) = 0 then null
                else sum(l.line_total_cents) - sum(coalesce(l.unit_cost_cents, 0) * l.qty) end as marginCents
    from order_lines l join orders o on o.id = l.order_id
    where ${EARNED_O} and o.placed_at >= ${windowStart}
    group by l.sku
    order by revenueCents desc
    limit 12
  `);

  const byCategory = db.all<{ category: string; kind: string; qty: number; revenueCents: number }>(sql`
    select l.category as category, l.kind as kind, sum(l.qty) as qty,
           sum(l.line_total_cents) as revenueCents
    from order_lines l join orders o on o.id = l.order_id
    where ${EARNED_O} and o.placed_at >= ${windowStart}
    group by l.category, l.kind
    order by revenueCents desc
  `);

  const byBrand = db.all<{ brand: string; qty: number; revenueCents: number }>(sql`
    select coalesce(b.name, 'Service') as brand, sum(l.qty) as qty,
           sum(l.line_total_cents) as revenueCents
    from order_lines l
    join orders o on o.id = l.order_id
    left join brands b on b.slug = l.brand_slug
    where ${EARNED_O} and o.placed_at >= ${windowStart}
    group by brand
    order by revenueCents desc
  `);

  const attributed = attributedRevenue();
  const discountByPromotion = db
    .all<{ promotionId: number | null; name: string; type: string; orders: number; givenAwayCents: number }>(sql`
      select d.promotion_id as promotionId,
             coalesce(max(p.name), max(d.label)) as name,
             coalesce(max(p.type), 'manual') as type,
             count(distinct d.order_id) as orders,
             sum(d.amount_cents) as givenAwayCents
      from order_discounts d
      join orders o on o.id = d.order_id
      left join promotions p on p.id = d.promotion_id
      where ${EARNED_O}
      group by d.promotion_id
      order by givenAwayCents desc
    `)
    .map((row) => ({
      ...row,
      attributedRevenueCents:
        row.promotionId == null ? 0 : (attributed.get(row.promotionId) ?? 0),
    }));

  const contracts = db.all<{ endsAt: number; autoRenew: number; priceCents: number }>(sql`
    select ends_at as endsAt, auto_renew as autoRenew, price_cents as priceCents
    from storage_contracts
    where status in ('active', 'ready_for_swap', 'awaiting_dropoff')
  `);

  const renewalBuckets = monthBuckets(addMonths(now, 8), 12).map((bucket) => ({
    ...bucket,
    expiring: 0,
    autoRenewing: 0,
    valueCents: 0,
  }));
  for (const contract of contracts) {
    const bucket = renewalBuckets.find((entry) => entry.start === startOfMonth(contract.endsAt));
    if (!bucket) continue;
    bucket.expiring += 1;
    bucket.valueCents += contract.priceCents;
    if (boolOf(contract.autoRenew)) bucket.autoRenewing += 1;
  }

  const fulfilmentSplit = db.all<{ fulfilment: string; orders: number; revenueCents: number }>(sql`
    select fulfilment as fulfilment, count(*) as orders, sum(total_cents) as revenueCents
    from orders where ${EARNED} and placed_at >= ${windowStart}
    group by fulfilment order by revenueCents desc
  `);

  const repeat = db.get<{
    firstOrders: number;
    repeatOrders: number;
    firstCents: number;
    repeatCents: number;
  }>(sql`
    select
      sum(case when prior = 0 then 1 else 0 end) as firstOrders,
      sum(case when prior > 0 then 1 else 0 end) as repeatOrders,
      coalesce(sum(case when prior = 0 then total_cents else 0 end), 0) as firstCents,
      coalesce(sum(case when prior > 0 then total_cents else 0 end), 0) as repeatCents
    from (
      select o.total_cents as total_cents,
             (select count(*) from orders p
               where p.user_id = o.user_id and p.user_id is not null
                 and p.placed_at < o.placed_at and p.status not in ('cancelled','refunded')) as prior
      from orders o
      where ${EARNED_O} and o.placed_at >= ${windowStart}
    )
  `);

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
    storageRenewals: renewalBuckets,
    fulfilmentSplit,
    repeatSplit: repeat ?? {
      firstOrders: 0,
      repeatOrders: 0,
      firstCents: 0,
      repeatCents: 0,
    },
    taxNote: `Revenue figures are order totals including HST at ${(HST_RATE * 100).toFixed(0)}%. Cancelled and refunded orders are excluded throughout.`,
  };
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
