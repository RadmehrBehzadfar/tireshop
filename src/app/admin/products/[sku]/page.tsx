import Link from "next/link";
import { notFound } from "next/navigation";

import { ChartFrame, ColumnChart } from "@/components/admin/charts";
import { DataPoint, PageHeader, Section } from "@/components/admin/Shell";
import { StatGrid, StatTile, formatBps } from "@/components/admin/Stat";
import { StatusPill } from "@/components/admin/StatusPill";
import {
  EmptyRow,
  EmptyState,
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
import { SpecBadge } from "@/components/ui";
import { PROMOTION_TYPE_LABELS } from "@/lib/admin/describe";
import { LOW_STOCK_THRESHOLD, getProductDetail } from "@/lib/admin/queries";
import type { StatusTone } from "@/lib/admin/status";
import { formatDay, formatDayGap, formatDayTime, formatMonth } from "@/lib/admin/time";
import type { PromotionType } from "@/db";
import { requireRole } from "@/lib/auth/session";
import { formatCents } from "@/lib/money";

/** What each inventory movement actually was, in counter language. */
const MOVEMENT_LABELS: Record<string, string> = {
  receive: "Received",
  sale: "Sold",
  return: "Returned",
  adjustment: "Count adjusted",
  damage: "Written off",
  transfer: "Transferred",
};

const PROMOTION_STATUS_TONES: Record<string, StatusTone> = {
  active: "good",
  paused: "dead",
  archived: "dead",
};

export default async function ProductDetailPage({
  params,
}: {
  params: Promise<{ sku: string }>;
}) {
  await requireRole("owner", "staff");

  const { sku } = await params;
  const detail = await getProductDetail(decodeURIComponent(sku));
  if (detail == null) notFound();

  const { product, now } = detail;
  const showCost = detail.actor.isOwner;
  const isTire = product.kind === "tire";

  const soldTwelve = detail.monthly.reduce((total, month) => total + month.qty, 0);
  const revenueTwelve = detail.monthly.reduce((total, month) => total + month.revenueCents, 0);
  const hasSalesCurve = detail.monthly.some((month) => month.revenueCents > 0);

  const stockLabel = !isTire
    ? "Not stocked"
    : product.stock === 0
      ? "Out of stock"
      : product.stock <= LOW_STOCK_THRESHOLD
        ? `Low — ${LOW_STOCK_THRESHOLD} or fewer is the reorder line`
        : "Healthy";

  return (
    <>
      <PageHeader
        eyebrow="Catalogue"
        title={product.name}
        description={
          <>
            {[product.brandName, product.line, product.category, product.kind]
              .filter((part): part is string => part != null && part !== "")
              .join(" · ")}{" "}
            · <span className="font-mono">{product.sku}</span>
          </>
        }
        actions={
          <>
            {product.featured && <StatusPill label="Featured" tone="neutral" />}
            <StatusPill
              label={product.active ? "Active" : "Inactive"}
              tone={product.active ? "good" : "dead"}
            />
          </>
        }
      />

      <StatGrid columns={showCost ? 6 : 4} className="mb-s-5">
        <StatTile
          label="Price"
          value={formatCents(product.priceCents)}
          hint={
            product.compareAtCents == null
              ? product.unit
              : `${product.unit} · was ${formatCents(product.compareAtCents)}`
          }
          accent
        />
        <StatTile
          label="On hand"
          value={isTire ? String(product.stock) : "—"}
          hint={stockLabel}
        />
        <StatTile
          label="Sold all-time"
          value={String(product.soldQty)}
          hint={`${soldTwelve} in the last twelve months`}
        />
        <StatTile
          label="Revenue all-time"
          value={formatCents(product.soldCents)}
          hint={`${formatCents(revenueTwelve)} in the last twelve months`}
        />
        {showCost && (
          <StatTile
            label="Landed cost"
            value={product.costCents == null ? "—" : formatCents(product.costCents)}
            hint="Owner only"
          />
        )}
        {showCost && (
          <StatTile
            label="Margin"
            value={product.marginBps == null ? "—" : formatBps(product.marginBps)}
            hint={
              product.costCents == null
                ? "No cost on file for this line."
                : `${formatCents(product.priceCents - product.costCents)} a unit`
            }
          />
        )}
      </StatGrid>

      <div className="grid gap-s-5 lg:grid-cols-[minmax(0,2fr)_minmax(300px,1fr)]">
        <div className="min-w-0">
          <Section title="Spec sheet" className="mt-0">
            <div className="chamfer-14 border border-edge bg-panel p-s-5">
              {(product.sizeCode != null || product.loadIndex != null) && (
                <div className="mb-s-5 flex flex-wrap items-center gap-s-2">
                  {product.sizeCode != null && (
                    <SpecBadge label="Size" value={product.sizeCode} chamfered />
                  )}
                  {product.loadIndex != null && product.speedRating != null && (
                    <SpecBadge
                      label="Index"
                      value={`${product.loadIndex}${product.speedRating}`}
                      chamfered
                    />
                  )}
                  {product.severeSnow && <SpecBadge label="Rated" value="3PMSF" chamfered />}
                  {product.mudSnow && <SpecBadge label="Rated" value="M+S" chamfered />}
                  {product.runFlat && <SpecBadge label="Build" value="RUN-FLAT" chamfered />}
                </div>
              )}

              <dl className="grid gap-s-4 sm:grid-cols-2 lg:grid-cols-3">
                <DataPoint label="SKU" value={product.sku} mono />
                <DataPoint label="Slug" value={product.slug} mono />
                <DataPoint label="Kind" value={`${product.kind} · ${product.category}`} />
                <DataPoint label="Sold by" value={product.unit} />
                <DataPoint label="Brand" value={product.brandName ?? "House / no brand"} />
                <DataPoint label="Line" value={product.line ?? "—"} />
                <DataPoint label="Size" value={product.sizeCode ?? "—"} mono />
                <DataPoint
                  label="Load / speed"
                  value={
                    product.loadIndex == null || product.speedRating == null
                      ? "—"
                      : `${product.loadIndex}${product.speedRating}`
                  }
                  mono
                />
                <DataPoint
                  label="Section / aspect / rim"
                  value={
                    product.width == null || product.aspect == null || product.rim == null
                      ? "—"
                      : `${product.width} / ${product.aspect} / R${product.rim}`
                  }
                  mono
                />
                <DataPoint label="Tread pattern" value={product.treadPattern ?? "—"} />
                <DataPoint
                  label="UTQG"
                  value={
                    product.utqgTreadwear == null &&
                    product.utqgTraction == null &&
                    product.utqgTemperature == null
                      ? "Not published"
                      : `${product.utqgTreadwear ?? "—"} ${product.utqgTraction ?? "—"} ${
                          product.utqgTemperature ?? "—"
                        }`
                  }
                  mono
                />
                <DataPoint
                  label="Treadwear warranty"
                  value={
                    product.warrantyKm == null
                      ? "None stated"
                      : `${product.warrantyKm.toLocaleString("en-CA")} km`
                  }
                  mono
                />
                <DataPoint
                  label="Severe snow"
                  value={product.severeSnow ? "3PMSF rated" : "No"}
                />
                <DataPoint label="Mud and snow" value={product.mudSnow ? "M+S marked" : "No"} />
                <DataPoint label="Run-flat" value={product.runFlat ? "Yes" : "No"} />
              </dl>

              {product.blurb != null && (
                <p className="mt-s-5 border-t border-edge pt-s-4 text-body text-chrome">
                  {product.blurb}
                </p>
              )}

              {product.features.length > 0 && (
                <ul className="mt-s-4 flex flex-col gap-s-2">
                  {product.features.map((feature) => (
                    <li key={feature} className="flex gap-s-3 text-small text-steel">
                      <span aria-hidden="true" className="shrink-0 font-mono">
                        —
                      </span>
                      <span>{feature}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </Section>

          <Section
            title="Twelve months of sales"
            description="Revenue booked against this SKU, month by month. Cancelled and refunded orders are left out."
            className="mt-s-5"
          >
            {hasSalesCurve ? (
              <ChartFrame
                title={`${formatMonth(detail.monthly[0].start)} → ${formatMonth(
                  detail.monthly[detail.monthly.length - 1].start,
                )}`}
                note={`${soldTwelve} ${product.unit === "per tire" ? "tires" : "units"} · ${formatCents(
                  revenueTwelve,
                )} over the window · ${formatCents(product.soldCents)} all-time`}
              >
                <ColumnChart
                  labels={detail.monthly.map((month) => formatMonth(month.start))}
                  series={[
                    {
                      name: "Revenue",
                      tone: "steel",
                      values: detail.monthly.map((month) => month.revenueCents),
                    },
                  ]}
                  format="money"
                  highlightIndex={detail.monthly.length - 1}
                  ariaLabel={`Monthly revenue for ${product.sku} over the last twelve months`}
                />
              </ChartFrame>
            ) : (
              <EmptyState title="No sales in twelve months">
                {product.soldQty === 0
                  ? "This line has never sold."
                  : `${product.soldQty} sold all-time, but nothing inside the last twelve months.`}
              </EmptyState>
            )}
          </Section>

          <Section
            title="Inventory ledger"
            description="Every movement in and out, newest first. The balance column is what the shelf read after that move."
            className="mt-s-5"
          >
            <TableFrame>
              <Table minWidth={720}>
                <THead>
                  <tr>
                    <TickHead />
                    <TH>When</TH>
                    <TH>Movement</TH>
                    <TH align="right">Change</TH>
                    <TH align="right">Balance</TH>
                    <TH>Reference</TH>
                    <TH>Note</TH>
                  </tr>
                </THead>
                <TBody>
                  {detail.movements.length === 0 ? (
                    <EmptyRow colSpan={7}>
                      Nothing has moved on this line yet.
                    </EmptyRow>
                  ) : (
                    detail.movements.map((movement) => (
                      <TR key={movement.id}>
                        <Tick />
                        <TD mono muted>
                          <span className="block text-chrome">
                            {formatDay(movement.occurredAt)}
                          </span>
                          <span className="mt-s-1 block">
                            {formatDayGap(now, movement.occurredAt)}
                          </span>
                        </TD>
                        <TD>{MOVEMENT_LABELS[movement.reason] ?? movement.reason}</TD>
                        <TD align="right" mono>
                          {movement.delta > 0
                            ? `+${movement.delta}`
                            : `−${Math.abs(movement.delta)}`}
                        </TD>
                        <TD align="right" mono muted>
                          {movement.balanceAfter}
                        </TD>
                        <TD mono muted>
                          {movement.orderId != null ? (
                            <RowLink href={`/admin/orders/${movement.orderId}`} mono>
                              {movement.reference ?? `Order #${movement.orderId}`}
                            </RowLink>
                          ) : (
                            (movement.reference ?? "—")
                          )}
                        </TD>
                        <TD muted>{movement.note ?? "—"}</TD>
                      </TR>
                    ))
                  )}
                </TBody>
              </Table>
            </TableFrame>
            <p className="mt-s-3 text-small text-steel">
              The last {detail.movements.length}{" "}
              {detail.movements.length === 1 ? "movement" : "movements"} on this SKU.
            </p>
          </Section>

          <Section
            title="Who bought it"
            description="The most recent orders carrying this line, cancelled ones included."
            className="mt-s-5"
          >
            <TableFrame>
              <Table minWidth={620}>
                <THead>
                  <tr>
                    <TickHead />
                    <TH>Reference</TH>
                    <TH>Placed</TH>
                    <TH>Customer</TH>
                    <TH align="right">Qty</TH>
                    <TH align="right">Line total</TH>
                  </tr>
                </THead>
                <TBody>
                  {detail.orders.length === 0 ? (
                    <EmptyRow colSpan={6}>
                      Nobody has bought this line yet.
                    </EmptyRow>
                  ) : (
                    detail.orders.map((order) => (
                      <TR key={order.id}>
                        <Tick />
                        <TD mono>
                          <RowLink href={`/admin/orders/${order.id}`} mono>
                            {order.reference}
                          </RowLink>
                        </TD>
                        <TD mono muted>
                          <span className="block text-chrome">{formatDay(order.placedAt)}</span>
                          <span className="mt-s-1 block">
                            {formatDayGap(now, order.placedAt)}
                          </span>
                        </TD>
                        <TD>{order.name}</TD>
                        <TD align="right" mono>
                          {order.qty}
                        </TD>
                        <MoneyTD>{formatCents(order.lineTotalCents)}</MoneyTD>
                      </TR>
                    ))
                  )}
                </TBody>
              </Table>
            </TableFrame>
          </Section>
        </div>

        {/* ─────────────────────────────────────────────────── the rail ── */}
        <div className="flex min-w-0 flex-col gap-s-5">
          <Panel title="On the shelf">
            <div className="flex flex-col gap-s-3">
              <p
                className={
                  isTire && product.stock === 0
                    ? "font-mono text-heading text-torch"
                    : "font-mono text-heading text-chrome"
                }
              >
                {isTire ? product.stock : "—"}
              </p>
              <p className="text-small text-steel">
                {isTire
                  ? `${stockLabel}. Counted in single tires — a set of four is four.`
                  : "A service is not stocked; it is booked into a bay."}
              </p>
              {isTire && product.stock > 0 && product.stock <= LOW_STOCK_THRESHOLD && (
                <span className="inline-flex">
                  <StatusPill label="Reorder" tone="attention" />
                </span>
              )}
            </div>
          </Panel>

          <Panel title="Money">
            <div className="flex flex-col gap-s-3">
              <DataPoint label="Price" value={formatCents(product.priceCents)} mono />
              <DataPoint
                label="Compare at"
                value={
                  product.compareAtCents == null ? "—" : formatCents(product.compareAtCents)
                }
                mono
              />
              <DataPoint label="Sold by" value={product.unit} />
              {showCost ? (
                <>
                  <DataPoint
                    label="Landed cost"
                    value={product.costCents == null ? "—" : formatCents(product.costCents)}
                    mono
                  />
                  <DataPoint
                    label="Margin"
                    value={
                      product.marginBps == null || product.costCents == null
                        ? "—"
                        : `${formatBps(product.marginBps)} · ${formatCents(
                            product.priceCents - product.costCents,
                          )}`
                    }
                    mono
                  />
                  {isTire && product.costCents != null && (
                    <DataPoint
                      label="Shelf at cost"
                      value={formatCents(product.stock * product.costCents)}
                      mono
                    />
                  )}
                </>
              ) : (
                <p className="border-t border-edge pt-s-3 text-small text-steel">
                  Landed cost and margin are the owner&rsquo;s numbers. They are not sent to a
                  staff session at all.
                </p>
              )}
            </div>
          </Panel>

          <Panel title={`Promotions · ${detail.promotions.length}`}>
            {detail.promotions.length === 0 ? (
              <p className="text-small text-steel">
                Nothing currently discounts this line — not by SKU, brand, category or kind.
              </p>
            ) : (
              <div className="flex flex-col gap-s-4">
                {detail.promotions.map((promotion) => (
                  <div
                    key={promotion.id}
                    className="border-t border-edge pt-s-3 first:border-t-0 first:pt-0"
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-s-2">
                      <Link
                        href={`/admin/promotions/${promotion.id}`}
                        className="text-small text-chrome underline-offset-4 hover:text-torch hover:underline"
                      >
                        {promotion.name}
                      </Link>
                      <StatusPill
                        label={promotion.status}
                        tone={PROMOTION_STATUS_TONES[promotion.status] ?? "neutral"}
                      />
                    </div>
                    <p className="mt-s-1 text-small text-steel">
                      {PROMOTION_TYPE_LABELS[promotion.type as PromotionType] ?? promotion.type} ·
                      reaches this line through {promotion.via}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </Panel>

          <Panel title={`Fits · ${detail.fitment.length}`}>
            {detail.fitment.length === 0 ? (
              <p className="text-small text-steel">
                {product.sizeCode == null
                  ? "A service fits every car that comes through the door."
                  : "No vehicle in the fitment table takes this size yet."}
              </p>
            ) : (
              <>
                <ul className="flex flex-col gap-s-2">
                  {detail.fitment.map((vehicle) => (
                    <li
                      key={`${vehicle.year}-${vehicle.make}-${vehicle.model}-${vehicle.trim ?? ""}`}
                      className="font-mono text-[12px] leading-[18px] text-chrome"
                    >
                      {vehicle.year} {vehicle.make} {vehicle.model}
                      {vehicle.trim == null ? "" : ` ${vehicle.trim}`}
                    </li>
                  ))}
                </ul>
                <p className="mt-s-3 text-small text-steel">
                  Matched on {product.sizeCode}. Up to twelve shown.
                </p>
              </>
            )}
          </Panel>

          <Panel title="Record">
            <div className="flex flex-col gap-s-3">
              <DataPoint label="Catalogue id" value={`#${product.id}`} mono />
              <DataPoint label="Storefront slug" value={product.slug} mono />
              <DataPoint
                label="Listed"
                value={product.active ? "Live on the storefront" : "Hidden"}
              />
              <DataPoint label="Featured" value={product.featured ? "Yes" : "No"} />
              {detail.movements.length > 0 && (
                <DataPoint
                  label="Last movement"
                  value={formatDayTime(detail.movements[0].occurredAt)}
                  mono
                />
              )}
            </div>
          </Panel>
        </div>
      </div>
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
