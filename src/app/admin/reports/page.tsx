import Link from "next/link";

import {
  BarRows,
  ChartFrame,
  ColumnChart,
  Legend,
  SplitBar,
  type SeriesTone,
} from "@/components/admin/charts";
import { Footnote, PageHeader, Section } from "@/components/admin/Shell";
import { StatGrid, StatTile, formatBps } from "@/components/admin/Stat";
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
import { getReports } from "@/lib/admin/queries";
import { FULFILMENT_LABELS, formatStoredCents } from "@/lib/admin/status";
import { formatMonthYear, startOfMonth } from "@/lib/admin/time";
import { PROMOTION_TYPE_LABELS } from "@/lib/admin/describe";
import type { PromotionType } from "@/db/enums";
import { requireRole } from "@/lib/auth/session";

/**
 * Reports.
 *
 * Twelve months of trading, drawn by hand in SVG because no chart library is
 * installed and none is wanted. Every chart carries a real axis with real tick
 * values and every bar carries its number, so nothing here needs a hover to be
 * read — the page is looked at on a counter screen, usually by someone holding
 * a coffee rather than a mouse.
 *
 * Torch marks the current month and nothing else. Where a figure has no honest
 * chart shape — a ratio, a per-promotion cost, a share — it is a table.
 *
 * Cost and margin are owner-only. `getReports` returns `marginCents: null` for
 * a staff session rather than fetching the number and letting the page decide,
 * so the column below is absent from the payload, not merely from the render.
 */

/**
 * Split-bar tones. Torch is deliberately absent: on this page it means "the
 * month we are standing in" and nothing else, and a fourth fulfilment mode is
 * not worth spending the brand's one signal on. Every part is labelled with
 * its own name, value and share underneath, so a repeated tone still reads.
 */
const SPLIT_TONES: SeriesTone[] = ["chrome", "steel", "edge"];

export default async function ReportsPage() {
  // The query layer re-checks this and strips the owner-only figures. The page
  // checks it too: nothing renders before the session is known.
  await requireRole("owner", "staff");

  const data = await getReports();
  const isOwner = data.actor.isOwner;

  const revenueCents = data.monthly.reduce((total, month) => total + month.revenueCents, 0);
  const discountCents = data.monthly.reduce((total, month) => total + month.discountCents, 0);
  const orders = data.monthly.reduce((total, month) => total + month.orders, 0);
  const averageOrderCents = orders > 0 ? Math.round(revenueCents / orders) : 0;
  const marginCents = isOwner
    ? data.monthly.reduce((total, month) => total + (month.marginCents ?? 0), 0)
    : null;

  const currentMonth = startOfMonth(data.now);
  const monthIndex = data.monthly.findIndex((month) => month.start === currentMonth);
  const renewalIndex = data.storageRenewals.findIndex((month) => month.start === currentMonth);

  const monthLabels = data.monthly.map((month) => month.label);
  const busiestMonth = data.monthly.reduce(
    (best, month) => (month.revenueCents > best.revenueCents ? month : best),
    data.monthly[0],
  );

  const repeatCount = data.repeatSplit.repeatOrders;
  const firstCount = data.repeatSplit.firstOrders;
  const repeatOrders = repeatCount + firstCount;
  const repeatShareBps =
    repeatOrders > 0 ? Math.round((repeatCount * 10_000) / repeatOrders) : 0;

  const categoryRevenueCents = data.byCategory.reduce(
    (total, row) => total + row.revenueCents,
    0,
  );
  const brandRevenueCents = data.byBrand.reduce((total, row) => total + row.revenueCents, 0);
  const givenAwayCents = data.discountByPromotion.reduce(
    (total, row) => total + row.givenAwayCents,
    0,
  );
  const renewalsAhead = data.storageRenewals.reduce((total, row) => total + row.expiring, 0);
  const renewalValueCents = data.storageRenewals.reduce(
    (total, row) => total + row.valueCents,
    0,
  );
  const tax = data.tax.reduce(
    (total, month) => ({
      orders: total.orders + month.orders,
      netSalesCents: total.netSalesCents + month.netSalesCents,
      ecoFeeCents: total.ecoFeeCents + month.ecoFeeCents,
      taxCents: total.taxCents + month.taxCents,
      grossCents: total.grossCents + month.grossCents,
      refundedCents: total.refundedCents + month.refundedCents,
    }),
    { orders: 0, netSalesCents: 0, ecoFeeCents: 0, taxCents: 0, grossCents: 0, refundedCents: 0 },
  );

  return (
    <>
      <PageHeader
        eyebrow="Reports"
        title="Twelve months of trading"
        description={`${data.monthly[0].label} to ${
          data.monthly[data.monthly.length - 1].label
        }. ${formatMonthYear(data.now)} is a part month and reads short for that reason, not because trade fell off.`}
      />

      <StatGrid columns={4} className="mb-s-5">
        <StatTile
          label="Revenue · 12 months"
          value={formatStoredCents(revenueCents)}
          hint={`${orders} paid orders · busiest month ${busiestMonth.label} · ${
            data.awaitingPayment.orders
          } awaiting payment (${formatStoredCents(data.awaitingPayment.valueCents)}), not counted`}
          accent
        />
        <StatTile
          label="Average order"
          value={formatStoredCents(averageOrderCents)}
          hint={`${formatBps(repeatShareBps, 0)} of orders came from a returning customer`}
        />
        <StatTile
          label="Discount written"
          value={formatStoredCents(discountCents)}
          hint={`Across ${data.discountByPromotion.length} ${
            data.discountByPromotion.length === 1 ? "promotion" : "promotions"
          } that landed on an order`}
        />
        {isOwner && marginCents != null ? (
          <StatTile
            label="Margin on goods"
            value={formatStoredCents(marginCents)}
            hint="Lines with a landed cost recorded — tires. Labour and storage carry no cost line."
          />
        ) : (
          <StatTile
            label="Renewals ahead"
            value={String(renewalsAhead)}
            hint={`${formatStoredCents(renewalValueCents)} of storage fees inside the next year`}
          />
        )}
      </StatGrid>

      {/* ─────────────────────────────────────────────── revenue over time ── */}

      <Section
        title="Revenue by month"
        description="Money taken, by the month it was paid: order totals including HST, less refunds. Reservations not yet paid are left out until they are. A month with no bar is a month with no payments, not a gap in the data."
      >
        <ChartFrame
          title={`${data.monthly[0].label} → ${data.monthly[data.monthly.length - 1].label}`}
          legend={<Legend items={[{ label: "This month", tone: "torch" }, { label: "Closed months", tone: "steel" }]} />}
          note={`${orders} paid orders over the window · ${formatStoredCents(
            revenueCents,
          )} · best month ${busiestMonth.label} at ${formatStoredCents(busiestMonth.revenueCents)}`}
        >
          <ColumnChart
            labels={monthLabels}
            series={[
              {
                name: "Revenue",
                tone: "steel",
                values: data.monthly.map((month) => month.revenueCents),
              },
            ]}
            format="money"
            highlightIndex={monthIndex === -1 ? undefined : monthIndex}
            ariaLabel="Revenue by month over the last twelve months"
            height={260}
          />
        </ChartFrame>

        {isOwner && (
          <div className="mt-s-4">
            <ChartFrame
              title="Margin on goods by month"
              note="Revenue less landed cost on the lines that carry one. Services have no cost line, so this is the tire trade only — it will always sit well below the revenue bars above."
            >
              <ColumnChart
                labels={monthLabels}
                series={[
                  {
                    name: "Margin",
                    tone: "chrome",
                    values: data.monthly.map((month) => month.marginCents ?? 0),
                  },
                ]}
                format="money"
                highlightIndex={monthIndex === -1 ? undefined : monthIndex}
                ariaLabel="Margin on goods by month over the last twelve months"
                height={220}
              />
            </ChartFrame>
          </div>
        )}

        <TableFrame className="mt-s-4">
          <Table minWidth={760}>
            <THead>
              <tr>
                <TickHead />
                <TH>Month</TH>
                <TH align="right">Orders</TH>
                <TH align="right">Revenue</TH>
                <TH align="right">Average order</TH>
                <TH align="right">Discount written</TH>
                {isOwner && <TH align="right">Margin on goods</TH>}
              </tr>
            </THead>
            <TBody>
              {data.monthly.map((month) => (
                <TR key={month.start}>
                  <Tick />
                  <TD mono>
                    <span className="block text-chrome">{month.label}</span>
                    {month.start === currentMonth && (
                      <span className="mt-s-1 block font-body text-small text-steel">
                        part month
                      </span>
                    )}
                  </TD>
                  <TD align="right" mono muted={month.orders === 0}>
                    {month.orders === 0 ? "—" : month.orders}
                  </TD>
                  <MoneyTD muted={month.revenueCents === 0}>
                    {month.revenueCents === 0 ? "—" : formatStoredCents(month.revenueCents)}
                  </MoneyTD>
                  <MoneyTD muted>
                    {month.orders === 0
                      ? "—"
                      : formatStoredCents(Math.round(month.revenueCents / month.orders))}
                  </MoneyTD>
                  <MoneyTD muted={month.discountCents === 0}>
                    {month.discountCents === 0 ? "—" : `−${formatStoredCents(month.discountCents)}`}
                  </MoneyTD>
                  {isOwner && (
                    <MoneyTD muted={(month.marginCents ?? 0) === 0}>
                      {month.marginCents == null || month.marginCents === 0
                        ? "—"
                        : formatStoredCents(month.marginCents)}
                    </MoneyTD>
                  )}
                </TR>
              ))}
            </TBody>
          </Table>
        </TableFrame>
      </Section>

      {/* ───────────────────────────────────────────────────────── top SKUs ── */}

      <Section
        title="Top SKUs"
        description="The twelve lines that brought in the most, by revenue on the order line rather than by units moved."
      >
        <ChartFrame
          title="Revenue by SKU"
          note="Line revenue after discount, excluding HST. A service line has no landed cost, so it earns no margin figure."
        >
          {data.topSkus.length === 0 ? (
            <p className="py-s-4 text-small text-steel">Nothing sold in this window yet.</p>
          ) : (
            <BarRows
              rows={data.topSkus.map((row) => ({
                label: row.sku,
                value: row.revenueCents,
                caption: `${row.name} · ${row.qty} units`,
              }))}
              format="money"
              labelWidth={200}
              tone="steel"
              ariaLabel="Revenue by SKU over the last twelve months"
            />
          )}
        </ChartFrame>

        <TableFrame className="mt-s-4">
          <Table minWidth={820}>
            <THead>
              <tr>
                <TickHead />
                <TH>SKU</TH>
                <TH>Category</TH>
                <TH align="right">Units</TH>
                <TH align="right">Revenue</TH>
                {isOwner && <TH align="right">Margin</TH>}
                {isOwner && <TH align="right">Margin rate</TH>}
              </tr>
            </THead>
            <TBody>
              {data.topSkus.length === 0 ? (
                <EmptyRow colSpan={isOwner ? 7 : 5}>
                  No order lines inside the window.
                </EmptyRow>
              ) : (
                data.topSkus.map((row) => (
                  <TR key={row.sku}>
                    <Tick />
                    <TD mono>
                      <RowLink href={`/admin/products/${row.sku}`} mono>
                        {row.sku}
                      </RowLink>
                      <span className="mt-s-1 block font-body text-small text-steel">
                        {row.name}
                      </span>
                    </TD>
                    <TD muted>{row.category}</TD>
                    <TD align="right" mono>
                      {row.qty}
                    </TD>
                    <MoneyTD>{formatStoredCents(row.revenueCents)}</MoneyTD>
                    {isOwner && (
                      <MoneyTD muted={row.marginCents == null}>
                        {row.marginCents == null ? "no cost on file" : formatStoredCents(row.marginCents)}
                      </MoneyTD>
                    )}
                    {isOwner && (
                      <TD align="right" mono muted>
                        {row.marginCents == null || row.revenueCents === 0
                          ? "—"
                          : formatBps(
                              Math.round((row.marginCents * 10_000) / row.revenueCents),
                            )}
                      </TD>
                    )}
                  </TR>
                ))
              )}
            </TBody>
          </Table>
        </TableFrame>
      </Section>

      {/* ─────────────────────────────────────────────── category and brand ── */}

      <Section
        title="Revenue by category"
        description="Where the money actually comes from. Installation labour is a category of its own — it is sold as a line, not bundled into the tire price."
      >
        <ChartFrame
          note={`${formatStoredCents(categoryRevenueCents)} of line revenue across ${
            data.byCategory.length
          } categories.`}
        >
          {data.byCategory.length === 0 ? (
            <p className="py-s-4 text-small text-steel">Nothing sold in this window yet.</p>
          ) : (
            <BarRows
              rows={data.byCategory.map((row) => ({
                label: row.category,
                value: row.revenueCents,
                caption: `${row.qty} units · ${row.kind}`,
              }))}
              format="money"
              labelWidth={170}
              tone="steel"
              ariaLabel="Revenue by product category over the last twelve months"
            />
          )}
        </ChartFrame>
      </Section>

      <Section
        title="Revenue by brand"
        description="Service lines are grouped under Service; they carry no brand."
      >
        <TableFrame>
          <Table minWidth={620}>
            <THead>
              <tr>
                <TickHead />
                <TH>Brand</TH>
                <TH align="right">Units</TH>
                <TH align="right">Revenue</TH>
                <TH align="right">Share of line revenue</TH>
              </tr>
            </THead>
            <TBody>
              {data.byBrand.length === 0 ? (
                <EmptyRow colSpan={5}>No order lines inside the window.</EmptyRow>
              ) : (
                data.byBrand.map((row) => (
                  <TR key={row.brand}>
                    <Tick />
                    <TD>{row.brand}</TD>
                    <TD align="right" mono>
                      {row.qty}
                    </TD>
                    <MoneyTD>{formatStoredCents(row.revenueCents)}</MoneyTD>
                    <TD align="right" mono muted>
                      {brandRevenueCents === 0
                        ? "—"
                        : formatBps(
                            Math.round((row.revenueCents * 10_000) / brandRevenueCents),
                          )}
                    </TD>
                  </TR>
                ))
              )}
            </TBody>
          </Table>
        </TableFrame>
      </Section>

      {/* ──────────────────────────────────────────── discount by promotion ── */}

      <Section
        title="What the promotions cost"
        description="Every discount that landed on a paid order, over the whole trading history. The attributed revenue beside it is the total of the paid orders each promotion appeared on, less refunds — those orders, not that promotion's share of them."
      >
        <ChartFrame
          title="Given away, by promotion"
          note={`${formatStoredCents(givenAwayCents)} written off in total.`}
        >
          {data.discountByPromotion.length === 0 ? (
            <p className="py-s-4 text-small text-steel">
              No promotion has landed on an order yet.
            </p>
          ) : (
            <BarRows
              rows={data.discountByPromotion.map((row) => ({
                label: row.name,
                value: row.givenAwayCents,
                caption: `${
                  PROMOTION_TYPE_LABELS[row.type as PromotionType] ?? row.type
                } · ${row.orders} ${row.orders === 1 ? "order" : "orders"}`,
              }))}
              format="money"
              labelWidth={240}
              tone="steel"
              ariaLabel="Discount given away by promotion"
            />
          )}
        </ChartFrame>

        <TableFrame className="mt-s-4">
          <Table minWidth={860}>
            <THead>
              <tr>
                <TickHead />
                <TH>Promotion</TH>
                <TH>Mechanic</TH>
                <TH align="right">Orders</TH>
                <TH align="right">Given away</TH>
                <TH align="right">Revenue on those orders</TH>
                <TH align="right">Cost of that revenue</TH>
              </tr>
            </THead>
            <TBody>
              {data.discountByPromotion.length === 0 ? (
                <EmptyRow colSpan={7}>
                  Nothing has been discounted yet. Every order went out at list.
                </EmptyRow>
              ) : (
                data.discountByPromotion.map((row) => (
                  <TR key={row.promotionId ?? `manual-${row.name}`}>
                    <Tick />
                    <TD>
                      {row.promotionId == null ? (
                        <>
                          <span className="block">{row.name}</span>
                          <span className="mt-s-1 block text-small text-steel">
                            Written at the counter, not by a promotion
                          </span>
                        </>
                      ) : (
                        <RowLink href={`/admin/promotions/${row.promotionId}`}>
                          {row.name}
                        </RowLink>
                      )}
                    </TD>
                    <TD muted>
                      {PROMOTION_TYPE_LABELS[row.type as PromotionType] ?? row.type}
                    </TD>
                    <TD align="right" mono>
                      {row.orders}
                    </TD>
                    <MoneyTD>{`−${formatStoredCents(row.givenAwayCents)}`}</MoneyTD>
                    <MoneyTD muted>
                      {row.attributedRevenueCents === 0
                        ? "—"
                        : formatStoredCents(row.attributedRevenueCents)}
                    </MoneyTD>
                    <TD align="right" mono muted>
                      {row.attributedRevenueCents === 0
                        ? "—"
                        : formatBps(
                            Math.round(
                              (row.givenAwayCents * 10_000) / row.attributedRevenueCents,
                            ),
                          )}
                    </TD>
                  </TR>
                ))
              )}
            </TBody>
          </Table>
        </TableFrame>
      </Section>

      {/* ───────────────────────────────────────────────── storage renewals ── */}

      <Section
        title="Storage renewals ahead"
        description="Contracts still holding a set, counted into the month their term runs out. Each one is a swap appointment and a season fee that has to be asked for."
      >
        <ChartFrame
          title="Contracts ending, by month"
          legend={
            <Legend
              items={[
                { label: "Ending", tone: "steel" },
                { label: "Auto-renewing", tone: "chrome" },
                { label: "This month", tone: "torch" },
              ]}
            />
          }
          note={`${renewalsAhead} live ${
            renewalsAhead === 1 ? "contract" : "contracts"
          } run out inside this window, worth ${formatStoredCents(
            renewalValueCents,
          )} in season fees. The rest of each bar is a phone call somebody has to make.`}
        >
          <ColumnChart
            labels={data.storageRenewals.map((month) => month.label)}
            series={[
              {
                name: "Ending",
                tone: "steel",
                values: data.storageRenewals.map((month) => month.expiring),
              },
              {
                name: "Auto-renewing",
                tone: "chrome",
                values: data.storageRenewals.map((month) => month.autoRenewing),
              },
            ]}
            format="count"
            highlightIndex={renewalIndex === -1 ? undefined : renewalIndex}
            ariaLabel="Storage contracts ending by month, and how many renew themselves"
            height={220}
          />
        </ChartFrame>

        <TableFrame className="mt-s-4">
          <Table minWidth={700}>
            <THead>
              <tr>
                <TickHead />
                <TH>Month</TH>
                <TH align="right">Contracts ending</TH>
                <TH align="right">Auto-renewing</TH>
                <TH align="right">To chase</TH>
                <TH align="right">Fees at stake</TH>
              </tr>
            </THead>
            <TBody>
              {data.storageRenewals.map((month) => (
                <TR key={month.start}>
                  <Tick />
                  <TD mono>{month.label}</TD>
                  <TD align="right" mono muted={month.expiring === 0}>
                    {month.expiring === 0 ? "—" : month.expiring}
                  </TD>
                  <TD align="right" mono muted={month.autoRenewing === 0}>
                    {month.autoRenewing === 0 ? "—" : month.autoRenewing}
                  </TD>
                  <TD align="right" mono muted={month.expiring - month.autoRenewing === 0}>
                    {month.expiring - month.autoRenewing === 0
                      ? "—"
                      : month.expiring - month.autoRenewing}
                  </TD>
                  <MoneyTD muted={month.valueCents === 0}>
                    {month.valueCents === 0 ? "—" : formatStoredCents(month.valueCents)}
                  </MoneyTD>
                </TR>
              ))}
            </TBody>
          </Table>
        </TableFrame>
      </Section>

      {/* ──────────────────────────────────────────────── how orders arrive ── */}

      <Section
        title="How the orders arrive"
        description="Two splits of the same twelve months: what the customer asked us to do with the tires, and whether they had bought here before."
      >
        <div className="grid gap-s-4 xl:grid-cols-2">
          <ChartFrame
            title="By fulfilment"
            note={data.fulfilmentSplit
              .map(
                (row) =>
                  `${FULFILMENT_LABELS[row.fulfilment] ?? row.fulfilment} ${row.orders}`,
              )
              .join(" · ")}
          >
            {data.fulfilmentSplit.length === 0 ? (
              <p className="py-s-4 text-small text-steel">No orders inside the window.</p>
            ) : (
              <SplitBar
                parts={data.fulfilmentSplit.map((row, index) => ({
                  label: FULFILMENT_LABELS[row.fulfilment] ?? row.fulfilment,
                  value: row.revenueCents,
                  tone: SPLIT_TONES[index % SPLIT_TONES.length],
                }))}
                format="money"
                ariaLabel="Revenue split by fulfilment method"
              />
            )}
          </ChartFrame>

          <ChartFrame
            title="First order or repeat"
            note={`${repeatCount} of ${repeatOrders} orders came from someone who had bought here before. Guest checkouts count as first orders, because there is no account to match them to.`}
          >
            <SplitBar
              parts={[
                {
                  label: `Repeat · ${repeatCount} orders`,
                  value: data.repeatSplit.repeatCents,
                  tone: "chrome",
                },
                {
                  label: `First order · ${firstCount} orders`,
                  value: data.repeatSplit.firstCents,
                  tone: "steel",
                },
              ]}
              format="money"
              ariaLabel="Revenue split between repeat and first-time customers"
            />
          </ChartFrame>
        </div>
      </Section>

      {/* ───────────────────────────────────────────────────── tax summary ── */}

      <Section
        title="HST and eco fees by month"
        description="For the books. Sales are dated by when they were paid, refunds by when they were recorded. Net sales are goods and services after discounts, before the tire recycling fee and HST. Refunds are shown as paid back, HST included: the refund record does not split the tax out."
      >
        <TableFrame>
          <Table minWidth={960}>
            <THead>
              <tr>
                <TickHead />
                <TH>Month</TH>
                <TH align="right">Orders paid</TH>
                <TH align="right">Net sales</TH>
                <TH align="right">Eco fees</TH>
                <TH align="right">HST collected</TH>
                <TH align="right">Charged</TH>
                <TH align="right">Refunded</TH>
              </tr>
            </THead>
            <TBody>
              {data.tax.map((month) => (
                <TR key={month.start}>
                  <Tick />
                  <TD mono>{month.label}</TD>
                  <TD align="right" mono muted={month.orders === 0}>
                    {month.orders === 0 ? "—" : month.orders}
                  </TD>
                  <MoneyTD muted={month.netSalesCents === 0}>{formatStoredCents(month.netSalesCents)}</MoneyTD>
                  <MoneyTD muted={month.ecoFeeCents === 0}>{formatStoredCents(month.ecoFeeCents)}</MoneyTD>
                  <MoneyTD muted={month.taxCents === 0}>{formatStoredCents(month.taxCents)}</MoneyTD>
                  <MoneyTD muted={month.grossCents === 0}>{formatStoredCents(month.grossCents)}</MoneyTD>
                  <MoneyTD muted={month.refundedCents === 0}>
                    {month.refundedCents === 0
                      ? "—"
                      : `−${formatStoredCents(month.refundedCents)} · ${month.refunds}`}
                  </MoneyTD>
                </TR>
              ))}
              <TR>
                <Tick />
                <TD>Twelve months</TD>
                <TD align="right" mono>
                  {tax.orders}
                </TD>
                <MoneyTD>{formatStoredCents(tax.netSalesCents)}</MoneyTD>
                <MoneyTD>{formatStoredCents(tax.ecoFeeCents)}</MoneyTD>
                <MoneyTD>{formatStoredCents(tax.taxCents)}</MoneyTD>
                <MoneyTD>{formatStoredCents(tax.grossCents)}</MoneyTD>
                <MoneyTD>{tax.refundedCents === 0 ? "—" : `−${formatStoredCents(tax.refundedCents)}`}</MoneyTD>
              </TR>
            </TBody>
          </Table>
        </TableFrame>
        {isOwner && (
          <p className="mt-s-3 text-small text-steel">
            The same figures, and the orders, lines, customers and storage contracts behind them,
            download as CSV from{" "}
            <Link
              href="/admin/exports"
              className="text-chrome underline-offset-4 hover:text-torch hover:underline"
            >
              exports
            </Link>
            . What the shop assistant has told customers is in{" "}
            <Link
              href="/admin/chat"
              className="text-chrome underline-offset-4 hover:text-torch hover:underline"
            >
              chat transcripts
            </Link>
            .
          </p>
        )}
      </Section>

      <Footnote>
        {data.taxNote}
        {isOwner
          ? " Landed cost and margin are on this page because you are signed in as the owner; a staff session is served the same page with those figures absent from the payload, not merely hidden."
          : " Landed cost and margin are owner-only and are not part of this page's data."}
      </Footnote>
    </>
  );
}
