import type { Metadata } from "next";
import Link from "next/link";

import { formatDay } from "@/components/auth/format";
import { SHOP_HREF } from "@/components/auth/routes";
import { OrderStatusChip } from "@/components/auth/StatusChip";
import { Card, Chip, Rule } from "@/components/ui";
import { db, orderLines, orders, schema } from "@/db";
import { requireUser } from "@/lib/auth/session";
import { isKaissaEnabled } from "@/lib/kaissa/config";
import { kaissaStatusLabel } from "@/lib/kaissa/status";
import { formatCents } from "@/lib/money";
import { and, desc, eq, inArray } from "drizzle-orm";

export const metadata: Metadata = {
  title: "Orders",
  robots: { index: false, follow: false },
};

const FILTERS = [
  { key: "all", label: "All", statuses: null },
  {
    key: "open",
    label: "In progress",
    statuses: ["pending", "paid", "scheduled", "in_service"],
  },
  { key: "fulfilled", label: "Fulfilled", statuses: ["fulfilled"] },
  { key: "closed", label: "Cancelled", statuses: ["cancelled", "refunded"] },
] as const;

type FilterKey = (typeof FILTERS)[number]["key"];

function resolveFilter(value: string | undefined): (typeof FILTERS)[number] {
  return FILTERS.find((filter) => filter.key === value) ?? FILTERS[0];
}

const FULFILMENT_LABEL: Record<string, string> = {
  install: "Installed here",
  pickup: "Pickup",
  ship: "Shipped",
  storage: "Into storage",
};

export default async function OrdersPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string | string[] }>;
}) {
  const user = await requireUser();
  const params = await searchParams;
  const rawStatus = Array.isArray(params.status) ? params.status[0] : params.status;
  const filter = resolveFilter(rawStatus);

  // The user id is part of the WHERE clause, not a check applied to rows that
  // came back. There is no query on this page that can return another
  // customer's order.
  const scope = filter.statuses
    ? and(eq(orders.userId, user.id), inArray(orders.status, [...filter.statuses]))
    : eq(orders.userId, user.id);

  const rows = await db
    .select({
      id: orders.id,
      reference: orders.reference,
      status: orders.status,
      fulfilment: orders.fulfilment,
      placedAt: orders.placedAt,
      totalCents: orders.totalCents,
    })
    .from(orders)
    .where(scope)
    .orderBy(desc(orders.placedAt));

  const lines = rows.length
    ? await db
        .select({
          orderId: orderLines.orderId,
          name: orderLines.name,
          kind: orderLines.kind,
          qty: orderLines.qty,
        })
        .from(orderLines)
        .where(
          inArray(
            orderLines.orderId,
            rows.map((row) => row.id),
          ),
        )
    : [];

  /* The shop's own number and status, where an order reached Kaissa. This is
     the last status read; the order's own page refreshes it on open, because
     a list of twenty would be twenty calls against a 120-a-minute budget. */
  const kaissaRows =
    isKaissaEnabled() && rows.length
      ? await db
          .select({
            orderId: schema.kaissaOrders.orderId,
            orderNumber: schema.kaissaOrders.kaissaOrderNumber,
            status: schema.kaissaOrders.kaissaStatus,
          })
          .from(schema.kaissaOrders)
          .where(
            inArray(
              schema.kaissaOrders.orderId,
              rows.map((row) => row.id),
            ),
          )
      : [];
  const kaissaByOrder = new Map(kaissaRows.map((row) => [row.orderId, row]));

  // One headline per order. A tire is what the order is about; a service line
  // is what was done to it, so the first tire wins and a service line only
  // fills in when the order has no tires at all.
  const summaries = new Map<
    number,
    { headline: string; units: number; hasTire: boolean }
  >();
  for (const line of lines) {
    const current =
      summaries.get(line.orderId) ?? { headline: "", units: 0, hasTire: false };
    current.units += line.qty;
    if (line.kind === "tire" && !current.hasTire) {
      current.headline = line.name;
      current.hasTire = true;
    } else if (!current.headline) {
      current.headline = line.name;
    }
    summaries.set(line.orderId, current);
  }

  return (
    <div className="flex flex-col gap-s-6">
      <header className="flex flex-col gap-s-3">
        <span className="font-mono text-mono-label uppercase text-steel">
          Account
        </span>
        <h1 className="text-heading text-chrome">Orders</h1>
        <Rule kind="accent" />
        <p className="text-small text-steel">
          Every order on this account, newest first. Totals include HST. The
          Ontario tire recycling fee is charged in store.
        </p>
      </header>

      <nav aria-label="Filter orders" className="flex flex-wrap gap-s-2">
        {FILTERS.map((entry) => (
          <FilterLink
            key={entry.key}
            entry={entry}
            active={entry.key === filter.key}
          />
        ))}
      </nav>

      {rows.length === 0 ? (
        <Card padding="s-6" className="flex flex-col gap-s-3">
          <h2 className="text-subhead normal-case text-chrome">
            Nothing here yet
          </h2>
          <p className="text-body text-steel">
            {filter.key === "all"
              ? "You have not placed an order with us."
              : "No orders match that filter."}{" "}
            <Link
              href={SHOP_HREF}
              className="text-chrome underline decoration-edge underline-offset-4 hover:decoration-torch"
            >
              Search tires by vehicle
            </Link>
            .
          </p>
        </Card>
      ) : (
        <Card padding="none">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] border-collapse text-left">
              <thead>
                <tr className="border-b border-edge">
                  <Th>Reference</Th>
                  <Th>Placed</Th>
                  <Th>What</Th>
                  <Th>Fulfilment</Th>
                  <Th>Status</Th>
                  <Th align="right">Total</Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((order) => {
                  const summary = summaries.get(order.id);
                  const kaissa = kaissaByOrder.get(order.id);
                  const shopStatus = kaissa?.status ? kaissaStatusLabel(kaissa.status) : null;
                  return (
                    <tr
                      key={order.id}
                      className="border-b border-edge last:border-b-0 hover:bg-panel-2"
                    >
                      <td className="px-s-5 py-s-4 align-middle">
                        <Link
                          href={`/account/orders/${order.id}`}
                          className="font-mono text-mono-spec text-chrome underline decoration-edge underline-offset-4 hover:decoration-torch"
                        >
                          {order.reference}
                        </Link>
                        {kaissa?.orderNumber ? (
                          <span className="mt-s-1 block font-mono text-[12px] leading-[16px] text-steel">
                            {kaissa.orderNumber}
                          </span>
                        ) : null}
                      </td>
                      <td className="px-s-5 py-s-4 align-middle font-mono text-[13px] leading-[18px] text-steel">
                        {formatDay(order.placedAt)}
                      </td>
                      <td className="px-s-5 py-s-4 align-middle">
                        <span className="block max-w-[280px] truncate text-small text-chrome">
                          {summary?.headline ?? "—"}
                        </span>
                        <span className="text-small text-steel">
                          {summary ? `${summary.units} items` : ""}
                        </span>
                      </td>
                      <td className="px-s-5 py-s-4 align-middle text-small text-steel">
                        {FULFILMENT_LABEL[order.fulfilment] ?? order.fulfilment}
                      </td>
                      <td className="px-s-5 py-s-4 align-middle">
                        <OrderStatusChip status={order.status} />
                        {shopStatus ? (
                          <span className="mt-s-1 block font-mono text-[12px] leading-[16px] text-steel">
                            {shopStatus.label} at the shop
                          </span>
                        ) : null}
                      </td>
                      <td className="px-s-5 py-s-4 text-right align-middle font-mono text-mono-spec text-chrome">
                        {formatCents(order.totalCents)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}

function FilterLink({
  entry,
  active,
}: {
  entry: { key: FilterKey; label: string };
  active: boolean;
}) {
  return (
    <Link
      href={entry.key === "all" ? "/account/orders" : `/account/orders?status=${entry.key}`}
      aria-current={active ? "true" : undefined}
      className="inline-flex"
    >
      <Chip active={active}>{entry.label}</Chip>
    </Link>
  );
}

function Th({
  children,
  align = "left",
}: {
  children: React.ReactNode;
  align?: "left" | "right";
}) {
  return (
    <th
      scope="col"
      className={`px-s-5 py-s-3 font-mono text-mono-label uppercase text-steel ${
        align === "right" ? "text-right" : "text-left"
      }`}
    >
      {children}
    </th>
  );
}
