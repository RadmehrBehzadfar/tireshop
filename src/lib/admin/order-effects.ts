import "server-only";

import { and, asc, eq, inArray, sql } from "drizzle-orm";

import {
  appointments,
  inventoryMovements,
  orderLines,
  orders,
  products,
  rows,
  storageContracts,
  type Db,
  type Tx,
} from "@/db";
import { reverseRedemptions } from "@/lib/promotions/repository";

import type { KaissaOrderView } from "./queries";

/**
 * The parts of an order change that more than one caller makes: what a
 * cancellation releases, and how tires go back on the shelf.
 *
 * Deliberately NOT a "use server" module. Every export of one of those is a
 * public endpoint taking whatever arguments a caller posts, and "restock these
 * lines" or "cancel this order's bookings" must only ever run inside a
 * transaction an authorised action opened. The actions in ./money-actions and
 * ./order-actions are the doors; these are the rooms behind them.
 */

/**
 * A refusal decided inside a transaction. Throwing it rolls the whole change
 * back (a refund whose restock is refused must not stand on its own); the
 * action catches it and shows `message`, which is written for the counter.
 */
export class OrderRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrderRefusal";
  }
}

/** Postgres unique violation, optionally on one named constraint, through drizzle's wrapper or not. */
export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  const layers: unknown[] = [error, (error as { cause?: unknown } | null)?.cause];
  for (const layer of layers) {
    if (layer == null || typeof layer !== "object") continue;
    const record = layer as { code?: unknown; constraint?: unknown; constraint_name?: unknown; message?: unknown };
    if (record.code !== "23505") continue;
    if (constraint == null) return true;
    const named = record.constraint ?? record.constraint_name;
    if (named === constraint) return true;
    if (typeof record.message === "string" && record.message.includes(constraint)) return true;
  }
  return false;
}

/**
 * Dollars typed at the counter, as integer cents. Strict on purpose: at most
 * two decimals and no exponent, so "12.345" or "1e3" is refused rather than
 * rounded into an amount nobody typed. A comma is accepted only as a
 * thousands separator in its proper place ("1,250.00"); "12,50" — a decimal
 * comma — is refused, not read as $1,250.00. Null for anything else.
 */
export function parseDollarsStrict(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim().replace(/^\$/, "");
  const match = /^(\d{1,3}(?:,\d{3})+|\d{1,7})(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) return null;
  const whole = match[1].replace(/,/g, "");
  if (whole.length > 7) return null;
  const cents = Number(whole) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? cents : null;
}

/* ────────────────────────────────────────────────────────────────────────────
   Who owns an order's status
   ──────────────────────────────────────────────────────────────────────────*/

/** The code a pay-in-store reservation's Kaissa row carries: held on purpose, never sent. */
export const PAY_IN_STORE_HOLD = "PAY_IN_STORE";

/**
 * Whether Kaissa owns this order's status (spec section 1: the website cannot
 * change the status of an order Kaissa holds).
 *
 * A kaissa_orders row usually means Kaissa has the order, or is about to. One
 * kind never reaches it: a pay-in-store reservation in Kaissa mode is written
 * as a `pending` row that order-sync holds and never sends (its payment
 * readiness is "pay in store" for as long as the order's method is), and the
 * shop writes the sale up at the till. Kaissa has never seen that order, so
 * the website owns it: staff book it in, mark it paid, cancel it here.
 *
 * Pass the row from kaissaOrderFor (which throws when it cannot read — the
 * caller must not catch that into "not Kaissa's", P-056) and the order's
 * payment_method, read in the same transaction.
 */
export function kaissaOwnsOrder(
  kaissa: Pick<KaissaOrderView, "state" | "lastErrorCode"> | null,
  paymentMethod: string | null,
): boolean {
  if (kaissa == null) return false;
  const heldReservation =
    kaissa.state === "pending" && (kaissa.lastErrorCode === PAY_IN_STORE_HOLD || paymentMethod === "pay_in_store");
  return !heldReservation;
}

/* ────────────────────────────────────────────────────────────────────────────
   Locking
   ──────────────────────────────────────────────────────────────────────────*/

export type LockedOrder = {
  id: number;
  reference: string;
  status: string;
  paymentStatus: string;
  totalCents: number;
  refundedCents: number;
  fulfilment: string;
  userId: number | null;
  paymentMethod: string | null;
};

/**
 * The order row, held FOR UPDATE until `tx` ends. Every money and status
 * path locks the order first and anything it owns second — the same order the
 * payments module uses (order, then payment) — so two of them on one order
 * queue instead of deadlocking, and the second decides from what the first
 * committed.
 */
export async function lockOrder(tx: Tx, orderId: number): Promise<LockedOrder | null> {
  const [order] = await tx
    .select({
      id: orders.id,
      reference: orders.reference,
      status: orders.status,
      paymentStatus: orders.paymentStatus,
      totalCents: orders.totalCents,
      refundedCents: orders.refundedCents,
      fulfilment: orders.fulfilment,
      userId: orders.userId,
      paymentMethod: orders.paymentMethod,
    })
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1)
    .for("update");
  return order ?? null;
}

/* ────────────────────────────────────────────────────────────────────────────
   Lock order
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Locks, FOR UPDATE and in product id order, every product this order's sale
 * took off the shelf.
 *
 * Checkout takes its locks in one order — products (the stock decrement),
 * then the bay (the appointment insert), then promotions (the coupon use) —
 * so every cancel takes them in the same order. A cancel that released the
 * bay and the coupon first and restocked last could hold the bay a checkout
 * is waiting for while waiting for the product that checkout holds: a
 * deadlock between the two most common writes in the shop. Taking the
 * products first, before anything else is touched, makes the restock that
 * follows reuse locks already held. An order that moved no stock (a Kaissa
 * order, services only) locks nothing here.
 */
export async function lockOrderProducts(tx: Tx, orderId: number): Promise<void> {
  const sold = await tx
    .select({ productId: inventoryMovements.productId })
    .from(inventoryMovements)
    .where(and(eq(inventoryMovements.orderId, orderId), eq(inventoryMovements.reason, "sale")));
  const ids = [...new Set(sold.map((row) => row.productId))].sort((a, b) => a - b);
  if (ids.length === 0) return;
  await tx
    .select({ id: products.id })
    .from(products)
    .where(inArray(products.id, ids))
    .orderBy(asc(products.id))
    .for("update");
}

/* ────────────────────────────────────────────────────────────────────────────
   What a cancellation releases (P-037)
   ──────────────────────────────────────────────────────────────────────────*/

export type CancelEffects = {
  /** References of the bookings whose slots were given back. */
  appointments: string[];
  /** Rack codes freed by storage contracts that never received a set. */
  bays: string[];
  /** Coupon and promotion uses handed back. */
  redemptions: number;
};

/**
 * Everything a cancelled order was holding, released in the caller's
 * transaction:
 *   - booked or confirmed appointments are cancelled, which frees the slot
 *     (the bay/slot unique index ignores cancelled rows);
 *   - storage contracts still `awaiting_dropoff` are cancelled, which frees
 *     the rack position. A contract already holding a set is left alone: the
 *     tires are physically on the shelf and someone has to hand them back;
 *   - promotion redemptions are reversed, so the coupon use and the cap are
 *     given back (reverseRedemptions is idempotent).
 *
 * For every cancel path: the admin cancel, and the Kaissa and checkout
 * failure paths (order-sync's failLocalOrder and applyLocalStatus →
 * cancelled), which should call this in the same transaction as the status
 * change. Locks the order row first, like every other writer.
 */
export async function cancelOrderSideEffects(tx: Tx, orderId: number, now: number = Date.now()): Promise<CancelEffects> {
  await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, orderId)).limit(1).for("update");
  // Products before bookings and promotions, whatever the caller does next (see lockOrderProducts).
  await lockOrderProducts(tx, orderId);

  const freed = await tx
    .update(appointments)
    .set({ status: "cancelled", updatedAt: now })
    .where(and(eq(appointments.orderId, orderId), inArray(appointments.status, ["booked", "confirmed"])))
    .returning({ reference: appointments.reference });

  const released = await tx
    .update(storageContracts)
    .set({ status: "cancelled", updatedAt: now })
    .where(and(eq(storageContracts.orderId, orderId), eq(storageContracts.status, "awaiting_dropoff")))
    .returning({ bay: storageContracts.bay });

  const redemptions = await reverseRedemptions(tx, orderId, new Date(now));

  return {
    appointments: freed.map((row) => row.reference),
    bays: released.map((row) => row.bay),
    redemptions,
  };
}

/* ────────────────────────────────────────────────────────────────────────────
   Restocking (P-034, P-038)
   ──────────────────────────────────────────────────────────────────────────*/

export type RestockableLine = {
  lineId: number;
  productId: number;
  sku: string;
  name: string;
  qty: number;
  /** Units of this line that may still go back on the shelf. */
  restockable: number;
};

type LedgerRow = { productId: number; sold: number; returned: number };

/**
 * How much of each tire line can still go back on the shelf: what the ledger
 * says left the shelf for this order (`sale` movements) less what has already
 * come back (`return` movements), shared across the order's lines for that
 * product in line order and never more than a line sold.
 *
 * A line with no sale movement behind it — a Kaissa-mode order, whose stock is
 * the shop system's, or a service — has nothing to restock. That is the rule
 * that stops a refund minting phantom tires: stock only comes back where the
 * ledger shows it went out.
 */
export async function restockableLines(executor: Tx | Db, orderId: number): Promise<RestockableLine[]> {
  const lines = await executor
    .select({
      lineId: orderLines.id,
      productId: orderLines.productId,
      sku: orderLines.sku,
      name: orderLines.name,
      kind: orderLines.kind,
      qty: orderLines.qty,
    })
    .from(orderLines)
    .where(eq(orderLines.orderId, orderId))
    .orderBy(asc(orderLines.id));

  const ledger = rows<LedgerRow>(
    await executor.execute(sql`
      select m.product_id as "productId",
             coalesce(sum(-m.delta) filter (where m.reason = 'sale'), 0)::int as "sold",
             coalesce(sum(m.delta) filter (where m.reason = 'return'), 0)::int as "returned"
      from inventory_movements m
      where m.order_id = ${orderId}
      group by m.product_id
    `),
  );
  const remaining = new Map<number, number>(
    ledger.map((row) => [Number(row.productId), Math.max(Number(row.sold) - Number(row.returned), 0)]),
  );

  const result: RestockableLine[] = [];
  for (const line of lines) {
    if (line.kind !== "tire" || line.productId == null) continue;
    const left = remaining.get(line.productId) ?? 0;
    const restockable = Math.min(left, line.qty);
    remaining.set(line.productId, left - restockable);
    result.push({
      lineId: line.lineId,
      productId: line.productId,
      sku: line.sku,
      name: line.name,
      qty: line.qty,
      restockable,
    });
  }
  return result;
}

/**
 * Whether this order's tires may already be on the customer's car: an install
 * order that was finished, or started (the order moved to in service, or its
 * appointment was checked in or completed). A fitted tire is a used tire and
 * never goes back on sale, so restockOrderLines refuses these outright —
 * whatever a form says. A set that genuinely came back unmounted from the
 * ramp is put back with a stock adjustment on the product, which records who
 * and why, not through the order.
 */
export async function tiresMayBeFitted(executor: Tx | Db, orderId: number): Promise<boolean> {
  const [order] = await executor
    .select({ fulfilment: orders.fulfilment, status: orders.status, fulfilledAt: orders.fulfilledAt })
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1);
  if (!order || order.fulfilment !== "install") return false;
  if (order.fulfilledAt != null || order.status === "fulfilled" || order.status === "in_service") return true;
  const [started] = await executor
    .select({ id: appointments.id })
    .from(appointments)
    .where(and(eq(appointments.orderId, orderId), inArray(appointments.status, ["in_service", "completed"])))
    .limit(1);
  if (started) return true;
  /* An order that was on the ramp and has since been cancelled or refunded no
     longer says so in its status. Every website status move is audited with
     the status it moved to (JSON.stringify, so the text is exact), so the
     history still knows. */
  const history = rows<{ id: number }>(
    await executor.execute(sql`
      select h.id as "id" from audit_log h
      where h.entity = 'order' and h.entity_id = ${orderId}
        and (h.after like ${'%"status":"in_service"%'} or h.after like ${'%"status":"fulfilled"%'})
      limit 1
    `),
  );
  return history.length > 0;
}

export type RestockRequest = { lineId: number; qty: number };

export type RestockResult = {
  units: number;
  movements: { sku: string; qty: number; balanceAfter: number }[];
};

/**
 * Put tires from an order back on the shelf, inside the caller's transaction.
 *
 *   - The order row is locked first, so two restocks of one order queue and
 *     the second sees the first's `return` movements: a double submit cannot
 *     restock a set twice.
 *   - Each request is capped by `restockableLines`: only tire lines, only
 *     what the ledger shows was sold for this order, minus what came back.
 *     Asking for more is an OrderRefusal, which rolls back the caller's whole
 *     change — a refund is not half-recorded because its restock was refused.
 *   - Stock moves with a relative write (`stock = stock + n … returning`), so
 *     a sale or another restock of the same SKU landing between the read and
 *     the write is never overwritten, and the movement's balance_after is the
 *     balance the write produced, not one computed from a stale read.
 *
 * An install order whose job was started or finished is refused outright
 * (tiresMayBeFitted). Otherwise whether a tire came back is the person's
 * call — the forms ask, and the audit row records who said so — and this
 * function makes sure the answer can never exceed what left the shelf.
 */
export async function restockOrderLines(
  tx: Tx,
  input: {
    orderId: number;
    reference: string;
    requests: readonly RestockRequest[];
    userId: number | null;
    note: string;
    now: number;
  },
): Promise<RestockResult> {
  if (input.requests.some((request) => !Number.isSafeInteger(request.qty) || request.qty < 0)) {
    throw new OrderRefusal("A restock quantity has to be a whole number of tires.");
  }
  const wanted = input.requests.filter((request) => request.qty > 0);
  if (wanted.length === 0) return { units: 0, movements: [] };

  await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, input.orderId)).limit(1).for("update");

  if (await tiresMayBeFitted(tx, input.orderId)) {
    throw new OrderRefusal(
      "These tires were booked for fitting and the job was started or finished, so they may be on the car: fitted tires do not go back on sale. If a set truly came back unmounted, adjust the stock on the product page.",
    );
  }

  const available = await restockableLines(tx, input.orderId);
  const byLine = new Map(available.map((line) => [line.lineId, line]));

  // A line named twice (a replayed field) counts once in total, never twice against its cap.
  const perLine = new Map<number, number>();
  for (const request of wanted) perLine.set(request.lineId, (perLine.get(request.lineId) ?? 0) + request.qty);

  const perProduct = new Map<number, { sku: string; qty: number; unitCostCents: number | null }>();
  for (const [lineId, qty] of perLine) {
    const request = { lineId, qty };
    const line = byLine.get(request.lineId);
    if (!line) {
      throw new OrderRefusal(
        "One of the lines to restock is not a tire sold from stock on this order, so it cannot go back on the shelf.",
      );
    }
    if (request.qty > line.restockable) {
      throw new OrderRefusal(
        line.restockable === 0
          ? `${line.sku} has nothing left to restock on this order: the ledger shows none sold from stock, or it is already back.`
          : `Only ${line.restockable} of ${line.sku} can go back on the shelf from this order.`,
      );
    }
    const entry = perProduct.get(line.productId) ?? { sku: line.sku, qty: 0, unitCostCents: null };
    entry.qty += request.qty;
    perProduct.set(line.productId, entry);
  }

  // The cost each unit left the shelf at, for the movement row.
  const costs = await tx
    .select({ productId: orderLines.productId, unitCostCents: orderLines.unitCostCents })
    .from(orderLines)
    .where(eq(orderLines.orderId, input.orderId));
  for (const row of costs) {
    const entry = row.productId == null ? undefined : perProduct.get(row.productId);
    if (entry && entry.unitCostCents == null) entry.unitCostCents = row.unitCostCents;
  }

  const movements: RestockResult["movements"] = [];
  // Product id order, so two restocks touching the same SKUs lock them in the same order.
  for (const [productId, entry] of [...perProduct].sort((a, b) => a[0] - b[0])) {
    const [moved] = await tx
      .update(products)
      .set({ stock: sql`${products.stock} + ${entry.qty}`, updatedAt: input.now })
      .where(eq(products.id, productId))
      .returning({ stock: products.stock });
    if (!moved) {
      throw new OrderRefusal(`${entry.sku} is no longer in the catalogue, so it cannot be restocked here.`);
    }
    await tx.insert(inventoryMovements).values({
      productId,
      sku: entry.sku,
      delta: entry.qty,
      reason: "return",
      balanceAfter: moved.stock,
      orderId: input.orderId,
      reference: input.reference,
      userId: input.userId,
      unitCostCents: entry.unitCostCents,
      note: input.note.slice(0, 300),
      occurredAt: input.now,
      createdAt: input.now,
      updatedAt: input.now,
    });
    movements.push({ sku: entry.sku, qty: entry.qty, balanceAfter: moved.stock });
  }

  return { units: movements.reduce((total, movement) => total + movement.qty, 0), movements };
}

/** `restock:<lineId>` fields of a submitted form, as requests. Anything malformed is dropped. */
export function readRestockRequests(formData: FormData): RestockRequest[] {
  const requests: RestockRequest[] = [];
  for (const [key, value] of formData.entries()) {
    if (!key.startsWith("restock:") || typeof value !== "string") continue;
    const lineId = Number(key.slice("restock:".length));
    const qty = value.trim() === "" ? 0 : Number(value);
    if (!Number.isSafeInteger(lineId) || lineId <= 0) continue;
    if (!Number.isSafeInteger(qty) || qty < 0 || qty > 999) {
      requests.push({ lineId, qty: -1 });
      continue;
    }
    requests.push({ lineId, qty });
  }
  return requests;
}
