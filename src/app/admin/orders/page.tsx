import { FilterBar } from "@/components/admin/FilterBar";
import { PageHeader } from "@/components/admin/Shell";
import { StatGrid, StatTile } from "@/components/admin/Stat";
import { OrderStatusPill } from "@/components/admin/StatusPill";
import {
  EmptyRow,
  MoneyTD,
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
  ToggleTH,
} from "@/components/admin/Table";
import { readEnum, readPage, readParam } from "@/components/admin/urls";
import { ORDERS_PER_PAGE, listOrders } from "@/lib/admin/queries";
import {
  formatStoredCents,
  FULFILMENT_LABELS,
  ORDER_STATUS_LABELS,
  PAYMENT_STATUS_LABELS,
} from "@/lib/admin/status";
import { formatDay, formatDayGap, requestNow } from "@/lib/admin/time";
import type { OrderSort } from "@/lib/admin/types";
import { ORDER_STATUSES, type OrderStatus, type PaymentStatus } from "@/db/enums";
import { requireRole } from "@/lib/auth/session";

const PATH = "/admin/orders";
const SORTS: OrderSort[] = ["recent", "oldest", "highest", "lowest"];

export default async function OrdersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // listOrders checks the role again; the page does not rely on it, or on the layout.
  await requireRole("owner", "staff");

  const params = await searchParams;

  const filters = {
    status: readEnum<OrderStatus | "all">(params, "status", [...ORDER_STATUSES, "all"], "all"),
    from: readParam(params, "from"),
    to: readParam(params, "to"),
    query: readParam(params, "q"),
    minAmount: readParam(params, "min"),
    maxAmount: readParam(params, "max"),
    sort: readEnum<OrderSort>(params, "sort", SORTS, "recent"),
    page: readPage(params),
  };

  const result = await listOrders(filters);
  const now = requestNow();

  const linkParams = {
    status: filters.status === "all" ? undefined : filters.status,
    from: filters.from,
    to: filters.to,
    q: filters.query,
    min: filters.minAmount,
    max: filters.maxAmount,
    sort: filters.sort,
  };

  const statusOptions = [
    { value: "all", label: `Any status (${result.statusCounts.reduce((total, row) => total + row.count, 0)})` },
    ...ORDER_STATUSES.map((status) => ({
      value: status,
      label: `${ORDER_STATUS_LABELS[status]} (${
        result.statusCounts.find((row) => row.status === status)?.count ?? 0
      })`,
    })),
  ];

  return (
    <>
      <PageHeader
        eyebrow="Orders"
        title="Every order"
        description="Filter by status, date, customer or value. Every row opens the full priced breakdown, the discounts that landed on it and where the job stands."
      />

      <StatGrid columns={3} className="mb-s-4">
        <StatTile label="Orders matching" value={String(result.total)} />
        <StatTile label="Value matching" value={formatStoredCents(result.matchedRevenueCents)} />
        <StatTile
          label="Discount inside that"
          value={formatStoredCents(result.matchedDiscountCents)}
          hint="Sum of every discount that landed on these orders."
        />
      </StatGrid>

      <FilterBar
        path={PATH}
        values={{
          status: filters.status === "all" ? "all" : filters.status,
          q: filters.query,
          from: filters.from,
          to: filters.to,
          min: filters.minAmount,
          max: filters.maxAmount,
        }}
        extra={{ sort: filters.sort }}
        fields={[
          { kind: "select", name: "status", label: "Status", options: statusOptions, width: "w-[210px]" },
          {
            kind: "text",
            name: "q",
            label: "Reference, name, email",
            placeholder: "BB-7K2M9Q",
            width: "w-[240px]",
          },
          { kind: "date", name: "from", label: "Placed from", width: "w-[170px]" },
          { kind: "date", name: "to", label: "Placed to", width: "w-[170px]" },
          { kind: "number", name: "min", label: "Min total", placeholder: "0.00", width: "w-[130px]" },
          { kind: "number", name: "max", label: "Max total", placeholder: "0.00", width: "w-[130px]" },
        ]}
      />

      <TableFrame>
        <Table minWidth={900}>
          <THead>
            <tr>
              <TickHead />
              <TH>Reference</TH>
              <ToggleTH
                label="Placed"
                descKey="recent"
                ascKey="oldest"
                activeSort={filters.sort}
                path={PATH}
                params={linkParams}
              />
              <TH>Customer</TH>
              <TH>Status</TH>
              <TH>Fulfilment</TH>
              <TH align="right">Tires</TH>
              <TH align="right">Discount</TH>
              <ToggleTH
                label="Total"
                descKey="highest"
                ascKey="lowest"
                activeSort={filters.sort}
                path={PATH}
                params={linkParams}
                align="right"
              />
            </tr>
          </THead>
          <TBody>
            {result.rows.length === 0 ? (
              <EmptyRow colSpan={9}>
                No orders match those filters. Clear them and try a wider range.
              </EmptyRow>
            ) : (
              result.rows.map((order) => (
                <TR key={order.id}>
                  <Tick />
                  <TD mono>
                    <RowLink href={`/admin/orders/${order.id}`} mono>
                      {order.reference}
                    </RowLink>
                  </TD>
                  <TD mono muted>
                    <span className="block text-chrome">{formatDay(order.placedAt)}</span>
                    <span className="mt-s-1 block">{formatDayGap(now, order.placedAt)}</span>
                  </TD>
                  <TD>
                    {order.userId == null ? (
                      <>
                        <span className="block">{order.name}</span>
                        <span className="mt-s-1 block text-small text-steel">Guest checkout</span>
                      </>
                    ) : (
                      <>
                        <RowLink href={`/admin/customers/${order.userId}`}>{order.name}</RowLink>
                        <span className="mt-s-1 block text-small text-steel">{order.email}</span>
                      </>
                    )}
                  </TD>
                  <TD>
                    <OrderStatusPill status={order.status} />
                    <span className="mt-s-1 block font-mono text-[11px] text-steel">
                      {PAYMENT_STATUS_LABELS[order.paymentStatus as PaymentStatus] ??
                        order.paymentStatus}
                    </span>
                  </TD>
                  <TD muted>{FULFILMENT_LABELS[order.fulfilment] ?? order.fulfilment}</TD>
                  <TD align="right" mono muted>
                    {order.tireQty === 0 ? "—" : order.tireQty}
                  </TD>
                  <MoneyTD muted={order.discountCents === 0}>
                    {order.discountCents === 0 ? "—" : `−${formatStoredCents(order.discountCents)}`}
                  </MoneyTD>
                  <MoneyTD>{formatStoredCents(order.totalCents)}</MoneyTD>
                </TR>
              ))
            )}
          </TBody>
        </Table>
      </TableFrame>

      <Pagination
        path={PATH}
        params={linkParams}
        page={result.page}
        pageCount={result.pageCount}
        total={result.total}
        unit={result.total === 1 ? "order" : "orders"}
      />

      <p className="mt-s-3 text-small text-steel">
        {ORDERS_PER_PAGE} to a page. Every order is listed here; the console&rsquo;s revenue figures
        count only orders that have been paid, less refunds.
      </p>
    </>
  );
}
