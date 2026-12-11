import { notFound } from "next/navigation";

import { PromotionActions } from "@/components/admin/PromotionActions";
import { PromotionEditor } from "@/components/admin/PromotionEditor";
import { PromotionSimulator } from "@/components/admin/PromotionSimulator";
import { DataPoint, Footnote, PageHeader, Section } from "@/components/admin/Shell";
import { StatGrid, StatTile, formatBps } from "@/components/admin/Stat";
import { PromotionWindowPill } from "@/components/admin/StatusPill";
import {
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
import { ChartFrame, ColumnChart } from "@/components/admin/charts";
import { readParam } from "@/components/admin/urls";
import { Button } from "@/components/ui";
import {
  deletePromotion,
  savePromotion,
  searchCatalogueProducts,
  setPromotionStatus,
  simulateCart,
} from "@/lib/admin/actions";
import {
  AUDIENCE_LABELS,
  PROMOTION_TYPE_LABELS,
  WINDOW_LABELS,
  describeDraft,
  type DescribeLookup,
} from "@/lib/admin/describe";
import { draftToValues } from "@/lib/admin/promotion-form";
import { getPromotionEditor, isRowId } from "@/lib/admin/queries";
import { formatDayTime, formatMonth } from "@/lib/admin/time";
import type { PromotionDraft, SimulatorCatalogue } from "@/lib/admin/types";
import type { PromotionType } from "@/db";
import { requireRole } from "@/lib/auth/session";
import { formatStoredCents } from "@/lib/admin/status";

/**
 * One promotion: what it does, what it has cost, and the form that changes it.
 *
 * Owner only. The check is here, again inside `getPromotionEditor`, and again
 * inside every action this page wires up — a staff member who types the URL,
 * replays the save endpoint or reads the RSC payload gets the same answer.
 *
 * The simulator below the form is the honest half of the page: it prices a
 * made-up basket through the same engine the till runs, against the
 * promotions that are live *as saved*. Change the form, save, price it again,
 * and the number moves.
 */
export default async function PromotionDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireRole("owner");

  const { id } = await params;
  const promotionId = Number(id);
  if (!isRowId(promotionId)) notFound();

  const data = await getPromotionEditor(promotionId);
  if (data == null || data.promotion == null) notFound();

  const promotion = data.promotion;
  const created = readParam(await searchParams, "created") === "1";

  const description = describeDraft(data.draft, data.lookup);
  const state = data.window ?? "live";
  const { stats } = data;

  const shareBps =
    stats.attributedRevenueCents > 0
      ? Math.round((stats.givenAwayCents * 10_000) / stats.attributedRevenueCents)
      : null;

  const charted = data.monthly.some((month) => month.givenAwayCents > 0);
  const audienceHint = audienceNote(data.draft.audience, data.catalogue);

  return (
    <>
      <PageHeader
        eyebrow={PROMOTION_TYPE_LABELS[promotion.type as PromotionType] ?? "Promotion"}
        title={promotion.name}
        description={description.headline}
        actions={
          <>
            <PromotionWindowPill window={state} label={WINDOW_LABELS[state]} />
            <Button href="#price-it" variant="secondary" size="sm">
              Price a basket
            </Button>
            <Button href="/admin/promotions" variant="ghost" size="sm">
              All promotions
            </Button>
          </>
        }
      />

      {created && (
        <p role="status" className="mb-s-4 text-small text-confirm">
          Created. It is stored exactly as described below — change anything and save again.
        </p>
      )}

      <StatGrid columns={4} className="mb-s-5">
        <StatTile
          label="Redeemed"
          value={stats.redemptions === 0 ? "—" : String(stats.redemptions)}
          hint={
            stats.customers === 0
              ? "It has not landed on an order yet."
              : `${stats.customers} ${stats.customers === 1 ? "customer" : "customers"}`
          }
        />
        <StatTile
          label="Given away"
          value={formatStoredCents(stats.givenAwayCents)}
          accent
          hint="Sum of the discount rows written against real orders."
        />
        <StatTile
          label="Revenue it rode on"
          value={formatStoredCents(stats.attributedRevenueCents)}
          hint="Total of the paid orders it appeared on, less refunds."
        />
        <StatTile
          label="Cost of the offer"
          value={shareBps == null ? "—" : formatBps(shareBps)}
          hint={
            shareBps == null
              ? "No earned revenue to measure it against yet."
              : "Discount as a share of that revenue."
          }
        />
      </StatGrid>

      <PromotionEditor
        action={savePromotion}
        search={searchCatalogueProducts}
        promotionId={promotion.id}
        initialValues={draftToValues(data.draft)}
        lookup={data.lookup}
        catalogue={data.catalogue}
      />

      <div id="price-it" className="scroll-mt-[96px]" />
      <Section
        title="Price a basket through the real engine"
        description="The basket below is pre-loaded with what this promotion is pointed at. Press Price it and the same code the checkout runs prices it line by line, at the price the storefront charges — every discount that fires, and HST. The tire recycling fee is collected in store, as it is for every online order, so it is not in this total. Change who is buying to see an audience rule take effect."
        className="mt-s-6"
      >
        <PromotionSimulator
          action={simulateCart}
          search={searchCatalogueProducts}
          catalogue={data.catalogue}
          initialLines={starterBasket(data.draft, data.catalogue, data.lookup)}
          initialCodes={data.draft.couponCode}
          title={`Price a basket against “${promotion.name}”`}
        />
        {audienceHint != null && (
          <p className="mt-s-3 text-small text-steel">{audienceHint}</p>
        )}
        {state !== "live" && (
          <p className="mt-s-3 text-small text-steel">
            This promotion is {WINDOW_LABELS[state].toLowerCase()}, so the engine will not apply
            it to the basket above — only the promotions running today will show up in the
            breakdown. That is the point of pricing it here rather than guessing.
          </p>
        )}
      </Section>

      <div className="mt-s-6 grid gap-s-5 lg:grid-cols-[minmax(0,2fr)_minmax(300px,1fr)]">
        <div className="min-w-0">
          <Section
            title="What it has given away"
            description="Twelve months of discount written against this promotion, bucketed in shop time."
            className="mt-0"
          >
            {charted ? (
              <ChartFrame
                title="Discount per month"
                note={`${stats.redemptions} redemptions in total, ${formatStoredCents(stats.givenAwayCents)} off.`}
              >
                <ColumnChart
                  labels={data.monthly.map((month) => formatMonth(month.start))}
                  series={[
                    {
                      name: "Discount",
                      tone: "steel",
                      values: data.monthly.map((month) => month.givenAwayCents),
                    },
                  ]}
                  format="money"
                  highlightIndex={data.monthly.length - 1}
                  ariaLabel="Discount given away by month"
                />
              </ChartFrame>
            ) : (
              <EmptyState title="Nothing given away yet">
                No order has redeemed this promotion in the last twelve months. The chart fills
                in as soon as one does.
              </EmptyState>
            )}
          </Section>

          <Section
            title="Redemptions"
            description={
              data.stats.redemptions > data.redemptions.length
                ? `The latest ${data.redemptions.length} of ${data.stats.redemptions} times this promotion came off a bill: which order, which customer, how much.`
                : "Every time this promotion came off a bill: which order, which customer, how much."
            }
            className="mt-s-5"
          >
            {data.redemptions.length === 0 ? (
              <EmptyState title="No redemptions">
                Nothing has claimed it. A promotion with no redemptions can still be deleted
                outright; once one lands, archive it instead so the reports stay whole.
              </EmptyState>
            ) : (
              <TableFrame>
                <Table minWidth={720}>
                  <THead>
                    <tr>
                      <TickHead />
                      <TH>When</TH>
                      <TH>Order</TH>
                      <TH>Customer</TH>
                      <TH>Code</TH>
                      <TH align="right">Discount</TH>
                    </tr>
                  </THead>
                  <TBody>
                    {data.redemptions.map((redemption) => (
                      <TR key={redemption.id}>
                        <Tick />
                        <TD mono muted>
                          {formatDayTime(redemption.redeemedAt)}
                        </TD>
                        <TD mono>
                          {redemption.orderId == null || redemption.orderReference == null ? (
                            <span className="text-steel">—</span>
                          ) : (
                            <RowLink href={`/admin/orders/${redemption.orderId}`} mono>
                              {redemption.orderReference}
                            </RowLink>
                          )}
                        </TD>
                        <TD>
                          {redemption.customerId == null || redemption.customerName == null ? (
                            <span className="text-steel">Guest checkout</span>
                          ) : (
                            <RowLink href={`/admin/customers/${redemption.customerId}`}>
                              {redemption.customerName}
                            </RowLink>
                          )}
                        </TD>
                        <TD mono muted={redemption.code == null}>
                          {redemption.code ?? "automatic"}
                        </TD>
                        <MoneyTD>{`−${formatStoredCents(redemption.amountCents)}`}</MoneyTD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
              </TableFrame>
            )}
          </Section>
        </div>

        {/* ─────────────────────────────────────────────────── the rail ── */}
        <div className="flex min-w-0 flex-col gap-s-5">
          <Panel title="Switch it on and off">
            <PromotionActions
              setStatus={setPromotionStatus}
              remove={deletePromotion}
              promotionId={promotion.id}
              status={promotion.status}
              redemptions={stats.redemptions}
            />
          </Panel>

          <Panel title="Record">
            <div className="flex flex-col gap-s-3">
              <DataPoint label="Slug" value={promotion.slug} mono />
              <DataPoint
                label="Mechanic"
                value={PROMOTION_TYPE_LABELS[promotion.type as PromotionType] ?? promotion.type}
              />
              <DataPoint label="Priority" value={String(promotion.priority)} mono />
              <DataPoint
                label="Stacking"
                value={
                  promotion.exclusive
                    ? "Exclusive — suppresses everything after it"
                    : promotion.stackable
                      ? "Stacks with other offers"
                      : "Does not stack"
                }
              />
              <DataPoint
                label="Redemption cap"
                value={
                  promotion.usageLimit == null
                    ? "Unlimited"
                    : `${promotion.usageCount} of ${promotion.usageLimit} used`
                }
                mono
              />
              <DataPoint label="Created" value={formatDayTime(promotion.createdAt)} mono />
              <DataPoint label="Last saved" value={formatDayTime(promotion.updatedAt)} mono />
            </div>
          </Panel>
        </div>
      </div>

      <Footnote>
        Saving rewrites this promotion&rsquo;s rule rows wholesale, so a rule you remove from the
        form is gone rather than left behind. Coupon codes are never dropped and recreated —
        they carry their own redemption history — so renaming a code keeps its usage count.
      </Footnote>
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

/**
 * An audience-gated offer will not fire for the simulator's default
 * signed-out shopper, which reads as a broken engine when it is in fact the
 * rule working. So name a real account from the catalogue that satisfies the
 * rule and tell the owner to pick it.
 */
function audienceNote(
  audience: PromotionDraft["audience"],
  catalogue: SimulatorCatalogue,
): string | null {
  if (audience === "all") return null;

  const customers = catalogue.customers;
  const match =
    audience === "trade"
      ? customers.find((customer) => customer.accountType === "trade")
      : audience === "first_order"
        ? customers.find((customer) => customer.orderCount === 0)
        : customers.find((customer) => customer.orderCount > 0);

  const who =
    audience === "trade"
      ? "a trade account"
      : audience === "first_order"
        ? "a customer with no orders behind them"
        : "a customer who has bought before";

  return `This one only applies to ${AUDIENCE_LABELS[audience]}, so it will not fire for the default signed-out shopper. Set “Buying as” to ${who}${
    match == null ? "" : ` — ${match.name} qualifies`
  } and price it again.`;
}

/**
 * Open the simulator on the basket this promotion is actually about.
 *
 * A simulator you have to configure before it says anything is a simulator
 * nobody runs. This reads the promotion's own target and quantity thresholds
 * and picks a real SKU that satisfies them, plus whatever service the offer
 * hands over, so the first press of "Price it" demonstrates the rule rather
 * than an empty basket.
 */
function starterBasket(
  draft: PromotionDraft,
  catalogue: SimulatorCatalogue,
  lookup: DescribeLookup,
): { sku: string; qty: number }[] {
  const products = catalogue.products;
  const tires = products.filter((product) => product.kind === "tire");
  const bySku = (sku: string) => products.find((product) => product.sku === sku) ?? null;

  let anchor: SimulatorCatalogue["products"][number] | null = null;
  switch (draft.targetScope) {
    case "product":
      anchor = bySku(draft.targetValue);
      break;
    case "brand": {
      const brandName = lookup.brandNames?.[draft.targetValue];
      anchor =
        tires.find((product) => brandName != null && product.brandName === brandName) ?? null;
      break;
    }
    case "category":
      anchor = products.find((product) => product.category === draft.targetValue) ?? null;
      break;
    case "kind":
      anchor =
        draft.targetValue === "service"
          ? products.find((product) => product.kind === "service") ?? null
          : tires[0] ?? null;
      break;
    case "order":
      anchor = tires[0] ?? null;
      break;
  }

  if (anchor == null) anchor = tires[0] ?? products[0] ?? null;

  // Enough units to clear whichever threshold the mechanic sets, capped so a
  // stray "buy 40" in the form cannot open the simulator on a silly basket.
  const wanted = Math.max(
    draft.minQty ?? 0,
    (draft.buyQty ?? 0) + (draft.getQty ?? 0),
    draft.tier2Enabled ? (draft.tier2MinQty ?? 0) : 0,
  );
  const qty = anchor?.kind === "service" ? Math.min(Math.max(wanted, 1), 8) : Math.min(Math.max(wanted, 4), 8);

  const lines: { sku: string; qty: number }[] = [];
  if (anchor != null) lines.push({ sku: anchor.sku, qty });

  // Whatever the offer throws in: the bundled service, or the free reward.
  const extras: { sku: string; qty: number }[] = [
    { sku: draft.bundleSku, qty: Math.max(draft.bundleMinQty ?? 1, 1) },
    { sku: draft.freeSku, qty: Math.max(draft.getQty ?? 1, 1) },
  ];
  for (const extra of extras) {
    if (extra.sku === "" || extra.sku === anchor?.sku) continue;
    if (bySku(extra.sku) == null) continue;
    if (lines.some((line) => line.sku === extra.sku)) continue;
    lines.push({ sku: extra.sku, qty: Math.min(extra.qty, 8) });
  }

  return lines.length > 0 ? lines : [{ sku: "", qty: 4 }];
}
