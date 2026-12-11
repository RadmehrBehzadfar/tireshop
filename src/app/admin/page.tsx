import Link from "next/link";

import { ChartFrame, Sparkline } from "@/components/admin/charts";
import { PageHeader, Section } from "@/components/admin/Shell";
import { Delta, StatGrid, StatTile, formatBps } from "@/components/admin/Stat";
import {
  AppointmentStatusPill,
  OrderStatusPill,
  StorageStatusPill,
} from "@/components/admin/StatusPill";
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
import { getDashboard, LOW_STOCK_THRESHOLD } from "@/lib/admin/queries";
import { APPOINTMENT_TYPE_LABELS, ORDER_STATUS_LABELS, formatStoredCents } from "@/lib/admin/status";
import { formatClock, formatDay, formatDayGap, formatDayMedium } from "@/lib/admin/time";
import { requireRole } from "@/lib/auth/session";

export default async function AdminDashboardPage() {
  // The query layer checks again. Neither check leans on the other, or on the layout.
  await requireRole("owner", "staff");

  const data = await getDashboard();

  const openOrderCount = data.openOrders.reduce((total, row) => total + row.count, 0);
  const openOrderValue = data.openOrders.reduce((total, row) => total + row.valueCents, 0);
  const swapsDue = data.storage.swapsDue;

  return (
    <>
      <PageHeader
        eyebrow="Dashboard"
        title="The shop, right now"
        description={`${formatDayMedium(data.now)} · Markham. Revenue is money taken — paid orders, HST included, less refunds, dated by when they were paid. Reservations still to be paid at the counter are not revenue until they are.`}
      />

      <StatGrid columns={4}>
        <StatTile
          label="Today"
          value={formatStoredCents(data.today.revenueCents)}
          hint={
            data.today.orders === 0
              ? "Nothing rung through yet."
              : `${data.today.orders} ${data.today.orders === 1 ? "order" : "orders"}`
          }
        />
        <StatTile
          label={`${data.monthLabel} to date`}
          value={formatStoredCents(data.monthToDate.revenueCents)}
          hint={`${data.monthToDate.orders} orders · ${formatStoredCents(data.monthToDate.averageOrderCents)} average`}
          accent
        />
        <StatTile
          label="Average order · 30 days"
          value={formatStoredCents(data.lastThirty.averageOrderCents)}
          hint={
            <Delta
              current={data.lastThirty.revenueCents}
              previous={data.previousThirty.revenueCents}
              label="the 30 before"
            />
          }
        />
        <StatTile
          label="Discount cost · 30 days"
          value={formatStoredCents(data.lastThirty.discountCents)}
          hint={`${formatBps(data.lastThirty.discountShareBps)} of list price written`}
        />
      </StatGrid>

      <StatGrid columns={4} className="mt-s-4">
        <StatTile
          label="Open orders"
          value={String(openOrderCount)}
          hint={`${formatStoredCents(openOrderValue)} not yet fulfilled · ${
            data.awaitingPayment.orders
          } awaiting payment (${formatStoredCents(data.awaitingPayment.valueCents)})`}
        />
        <StatTile
          label="Bays today"
          value={String(data.appointmentsToday.length)}
          hint={
            data.appointmentsToday.length === 0
              ? "Nothing booked in today."
              : `Next: ${formatClock(data.appointmentsToday[0].startsAt)}`
          }
        />
        <StatTile
          label="Sets in the rack"
          value={String(data.storage.active + data.storage.readyForSwap)}
          hint={`${formatStoredCents(data.storage.seasonValueCents)} of season fees · ${formatBps(
            data.storage.autoRenewShareBps,
            0,
          )} auto-renew`}
        />
        {data.margin ? (
          <StatTile
            label="Tire margin · 30 days"
            value={formatStoredCents(data.margin.marginCents)}
            hint={`${formatBps(data.margin.marginBps)} on ${formatStoredCents(data.margin.revenueCents)} of tires`}
          />
        ) : (
          <StatTile
            label="Low stock"
            value={String(data.lowStockCount)}
            hint={`Tire SKUs with ${LOW_STOCK_THRESHOLD} or fewer on the shelf`}
          />
        )}
      </StatGrid>

      <Section
        title="Last 30 days"
        description="Money taken each day, net of refunds. Flat stretches are days with no payments, not missing data."
        className="mt-s-6"
      >
        <ChartFrame
          title={`${formatDay(data.dailyRevenue[0].start)} → ${formatDay(data.now)}`}
          note={`${data.lastThirty.orders} orders · ${formatStoredCents(
            data.lastThirty.revenueCents,
          )} · busiest day ${formatStoredCents(
            Math.max(...data.dailyRevenue.map((day) => day.revenueCents)),
          )}`}
        >
          <Sparkline
            values={data.dailyRevenue.map((day) => day.revenueCents)}
            ariaLabel="Daily revenue over the last thirty days"
            tone="steel"
          />
        </ChartFrame>
      </Section>

      <div className="mt-s-6 grid gap-s-5 lg:grid-cols-2">
        <Section title="On the ramps today" className="mt-0">
          <TableFrame>
            <Table minWidth={420}>
              <THead>
                <tr>
                  <TickHead />
                  <TH>Time</TH>
                  <TH>Job</TH>
                  <TH>Customer</TH>
                  <TH align="right">Bay</TH>
                </tr>
              </THead>
              <TBody>
                {data.appointmentsToday.length === 0 ? (
                  <EmptyRow colSpan={5}>No appointments booked for today.</EmptyRow>
                ) : (
                  data.appointmentsToday.map((appointment) => (
                    <TR key={appointment.id}>
                      <Tick />
                      <TD mono>{formatClock(appointment.startsAt)}</TD>
                      <TD>
                        <span className="block text-chrome">
                          {APPOINTMENT_TYPE_LABELS[appointment.type] ?? appointment.type}
                        </span>
                        <span className="mt-s-1 block">
                          <AppointmentStatusPill status={appointment.status} />
                        </span>
                      </TD>
                      <TD>
                        <span className="block">{appointment.customerName ?? "Walk-in"}</span>
                        {appointment.vehicle != null && (
                          <span className="mt-s-1 block text-small text-steel">
                            {appointment.vehicle}
                          </span>
                        )}
                      </TD>
                      <TD align="right" mono>
                        {appointment.bay}
                      </TD>
                    </TR>
                  ))
                )}
              </TBody>
            </Table>
          </TableFrame>
          <p className="mt-s-3 text-small text-steel">
            <Link href="/admin/appointments" className="text-chrome underline-offset-4 hover:text-torch hover:underline">
              The whole bay board
            </Link>
            {data.appointmentsNext.length > 0 && (
              <>
                {" · next up "}
                {formatDayMedium(data.appointmentsNext[0].startsAt)} at{" "}
                {formatClock(data.appointmentsNext[0].startsAt)}
              </>
            )}
          </p>
        </Section>

        <Section
          title="Storage coming due"
          description="Contracts ending inside the next seasonal window."
          className="mt-0"
        >
          <TableFrame>
            <Table minWidth={420}>
              <THead>
                <tr>
                  <TickHead />
                  <TH>Bay</TH>
                  <TH>Customer</TH>
                  <TH>Ends</TH>
                  <TH align="right">State</TH>
                </tr>
              </THead>
              <TBody>
                {data.storageExpiring.length === 0 ? (
                  <EmptyRow colSpan={5}>Nothing due in the next ten weeks.</EmptyRow>
                ) : (
                  data.storageExpiring.slice(0, 6).map((contract) => (
                    <TR key={contract.id}>
                      <Tick />
                      <TD mono>{contract.bay}</TD>
                      <TD>
                        <RowLink href={`/admin/customers/${contract.customerId}`}>
                          {contract.customerName}
                        </RowLink>
                        {contract.vehicle != null && (
                          <span className="mt-s-1 block text-small text-steel">
                            {contract.vehicle}
                          </span>
                        )}
                      </TD>
                      <TD mono>
                        <span className="block">{formatDay(contract.endsAt)}</span>
                        <span className="mt-s-1 block text-steel">
                          {formatDayGap(data.now, contract.endsAt)}
                        </span>
                      </TD>
                      <TD align="right">
                        <StorageStatusPill status={contract.status} />
                      </TD>
                    </TR>
                  ))
                )}
              </TBody>
            </Table>
          </TableFrame>
          <p className="mt-s-3 text-small text-steel">
            {swapsDue > 0
              ? `${swapsDue} ${swapsDue === 1 ? "set is" : "sets are"} already flagged ready to swap. `
              : ""}
            <Link href="/admin/storage" className="text-chrome underline-offset-4 hover:text-torch hover:underline">
              Open the rack
            </Link>
          </p>
        </Section>
      </div>

      <Section
        title="Latest orders"
        description="Newest first, including the ones that did not go through."
      >
        <TableFrame>
          <Table minWidth={760}>
            <THead>
              <tr>
                <TickHead />
                <TH>Reference</TH>
                <TH>Placed</TH>
                <TH>Customer</TH>
                <TH>Status</TH>
                <TH align="right">Items</TH>
                <TH align="right">Discount</TH>
                <TH align="right">Total</TH>
              </tr>
            </THead>
            <TBody>
              {data.recentOrders.map((order) => (
                <TR key={order.id}>
                  <Tick />
                  <TD mono>
                    <RowLink href={`/admin/orders/${order.id}`} mono>
                      {order.reference}
                    </RowLink>
                  </TD>
                  <TD mono muted>
                    {formatDay(order.placedAt)}
                  </TD>
                  <TD>
                    {order.userId == null ? (
                      <>
                        <span className="block">{order.name}</span>
                        <span className="mt-s-1 block text-small text-steel">Guest checkout</span>
                      </>
                    ) : (
                      <RowLink href={`/admin/customers/${order.userId}`}>{order.name}</RowLink>
                    )}
                  </TD>
                  <TD>
                    <OrderStatusPill status={order.status} />
                  </TD>
                  <TD align="right" mono muted>
                    {order.itemQty}
                  </TD>
                  <MoneyTD muted={order.discountCents === 0}>
                    {order.discountCents === 0 ? "—" : `−${formatStoredCents(order.discountCents)}`}
                  </MoneyTD>
                  <MoneyTD>{formatStoredCents(order.totalCents)}</MoneyTD>
                </TR>
              ))}
            </TBody>
          </Table>
        </TableFrame>
        <p className="mt-s-3 text-small text-steel">
          <Link href="/admin/orders" className="text-chrome underline-offset-4 hover:text-torch hover:underline">
            Every order
          </Link>
          {" · "}
          {data.openOrders
            .map(
              (row) =>
                `${row.count} ${
                  ORDER_STATUS_LABELS[row.status as keyof typeof ORDER_STATUS_LABELS] ??
                  row.status
                }`,
            )
            .join(" · ")}
        </p>
      </Section>

      <div className="mt-s-6 grid gap-s-5 lg:grid-cols-2">
        <Section title="Running low" description="One set or fewer on the shelf." className="mt-0">
          <TableFrame>
            <Table minWidth={420}>
              <THead>
                <tr>
                  <TickHead />
                  <TH>SKU</TH>
                  <TH>Size</TH>
                  <TH align="right">On hand</TH>
                  <TH align="right">Sold · 90d</TH>
                </tr>
              </THead>
              <TBody>
                {data.lowStock.length === 0 ? (
                  <EmptyRow colSpan={5}>Every line has more than a set on the shelf.</EmptyRow>
                ) : (
                  data.lowStock.map((row) => (
                    <TR key={row.sku}>
                      <Tick />
                      <TD mono>
                        <RowLink href={`/admin/products/${row.sku}`} mono>
                          {row.sku}
                        </RowLink>
                        <span className="mt-s-1 block font-body text-small text-steel">
                          {row.brandName == null ? row.name : `${row.brandName} · ${row.name}`}
                        </span>
                      </TD>
                      <TD mono muted>
                        {row.sizeCode ?? "—"}
                      </TD>
                      <TD align="right" mono>
                        {row.stock}
                      </TD>
                      <TD align="right" mono muted>
                        {row.soldQty}
                      </TD>
                    </TR>
                  ))
                )}
              </TBody>
            </Table>
          </TableFrame>
          {data.lowStockCount > data.lowStock.length && (
            <p className="mt-s-3 text-small text-steel">
              {data.lowStockCount - data.lowStock.length} more —{" "}
              <Link
                href="/admin/products?stock=low&sort=stock"
                className="text-chrome underline-offset-4 hover:text-torch hover:underline"
              >
                see the whole list
              </Link>
            </p>
          )}
        </Section>

        <Section
          title="Best customers"
          description="By lifetime value. The recurring side of the business lives here."
          className="mt-0"
        >
          <TableFrame>
            <Table minWidth={420}>
              <THead>
                <tr>
                  <TickHead />
                  <TH>Customer</TH>
                  <TH align="right">Orders</TH>
                  <TH align="right">Lifetime</TH>
                </tr>
              </THead>
              <TBody>
                {data.topCustomers.map((customer) => (
                  <TR key={customer.id}>
                    <Tick />
                    <TD>
                      <RowLink href={`/admin/customers/${customer.id}`}>{customer.name}</RowLink>
                    </TD>
                    <TD align="right" mono>
                      {customer.orders}
                    </TD>
                    <MoneyTD>{formatStoredCents(customer.lifetimeCents)}</MoneyTD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </TableFrame>
          <p className="mt-s-3 text-small text-steel">
            <Link
              href="/admin/customers?sort=orders"
              className="text-chrome underline-offset-4 hover:text-torch hover:underline"
            >
              Everyone, ranked by how many times they have been back
            </Link>
          </p>
        </Section>
      </div>
    </>
  );
}
