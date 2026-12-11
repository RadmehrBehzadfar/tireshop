import Link from "next/link";
import { notFound } from "next/navigation";

import { NoteEditor } from "@/components/admin/NoteEditor";
import {
  OrderCancelForm,
  OrderMarkPaidForm,
  OrderRefundForm,
  OrderReturnGoodsForm,
  type OrderRestockLine,
} from "@/components/admin/OrderMoneyForms";
import { DataPoint, PageHeader, Section } from "@/components/admin/Shell";
import { StatGrid, StatTile, formatBps } from "@/components/admin/Stat";
import { StatusActions } from "@/components/admin/StatusActions";
import {
  AppointmentStatusPill,
  OrderStatusPill,
  StatusPill,
  StorageStatusPill,
} from "@/components/admin/StatusPill";
import {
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
import { cancelOrder, markOrderPaid, refundOrder, returnOrderGoods } from "@/lib/admin/money-actions";
import { advanceOrderStatus, updateOrderNotes } from "@/lib/admin/order-actions";
import { kaissaOwnsOrder } from "@/lib/admin/order-effects";
import { getOrderMoney, type OrderPaymentRow } from "@/lib/admin/order-reads";
import { getOrderDetail, isRowId, type KaissaOrderView } from "@/lib/admin/queries";
import {
  APPOINTMENT_TYPE_LABELS,
  counterCollection,
  formatStoredCents,
  FULFILMENT_LABELS,
  ORDER_STATUS_LABELS,
  ORDER_TRANSITION_VERBS,
  ORDER_TRANSITIONS,
  orderTransitionNeedsOwner,
  orderWorkTransitions,
  PAYMENT_STATUS_LABELS,
  PAYMENT_STATUS_TONES,
  paymentTaken,
  type StatusTone,
} from "@/lib/admin/status";
import { formatClock, formatDay, formatDayGap, formatDayTime } from "@/lib/admin/time";
import type { OrderStatus, PaymentStatus } from "@/db/enums";
import { requireRole } from "@/lib/auth/session";
import { recordStaffAccess } from "@/lib/compliance/access-log";
import { kaissaStatusLabel } from "@/lib/kaissa/status";
import { ECO_FEE_CENTS_PER_TIRE, ecoFeeFor } from "@/lib/money";

export default async function OrderDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  // getOrderDetail checks the role again; neither check relies on the other.
  await requireRole("owner", "staff");

  const { id } = await params;
  const orderId = Number(id);
  // Out of `integer` range cannot name an order: a 404, not a database error.
  if (!isRowId(orderId)) notFound();

  const detail = await getOrderDetail(orderId);
  if (detail == null) notFound();

  const { order, actor } = detail;
  // P-089: a staff read of an order is itself recorded. Never throws.
  await recordStaffAccess({ id: actor.user.id, email: actor.user.email, role: actor.user.role }, "order", order.id, {
    ip: actor.ip ?? null,
  });
  const money = await getOrderMoney(order.id);

  const status = order.status as OrderStatus;
  const paymentStatus = order.paymentStatus as PaymentStatus;
  /* The status buttons move the work only. Taking money, giving it back and
     cancelling have forms of their own below; the first two are the owner's,
     and so is cancelling once money has been taken. A staff session is not
     offered those, and every action refuses them on the server too. */
  const transitions = orderWorkTransitions(status);
  const primary = transitions[0];
  // A pay-in-store reservation held back from Kaissa (never sent) is the website's to manage.
  const kaissaOwned = kaissaOwnsOrder(detail.kaissa, order.paymentMethod);
  const statusLocked =
    kaissaOwned
      ? "This order lives in Kaissa. Accept, fulfil, cancel and return it there — the website reads the status back, it never sets it."
      : detail.kaissaUnknown
        ? "Could not confirm whether Kaissa holds this order, so it cannot be changed from here right now. Reload the page; if this persists, check the database connection."
        : undefined;

  const closedOut = status === "cancelled" || status === "refunded";
  const remainingCents = Math.max(order.totalCents - order.refundedCents, 0);
  const taken = paymentTaken(order.paymentStatus);
  const payableAtCounter =
    statusLocked == null &&
    !closedOut &&
    !money.liveHold &&
    (order.paymentStatus === "unpaid" || order.paymentStatus === "voided" || order.paymentStatus === "authorised");
  const refundable = taken && remainingCents > 0 && !detail.kaissaUnknown;
  const canCancel = statusLocked == null && (ORDER_TRANSITIONS[status] ?? []).includes("cancelled");
  const cancelNeedsOwner = orderTransitionNeedsOwner("cancelled", order.paymentStatus);
  const restockLines: OrderRestockLine[] = money.restock.map((line) => ({
    lineId: line.lineId,
    sku: line.sku,
    name: line.name,
    qty: line.qty,
    restockable: line.restockable,
  }));
  const neverStarted = status === "pending" || status === "paid" || status === "scheduled";

  /* Web orders carry eco_fee_cents 0 by client decision: the Ontario tire
     recycling fee is taken at the counter, not online. The bill below says so
     in money, so nobody hands the tires over without collecting it. */
  const tireCount = detail.lines
    .filter((line) => line.kind === "tire")
    .reduce((total, line) => total + line.qty, 0);
  const ecoFeeToCollectCents = order.ecoFeeCents === 0 ? ecoFeeFor(tireCount) : 0;

  return (
    <>
      <PageHeader
        eyebrow="Order"
        title={order.reference}
        description={
          <>
            Placed {formatDayTime(order.placedAt)} · {formatDayGap(detail.now, order.placedAt)} ·{" "}
            {FULFILMENT_LABELS[order.fulfilment] ?? order.fulfilment}
          </>
        }
        actions={<OrderStatusPill status={order.status} />}
      />

      <StatGrid columns={4} className="mb-s-5">
        <StatTile label="Total charged" value={formatStoredCents(order.totalCents)} accent />
        <StatTile
          label="Discount given"
          value={order.discountTotalCents === 0 ? "—" : `−${formatStoredCents(order.discountTotalCents)}`}
          hint={
            order.discountTotalCents === 0
              ? "Nothing came off this one."
              : `${detail.discounts.length} ${detail.discounts.length === 1 ? "promotion" : "promotions"} applied`
          }
        />
        <StatTile
          label="Items"
          value={String(detail.lines.reduce((total, line) => total + line.qty, 0))}
          hint={`${tireCount} tires`}
        />
        {detail.cost ? (
          <StatTile
            label="Margin on goods"
            value={formatStoredCents(detail.cost.marginCents)}
            hint={`${formatBps(detail.cost.marginBps)} · cost ${formatStoredCents(detail.cost.costCents)}`}
          />
        ) : (
          <StatTile
            label="Payment"
            value={PAYMENT_STATUS_LABELS[paymentStatus] ?? order.paymentStatus}
            hint={
              order.paymentLast4 != null
                ? `•••• ${order.paymentLast4}`
                : (order.paymentMethod ?? "No payment recorded yet.")
            }
          />
        )}
      </StatGrid>

      <div className="grid gap-s-5 lg:grid-cols-[minmax(0,2fr)_minmax(300px,1fr)]">
        <div className="min-w-0">
          <Section title="What was sold" className="mt-0">
            <TableFrame>
              <Table minWidth={720}>
                <THead>
                  <tr>
                    <TickHead />
                    <TH>Item</TH>
                    <TH align="right">Qty</TH>
                    <TH align="right">Unit</TH>
                    <TH align="right">Line</TH>
                    <TH align="right">Discount</TH>
                    {actor.isOwner && <TH align="right">Cost</TH>}
                    <TH align="right">Charged</TH>
                  </tr>
                </THead>
                <TBody>
                  {detail.lines.map((line) => (
                    <TR key={line.id}>
                      <Tick />
                      <TD>
                        <RowLink href={`/admin/products/${line.sku}`}>{line.name}</RowLink>
                        <span className="mt-s-2 flex flex-wrap items-center gap-s-2">
                          <span className="font-mono text-[11px] text-steel">{line.sku}</span>
                          {line.sizeCode != null && (
                            <SpecBadge
                              label="Size"
                              value={
                                line.loadIndex != null && line.speedRating != null
                                  ? `${line.sizeCode} ${line.loadIndex}${line.speedRating}`
                                  : line.sizeCode
                              }
                              chamfered
                            />
                          )}
                        </span>
                      </TD>
                      <TD align="right" mono>
                        {line.qty}
                      </TD>
                      <MoneyTD muted>{formatStoredCents(line.unitPriceCents)}</MoneyTD>
                      <MoneyTD muted>{formatStoredCents(line.lineSubtotalCents)}</MoneyTD>
                      <MoneyTD muted={line.lineDiscountCents === 0}>
                        {line.lineDiscountCents === 0
                          ? "—"
                          : `−${formatStoredCents(line.lineDiscountCents)}`}
                      </MoneyTD>
                      {actor.isOwner && (
                        <MoneyTD muted>
                          {line.unitCostCents == null
                            ? "—"
                            : formatStoredCents(line.unitCostCents * line.qty)}
                        </MoneyTD>
                      )}
                      <MoneyTD>{formatStoredCents(line.lineTotalCents)}</MoneyTD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </TableFrame>
          </Section>

          <Section title="The bill" className="mt-s-5">
            <div className="chamfer-14 border border-edge bg-panel p-s-5">
              <dl className="flex flex-col gap-s-3">
                <BillRow label="Subtotal, before discount" value={formatStoredCents(order.subtotalCents)} />
                {detail.discounts.map((discount) => (
                  <BillRow
                    key={discount.id}
                    label={
                      <>
                        {discount.code != null && (
                          <span className="font-mono text-chrome">{discount.code} </span>
                        )}
                        {discount.promotionId == null ? (
                          discount.label
                        ) : (
                          <Link
                            href={`/admin/promotions/${discount.promotionId}`}
                            className="underline-offset-4 hover:text-torch hover:underline"
                          >
                            {discount.label}
                          </Link>
                        )}
                        {discount.sku != null && (
                          <span className="text-steel"> · {discount.sku}</span>
                        )}
                      </>
                    }
                    value={`−${formatStoredCents(discount.amountCents)}`}
                    tone="confirm"
                  />
                ))}
                {order.ecoFeeCents > 0 ? (
                  <BillRow
                    label="Tire recycling fee"
                    value={formatStoredCents(order.ecoFeeCents)}
                    hint="Charged per tire, itself taxable."
                  />
                ) : ecoFeeToCollectCents > 0 ? (
                  <BillRow
                    label="Tire recycling fee — to collect in store"
                    value={formatStoredCents(ecoFeeToCollectCents)}
                    hint={
                      <>
                        <span className="font-mono text-chrome">
                          {tireCount} × {formatStoredCents(ECO_FEE_CENTS_PER_TIRE)}
                        </span>{" "}
                        plus HST. It is not in the total below and was not charged online — take
                        it at the counter.
                      </>
                    }
                    tone="collect"
                  />
                ) : null}
                <BillRow label="HST 13%" value={formatStoredCents(order.taxCents)} />
                <BillRow label="Total" value={formatStoredCents(order.totalCents)} emphasis />
                {detail.refunds.map((refund) => (
                  <BillRow
                    key={`refund-${refund.id}`}
                    label={`Refund · ${refund.method.replace(/_/g, " ")} · ${formatDay(refund.createdAt)}`}
                    hint={`${refund.reason}${refund.restocked ? " · tires restocked" : ""}${
                      refund.recordedByEmail == null ? "" : ` · ${refund.recordedByEmail}`
                    }`}
                    value={`−${formatStoredCents(refund.amountCents)}`}
                  />
                ))}
                {order.refundedCents > 0 && (
                  <BillRow
                    label="Kept after refunds"
                    value={formatStoredCents(order.totalCents - order.refundedCents)}
                    emphasis
                  />
                )}
              </dl>
              <p className="mt-s-4 border-t border-edge pt-s-3 text-small text-steel">
                Payment:{" "}
                <span className="font-mono text-chrome">
                  {PAYMENT_STATUS_LABELS[paymentStatus] ?? order.paymentStatus}
                </span>
                {order.paymentMethod != null && ` · ${order.paymentMethod.replace(/_/g, " ")}`}
                {order.paidAt != null && ` · ${formatDayTime(order.paidAt)}`}
              </p>

              {order.installationCents > 0 && (
                <p className="mt-s-4 border-t border-edge pt-s-3 text-small text-steel">
                  {formatStoredCents(order.installationCents)} of the subtotal is installation labour.
                  It is a breakout of what is already in the lines above, not an extra charge.
                </p>
              )}
            </div>
          </Section>

          {order.notes != null && (
            <Section title="Customer's note" className="mt-s-5">
              <div className="chamfer-14 border border-edge bg-panel p-s-5">
                {/* What the customer typed at checkout. Theirs, so it is not editable here. */}
                <p className="whitespace-pre-wrap break-words text-small text-chrome">{order.notes}</p>
              </div>
            </Section>
          )}

          <Section
            title="Internal note"
            description="Internal: not shown on the customer's pages. A customer who downloads their data or asks for it will see it. Their own checkout note is above, unchanged."
            className="mt-s-5"
          >
            <div className="chamfer-14 border border-edge bg-panel p-s-5">
              <NoteEditor action={updateOrderNotes} orderId={order.id} notes={order.staffNote} />
            </div>
          </Section>

          <Section
            title="History"
            description="Every status change, who made it and when."
            className="mt-s-5"
          >
            {detail.history.length === 0 ? (
              <div className="chamfer-14 border border-edge bg-panel px-s-5 py-s-4">
                <p className="text-small text-steel">
                  Nothing logged against this order yet. The next change will appear here.
                </p>
              </div>
            ) : (
              <ol className="chamfer-14 border border-edge bg-panel">
                {detail.history.map((entry) => (
                  <li
                    key={entry.id}
                    className="border-b border-edge px-s-5 py-s-3 last:border-b-0"
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-s-3">
                      <span className="text-small text-chrome">{entry.summary}</span>
                      <span className="font-mono text-[11px] text-steel">
                        {formatDayTime(entry.occurredAt)}
                      </span>
                    </div>
                    <p className="mt-s-1 font-mono text-[11px] text-steel">
                      {entry.actorEmail ?? "system"}
                      {entry.actorRole == null ? "" : ` · ${entry.actorRole}`}
                    </p>
                  </li>
                ))}
              </ol>
            )}
          </Section>
        </div>

        {/* ─────────────────────────────────────────────────── the rail ── */}
        <div className="flex min-w-0 flex-col gap-s-5">
          <Panel title="Move it along">
            <StatusActions
              action={advanceOrderStatus}
              idName="orderId"
              id={order.id}
              size="md"
              primary={primary}
              options={transitions.map((next) => ({
                value: next,
                label: ORDER_TRANSITION_VERBS[next],
              }))}
              emptyMessage={
                closedOut
                  ? `${ORDER_STATUS_LABELS[status]} is the end of the road for this order.`
                  : status === "fulfilled"
                    ? "The work is done. A return is recorded as a refund below."
                    : "Nothing left to move here."
              }
              disabledReason={statusLocked}
            />
            {statusLocked == null && !closedOut && !taken && order.paymentStatus !== "authorised" && (
              <p className="mt-s-4 text-small text-steel">
                Not paid yet. The work can go ahead; the money is still owed until it is taken at the counter.
              </p>
            )}
          </Panel>

          <Panel title="Money">
            <div className="flex flex-col gap-s-4">
              <div className="flex flex-wrap items-baseline justify-between gap-s-3">
                <StatusPill
                  label={PAYMENT_STATUS_LABELS[paymentStatus] ?? order.paymentStatus}
                  tone={PAYMENT_STATUS_TONES[paymentStatus] ?? "neutral"}
                />
                <span className="font-mono text-mono-spec text-chrome">
                  {taken
                    ? `${formatStoredCents(remainingCents)} kept`
                    : closedOut
                      ? "Nothing owed"
                      : `${formatStoredCents(order.totalCents)} owed`}
                </span>
              </div>

              <PaymentHistory payments={money.payments} />

              {kaissaOwned ? (
                <p className="text-small text-steel">
                  Kaissa holds this order: money taken at the Kaissa till is recorded and refunded there.
                  Only money this website took can be refunded here.
                </p>
              ) : (
                detail.kaissa != null && (
                  <p className="text-small text-steel">
                    A pay-in-store reservation, held back from Kaissa and never sent. It is managed here; write the
                    sale up at the Kaissa till as well when the customer pays.
                  </p>
                )
              )}

              {actor.isOwner ? (
                <>
                  {payableAtCounter && (
                    <div className="border-t border-edge pt-s-4">
                      <OrderMarkPaidForm
                        action={markOrderPaid}
                        orderId={order.id}
                        collection={counterCollection(order.totalCents, order.ecoFeeCents, tireCount)}
                      />
                    </div>
                  )}
                  {money.liveHold && !closedOut && (
                    <p className="border-t border-edge pt-s-4 text-small text-steel">
                      A card hold is still live on this order. It is captured or released by the order flow; it
                      cannot also be paid at the counter.
                    </p>
                  )}
                  {refundable && (
                    <div className="border-t border-edge pt-s-4">
                      <p className="mb-s-3 font-mono text-mono-label uppercase text-steel">Refund</p>
                      <OrderRefundForm
                        action={refundOrder}
                        orderId={order.id}
                        remainingCents={remainingCents}
                        restock={kaissaOwned ? [] : restockLines}
                        fitted={money.fitted}
                        restockDefault={false}
                        restockHint={
                          status === "fulfilled" || status === "in_service"
                            ? "Only tires that came back unfitted go back on sale. A fitted tire stays off the shelf, refund or not."
                            : "Enter the tires physically returned to the rack, if any. A price adjustment restocks nothing."
                        }
                      />
                    </div>
                  )}
                </>
              ) : (
                (payableAtCounter || refundable) && (
                  <p className="border-t border-edge pt-s-4 text-small text-steel">
                    Taking payment and refunds are the owner&rsquo;s to record. Take the money at the till and
                    ask the owner to mark it here.
                  </p>
                )
              )}
            </div>
          </Panel>

          {actor.isOwner &&
            closedOut &&
            !kaissaOwned &&
            !money.fitted &&
            restockLines.some((line) => line.restockable > 0) && (
              <Panel title="Return goods to stock">
                <OrderReturnGoodsForm action={returnOrderGoods} orderId={order.id} restock={restockLines} />
              </Panel>
            )}

          {canCancel && (
            <Panel title="Cancel">
              {cancelNeedsOwner && !actor.isOwner ? (
                <p className="text-small text-steel">
                  Money has been taken on this order, so cancelling it is the owner&rsquo;s call.
                </p>
              ) : (
                <OrderCancelForm
                  action={cancelOrder}
                  orderId={order.id}
                  restock={restockLines}
                  fitted={money.fitted}
                  restockDefault={neverStarted}
                  restockHint={
                    neverStarted
                      ? "Tires that never left the shop go back on sale. Set anything already fitted to 0."
                      : "This order is in service: restock only tires that never went on the car."
                  }
                  refundableCents={actor.isOwner && taken ? remainingCents : null}
                />
              )}
            </Panel>
          )}

          {detail.kaissa != null && <KaissaOrderPanel kaissa={detail.kaissa} owned={kaissaOwned} />}

          <Panel title="Customer">
            {detail.customer == null ? (
              <div className="flex flex-col gap-s-3">
                <DataPoint label="Name" value={order.name} />
                <DataPoint label="Email" value={order.email} mono />
                {order.phone != null && <DataPoint label="Phone" value={order.phone} mono />}
                <p className="text-small text-steel">
                  Guest checkout — no account behind this order.
                </p>
              </div>
            ) : (
              <div className="flex flex-col gap-s-3">
                <DataPoint
                  label="Name"
                  value={
                    <RowLink href={`/admin/customers/${detail.customer.id}`}>
                      {detail.customer.name}
                    </RowLink>
                  }
                />
                <DataPoint label="Email" value={detail.customer.email} mono />
                {detail.customer.phone != null && (
                  <DataPoint label="Phone" value={detail.customer.phone} mono />
                )}
                <DataPoint
                  label="History"
                  value={`${detail.customer.orderCount} orders · ${formatStoredCents(detail.customer.lifetimeCents)}`}
                  mono
                />
                {detail.customer.accountType === "trade" && (
                  <p className="text-small text-steel">Trade account, net 30.</p>
                )}
                {detail.customer.notes != null && (
                  <p className="text-small text-steel">{detail.customer.notes}</p>
                )}
              </div>
            )}
          </Panel>

          {detail.vehicle != null && (
            <Panel title="Vehicle">
              <div className="flex flex-col gap-s-3">
                <DataPoint
                  label="Car"
                  value={`${detail.vehicle.year} ${detail.vehicle.make} ${detail.vehicle.model}${
                    detail.vehicle.trim == null ? "" : ` ${detail.vehicle.trim}`
                  }`}
                />
                {detail.vehicle.sizeCode != null && (
                  <SpecBadge label="Fitment" value={detail.vehicle.sizeCode} chamfered />
                )}
                {detail.vehicle.plate != null && (
                  <DataPoint label="Plate" value={detail.vehicle.plate} mono />
                )}
              </div>
            </Panel>
          )}

          <Panel title="Fulfilment">
            <div className="flex flex-col gap-s-3">
              <DataPoint
                label="Method"
                value={FULFILMENT_LABELS[order.fulfilment] ?? order.fulfilment}
              />
              {detail.address != null && (
                <DataPoint
                  label="Address"
                  value={
                    <>
                      {detail.address.line1}
                      {detail.address.line2 == null ? "" : `, ${detail.address.line2}`}
                      <br />
                      {detail.address.city}, {detail.address.province}{" "}
                      <span className="font-mono">{detail.address.postalCode}</span>
                    </>
                  }
                />
              )}
              {detail.appointments.length === 0 ? (
                <p className="text-small text-steel">No bay booked against this order.</p>
              ) : (
                detail.appointments.map((appointment) => (
                  <div key={appointment.id} className="border-t border-edge pt-s-3">
                    <div className="flex items-baseline justify-between gap-s-3">
                      <span className="text-small text-chrome">
                        {APPOINTMENT_TYPE_LABELS[appointment.type] ?? appointment.type}
                      </span>
                      <AppointmentStatusPill status={appointment.status} />
                    </div>
                    <p className="mt-s-1 font-mono text-[11px] text-steel">
                      {appointment.reference} · {formatDay(appointment.startsAt)}{" "}
                      {formatClock(appointment.startsAt)} · bay {appointment.bay}
                    </p>
                    {appointment.customerNote != null && (
                      <p className="mt-s-2 text-small text-steel">
                        “{appointment.customerNote}”
                      </p>
                    )}
                  </div>
                ))
              )}
            </div>
          </Panel>

          {detail.storage.length > 0 && (
            <Panel title="Storage">
              <div className="flex flex-col gap-s-3">
                {detail.storage.map((contract) => (
                  <div key={contract.id}>
                    <div className="flex items-baseline justify-between gap-s-3">
                      <span className="font-mono text-mono-spec text-chrome">{contract.bay}</span>
                      <StorageStatusPill status={contract.status} />
                    </div>
                    <p className="mt-s-1 font-mono text-[11px] text-steel">
                      {contract.reference} · ends {formatDay(contract.endsAt)}
                    </p>
                    {contract.tireDescription != null && (
                      <p className="mt-s-1 text-small text-steel">{contract.tireDescription}</p>
                    )}
                  </div>
                ))}
              </div>
            </Panel>
          )}

          <Panel title="Record">
            <div className="flex flex-col gap-s-3">
              <DataPoint label="Placed" value={formatDayTime(order.placedAt)} mono />
              <DataPoint
                label="Payment"
                value={
                  <StatusPill
                    label={PAYMENT_STATUS_LABELS[paymentStatus] ?? order.paymentStatus}
                    tone={PAYMENT_STATUS_TONES[paymentStatus] ?? "neutral"}
                  />
                }
              />
              {order.paidAt != null && (
                <DataPoint label="Paid" value={formatDayTime(order.paidAt)} mono />
              )}
              {order.fulfilledAt != null && (
                <DataPoint label="Fulfilled" value={formatDayTime(order.fulfilledAt)} mono />
              )}
              {order.cancelledAt != null && (
                <DataPoint label="Closed out" value={formatDayTime(order.cancelledAt)} mono />
              )}
              {order.personalDataErasedAt != null && (
                <DataPoint
                  label="Contact details erased"
                  value={formatDayTime(order.personalDataErasedAt)}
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

/* ────────────────────────────────────────────────────────────────────────────
   Kaissa

   Everything on this panel is read-only, and says so. The website authorises
   and captures the payment, and hands Kaissa the order; from there the shop
   accepts, fulfils, cancels or returns it at the till, and the website only
   reads the answer back. `lastRequestId` is here because it is the one string
   Kaissa's own admin asks for when something needs looking up on their side.
   ──────────────────────────────────────────────────────────────────────────*/

const KAISSA_DELIVERY_LABELS: Record<string, string> = {
  pending: "Waiting to reach Kaissa",
  sent: "Delivered to Kaissa",
  refused: "Refused by Kaissa",
  failed: "Delivery failed",
  abandoned: "Abandoned",
};

const KAISSA_DELIVERY_TONES: Record<string, StatusTone> = {
  pending: "attention",
  sent: "good",
  refused: "attention",
  failed: "attention",
  abandoned: "dead",
};

const PAYMENT_STATE_LABELS: Record<string, string> = {
  authorised: "Authorised, not captured",
  captured: "Captured",
  voided: "Voided",
  refunded: "Refunded",
  failed: "Failed",
};

const PAYMENT_STATE_TONES: Record<string, StatusTone> = {
  authorised: "attention",
  captured: "good",
  voided: "dead",
  refunded: "dead",
  failed: "attention",
};

/** kaissaStatusLabel speaks the storefront's three tones; admin speaks four. */
const KAISSA_TONE: Record<"neutral" | "confirm" | "attention", StatusTone> = {
  neutral: "neutral",
  confirm: "good",
  attention: "attention",
};

function KaissaOrderPanel({ kaissa, owned }: { kaissa: KaissaOrderView; owned: boolean }) {
  const status = kaissa.kaissaStatus == null ? null : kaissaStatusLabel(kaissa.kaissaStatus);
  const errors = kaissa.exceptions.filter((entry) => entry.severity === "error");

  return (
    <Panel title="Kaissa">
      <div className="flex flex-col gap-s-3">
        <div className="flex flex-wrap items-center gap-s-2">
          <StatusPill
            label={KAISSA_DELIVERY_LABELS[kaissa.state] ?? kaissa.state}
            tone={KAISSA_DELIVERY_TONES[kaissa.state] ?? "neutral"}
          />
          {status != null && (
            <StatusPill label={status.label} tone={KAISSA_TONE[status.tone]} />
          )}
          {kaissa.payment != null && (
            <StatusPill
              label={PAYMENT_STATE_LABELS[kaissa.payment.state] ?? kaissa.payment.state}
              tone={PAYMENT_STATE_TONES[kaissa.payment.state] ?? "neutral"}
            />
          )}
        </div>

        <DataPoint label="Order number" value={kaissa.orderNumber ?? "Not issued yet"} mono />
        <DataPoint label="External order id" value={kaissa.externalOrderId} mono />

        {kaissa.payment != null && (
          <DataPoint
            label="Payment"
            value={
              <>
                <span className="font-mono text-mono-spec">
                  {formatStoredCents(kaissa.payment.amountCents)}
                </span>
                <span className="mt-s-1 block font-mono text-[11px] text-steel">
                  {kaissa.payment.reference}
                </span>
              </>
            }
          />
        )}

        {kaissa.statusCheckedAt != null && (
          <DataPoint label="Status last read" value={formatDayTime(kaissa.statusCheckedAt)} mono />
        )}

        {kaissa.lastErrorCode != null && (
          <div className="border-t border-edge pt-s-3">
            <p className="font-mono text-mono-label uppercase text-steel">Last failure</p>
            <p className="mt-s-1 font-mono text-[13px] text-chrome">
              {kaissa.lastErrorCode}
              {kaissa.lastHttpStatus != null && (
                <span className="text-steel"> · HTTP {kaissa.lastHttpStatus}</span>
              )}
            </p>
            {kaissa.lastUserMessage != null && (
              <p className="mt-s-2 text-small text-steel">{kaissa.lastUserMessage}</p>
            )}
            {kaissa.lastRequestId != null && (
              <p className="mt-s-2 font-mono text-[11px] text-steel">
                requestId {kaissa.lastRequestId} — quote this to Kaissa.
              </p>
            )}
            <p className="mt-s-2 font-mono text-[11px] text-steel">
              {kaissa.attempts} {kaissa.attempts === 1 ? "attempt" : "attempts"}
              {kaissa.nextAttemptAt != null && ` · next ${formatDayTime(kaissa.nextAttemptAt)}`}
            </p>
          </div>
        )}

        {kaissa.exceptions.length > 0 && (
          <div className="border-t border-edge pt-s-3">
            <p className="font-mono text-mono-label uppercase text-steel">
              Exceptions ({errors.length} to act on)
            </p>
            <ul className="mt-s-2 flex flex-col gap-s-2">
              {kaissa.exceptions.map((entry, index) => (
                <li key={`${entry.kind}-${index}`}>
                  <span
                    className={
                      entry.severity === "error"
                        ? "font-mono text-[11px] uppercase tracking-[0.12em] text-torch"
                        : "font-mono text-[11px] uppercase tracking-[0.12em] text-steel"
                    }
                  >
                    {entry.kind}
                  </span>
                  <span className="mt-s-1 block text-small text-steel">{entry.detail}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        <p className="border-t border-edge pt-s-3 text-small text-steel">
          {owned
            ? "Status changes happen in Kaissa. This page reads it back; it cannot set it."
            : "Held back on purpose: a pay-in-store reservation is never sent to Kaissa, so this page manages its status."}
        </p>
      </div>
    </Panel>
  );
}

const PROVIDER_LABELS: Record<string, string> = {
  in_store: "At the counter",
  simulated: "Card (test)",
  stripe: "Card",
};

/** Every payment row on the order, oldest first: what was held, taken, released or given back. */
function PaymentHistory({ payments }: { payments: OrderPaymentRow[] }) {
  if (payments.length === 0) {
    return <p className="text-small text-steel">No payment recorded against this order yet.</p>;
  }
  return (
    <ol className="flex flex-col gap-s-3">
      {payments.map((payment) => (
        <li key={payment.id} className="border-t border-edge pt-s-3 first:border-t-0 first:pt-0">
          <div className="flex flex-wrap items-baseline justify-between gap-s-3">
            <span className="text-small text-chrome">{PROVIDER_LABELS[payment.provider] ?? payment.provider}</span>
            <span className="font-mono text-[13px] text-chrome">{formatStoredCents(payment.amountCents)}</span>
          </div>
          <div className="mt-s-1 flex flex-wrap items-center gap-s-2">
            <StatusPill
              label={PAYMENT_STATE_LABELS[payment.state] ?? payment.state}
              tone={PAYMENT_STATE_TONES[payment.state] ?? "neutral"}
            />
            <span className="font-mono text-[11px] text-steel">
              {formatDayTime(payment.capturedAt ?? payment.voidedAt ?? payment.authorisedAt ?? payment.createdAt)}
            </span>
          </div>
          <p className="mt-s-1 break-all font-mono text-[11px] text-steel">{payment.reference}</p>
          {payment.voidReason != null && <p className="mt-s-1 text-small text-steel">{payment.voidReason}</p>}
        </li>
      ))}
    </ol>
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
 * `tone="collect"` is the one row on this page that is not a record of money
 * already taken but an instruction to take some: the torch rule and the size
 * of the figure are there so a counter hand cannot read past it.
 */
function BillRow({
  label,
  value,
  hint,
  tone,
  emphasis = false,
}: {
  label: React.ReactNode;
  value: string;
  hint?: React.ReactNode;
  tone?: "confirm" | "collect";
  emphasis?: boolean;
}) {
  const collect = tone === "collect";
  return (
    <div
      className={
        collect
          ? "flex flex-wrap items-baseline justify-between gap-s-4 border-l-2 border-torch bg-panel-2 py-s-2 pr-s-3 pl-s-3"
          : emphasis
            ? "flex flex-wrap items-baseline justify-between gap-s-4 border-t border-edge pt-s-3"
            : "flex flex-wrap items-baseline justify-between gap-s-4"
      }
    >
      <dt
        className={
          collect
            ? "min-w-0 flex-1 text-body text-chrome"
            : emphasis
              ? "text-body text-chrome"
              : "text-small text-steel"
        }
      >
        {label}
        {hint != null && <span className="mt-s-1 block text-small text-steel">{hint}</span>}
      </dt>
      <dd
        className={
          collect
            ? "shrink-0 font-mono text-subhead text-torch"
            : emphasis
              ? "font-mono text-subhead text-chrome"
              : tone === "confirm"
                ? "font-mono text-[13px] text-confirm"
                : "font-mono text-[13px] text-chrome"
        }
      >
        {value}
      </dd>
    </div>
  );
}
