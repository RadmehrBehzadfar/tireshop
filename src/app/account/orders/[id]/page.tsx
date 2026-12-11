import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { formatDay, formatDayTime, specLine, vehicleLabel } from "@/components/auth/format";
import {
  AppointmentStatusChip,
  OrderStatusChip,
  storageStatusLabel,
} from "@/components/auth/StatusChip";
import { requestOrderCancellation } from "@/app/(shop)/actions";
import { workNotStarted } from "@/app/(shop)/checkout/reservations";
import { Button, Card, Chip, Rule, SpecBadge } from "@/components/ui";
import {
  addresses,
  appointments,
  db,
  orderDiscounts,
  orderLines,
  orders,
  schema,
  storageContracts,
  vehicles,
} from "@/db";
import { requireUser } from "@/lib/auth/session";
import { isKaissaEnabled } from "@/lib/kaissa/config";
import { refreshOrderStatus } from "@/lib/kaissa/order-sync";
import { kaissaStatusLabel } from "@/lib/kaissa/status";
import { log } from "@/lib/platform/log";
import { ECO_FEE_CENTS_PER_TIRE, HST_RATE, formatCents } from "@/lib/money";
import { and, asc, eq } from "drizzle-orm";

/** Mirrors CUSTOMER_CANCELLABLE in src/app/(shop)/actions.ts, which cannot export it ("use server"). */
const SELF_CANCELLABLE = ["pending", "scheduled"] as const;

export const metadata: Metadata = {
  title: "Order",
  robots: { index: false, follow: false },
};

const FULFILMENT_LABEL: Record<string, string> = {
  install: "Mounted and balanced here",
  pickup: "Picked up at the shop",
  ship: "Shipped",
  storage: "Straight into storage",
};

const CARD_LABEL: Record<string, string> = {
  visa: "Visa",
  mastercard: "Mastercard",
  amex: "American Express",
  debit: "Debit",
  cash: "Cash",
  interac: "Interac",
  demo: "Demo checkout",
  simulated: "Demo checkout",
};

const STATUS_TONE = {
  neutral: "text-chrome",
  confirm: "text-confirm",
  attention: "text-torch",
} as const;

/**
 * The shop's own record of this order, refreshed when the customer opens the
 * page (spec section 6.5). The website never changes a Kaissa status: staff
 * accept, fulfil, cancel and return at the till, and this only reads it back.
 */
async function readKaissaOrder(orderId: number) {
  if (!isKaissaEnabled()) return null;
  const [row] = await db
    .select()
    .from(schema.kaissaOrders)
    .where(eq(schema.kaissaOrders.orderId, orderId))
    .limit(1);
  if (!row) return null;

  if (row.state === "sent") {
    try {
      const { changed } = await refreshOrderStatus(row.id);
      if (changed) {
        const [fresh] = await db
          .select()
          .from(schema.kaissaOrders)
          .where(eq(schema.kaissaOrders.id, row.id))
          .limit(1);
        return fresh ?? row;
      }
    } catch (error) {
      // Ids only: a database error's message carries its bound parameters.
      log.error("account.kaissa_refresh_failed", error, { orderId });
    }
  }
  return row;
}

export default async function OrderDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const user = await requireUser();
  const { id } = await params;

  const orderId = Number(id);
  if (!Number.isInteger(orderId) || orderId <= 0) notFound();

  /* The ownership test is a term in the WHERE clause, not a check run on the
     row after it comes back. Guessing another customer's order id returns
     zero rows and a 404 — there is no code path where somebody else's order
     is loaded into memory and then hidden. */
  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.userId, user.id)))
    .limit(1);

  if (!order) notFound();

  const [lines, discounts, storageRows, appointmentRows] =
    await Promise.all([
      db
        .select()
        .from(orderLines)
        .where(eq(orderLines.orderId, order.id))
        .orderBy(asc(orderLines.id)),

      db
        .select()
        .from(orderDiscounts)
        .where(eq(orderDiscounts.orderId, order.id))
        .orderBy(asc(orderDiscounts.id)),

      db
        .select({
          id: storageContracts.id,
          reference: storageContracts.reference,
          bay: storageContracts.bay,
          status: storageContracts.status,
          season: storageContracts.season,
          endsAt: storageContracts.endsAt,
        })
        .from(storageContracts)
        .where(
          and(
            eq(storageContracts.orderId, order.id),
            eq(storageContracts.userId, user.id),
          ),
        )
        .orderBy(asc(storageContracts.endsAt)),

      db
        .select({
          id: appointments.id,
          reference: appointments.reference,
          status: appointments.status,
          startsAt: appointments.startsAt,
          bay: appointments.bay,
          type: appointments.type,
        })
        .from(appointments)
        .where(
          and(eq(appointments.orderId, order.id), eq(appointments.userId, user.id)),
        )
        .orderBy(asc(appointments.startsAt)),
    ]);

  /* Both of these are scoped to the session user as well as to the id on the
     order, so a hand-edited order row pointing at somebody else's vehicle or
     address still cannot leak it. */
  const vehicle = order.vehicleId
    ? ((
        await db
          .select()
          .from(vehicles)
          .where(and(eq(vehicles.id, order.vehicleId), eq(vehicles.userId, user.id)))
          .limit(1)
      )[0] ?? null)
    : null;

  const address = order.addressId
    ? ((
        await db
          .select()
          .from(addresses)
          .where(and(eq(addresses.id, order.addressId), eq(addresses.userId, user.id)))
          .limit(1)
      )[0] ?? null)
    : null;

  const tireQty = lines
    .filter((line) => line.kind === "tire")
    .reduce((total, line) => total + line.qty, 0);

  const kaissaRow = await readKaissaOrder(order.id);
  const kaissaStatus = kaissaRow?.kaissaStatus ? kaissaStatusLabel(kaissaRow.kaissaStatus) : null;

  /* One cancellation request per order. The row in the outbox is the record
     that the shop has been told, so the page reads it back rather than
     keeping a flag of its own. */
  const [cancelRequest] = kaissaRow
    ? await db
        .select({ id: schema.emailOutbox.id, createdAt: schema.emailOutbox.createdAt })
        .from(schema.emailOutbox)
        .where(
          and(
            eq(schema.emailOutbox.orderId, order.id),
            eq(schema.emailOutbox.kind, "customer_cancel_request"),
          ),
        )
        .limit(1)
    : [];

  /* An unpaid reservation the website still owns (no Kaissa record, or a held
     pay-in-store one that was never sent) the customer can cancel outright:
     requestOrderCancellation frees the bay and restocks the tires in one go.
     The same rule as the action's, so the button never promises what the
     server will refuse. */
  const websiteOwned = kaissaRow == null || (kaissaRow.state === "pending" && kaissaRow.paymentId == null);
  const selfCancellable =
    websiteOwned &&
    (SELF_CANCELLABLE as readonly string[]).includes(order.status) &&
    order.paymentStatus === "unpaid" &&
    // Nothing started: every booking still ahead and not checked in, no set on a rack.
    workNotStarted(appointmentRows, storageRows);

  const cancellable =
    !websiteOwned &&
    kaissaRow != null &&
    kaissaRow.kaissaStatus !== "cancelled" &&
    kaissaRow.kaissaStatus !== "returned" &&
    kaissaRow.kaissaStatus !== "fulfilled";

  /* The stored totals are the source of truth — they are what the customer
     was charged. This recomputation is only used to flag a row that no longer
     reconciles, which on a demo means somebody edited the database by hand. */
  const recomputed =
    order.subtotalCents - order.discountTotalCents + order.ecoFeeCents + order.taxCents;
  const reconciles = recomputed === order.totalCents;

  const timeline = [
    { label: "Placed", at: order.placedAt },
    { label: "Paid", at: order.paidAt },
    { label: "Fulfilled", at: order.fulfilledAt },
    { label: "Cancelled", at: order.cancelledAt },
  ].filter((entry): entry is { label: string; at: number } => typeof entry.at === "number");

  return (
    <div className="flex flex-col gap-s-6">
      <Link
        href="/account/orders"
        className="font-mono text-mono-label uppercase text-steel hover:text-chrome"
      >
        &larr; All orders
      </Link>

      <header className="flex flex-col gap-s-3">
        <span className="font-mono text-mono-label uppercase text-steel">
          Order
        </span>
        <div className="flex flex-wrap items-center gap-s-4">
          <h1 className="font-mono text-[32px] font-medium leading-[36px] tracking-[0.01em] text-chrome">
            {order.reference}
          </h1>
          <OrderStatusChip status={order.status} />
        </div>
        <Rule kind="accent" />
        <p className="text-small text-steel">
          Placed {formatDayTime(order.placedAt)} ·{" "}
          {FULFILMENT_LABEL[order.fulfilment] ?? order.fulfilment}
        </p>
      </header>

      {selfCancellable ? (
        <Card padding="s-6" className="flex flex-col gap-s-3">
          <h2 className="text-subhead normal-case text-chrome">Changed your mind?</h2>
          <p className="max-w-[56ch] text-small text-steel">
            Nothing has been paid, so you can cancel this reservation yourself. Your bay is released and
            the tires go back on the shelf straight away. It cannot be undone, but you can always book
            again.
          </p>
          <form action={requestOrderCancellation}>
            <input type="hidden" name="orderId" value={order.id} />
            <Button type="submit" variant="secondary" size="sm">
              Cancel this reservation
            </Button>
          </form>
        </Card>
      ) : null}

      {kaissaRow ? (
        <Card padding="s-6" className="flex flex-col gap-s-3">
          <div className="flex flex-wrap items-baseline justify-between gap-s-3">
            <h2 className="text-subhead normal-case text-chrome">At the shop</h2>
            {kaissaRow.kaissaOrderNumber ? (
              <SpecBadge label="Shop order" value={kaissaRow.kaissaOrderNumber} chamfered />
            ) : null}
          </div>
          <Rule />
          {kaissaStatus ? (
            <p className={`font-mono text-mono-spec ${STATUS_TONE[kaissaStatus.tone]}`}>
              {kaissaStatus.label}
            </p>
          ) : (
            <p className="font-mono text-mono-spec text-steel">Being confirmed</p>
          )}
          <p className="max-w-[56ch] text-small text-steel">
            {kaissaStatus == null
              ? "We have your order and we are passing it to the shop's counter system. We will email you if that takes longer than it should."
              : kaissaRow.kaissaStatus === "received"
                ? "The shop has it. Staff accept it at the counter, usually the same morning."
                : kaissaRow.kaissaStatus === "accepted"
                  ? "Accepted, and your tires are set aside for this order."
                  : kaissaRow.kaissaStatus === "fulfilled"
                    ? "Done and handed over."
                    : "The shop changed this order. Call us and we will explain exactly what happened and what you are owed."}
          </p>

          {cancelRequest ? (
            <p className="border-l-2 border-torch pl-s-4 text-small text-steel">
              You asked us to cancel this on {formatDay(cancelRequest.createdAt)}. The shop has the
              request; the status above changes once staff cancel it at the counter, and any refund
              follows that.
            </p>
          ) : cancellable ? (
            <form action={requestOrderCancellation} className="flex flex-col items-start gap-s-3">
              <input type="hidden" name="orderId" value={order.id} />
              <p className="max-w-[56ch] text-small text-steel">
                Changed your mind? We cannot cancel it from here — the counter does that. Ask, and
                the shop gets the message with your order number on it.
              </p>
              <label
                htmlFor="cancel-reason"
                className="font-mono text-mono-label uppercase text-steel"
              >
                Why, if you like
              </label>
              <span className="w-full max-w-[46ch] focus-within:outline-2 focus-within:outline-torch focus-within:outline-offset-2">
                <textarea
                  id="cancel-reason"
                  name="reason"
                  rows={2}
                  maxLength={300}
                  className="w-full border border-edge bg-void px-s-3 py-s-2 chamfer-8 text-body text-chrome outline-none focus:border-steel"
                />
              </span>
              <Button type="submit" variant="secondary" size="sm">
                Ask the shop to cancel
              </Button>
            </form>
          ) : null}
        </Card>
      ) : null}

      <div className="grid grid-cols-1 gap-s-4 lg:grid-cols-[1.6fr_1fr]">
        {/* ── what was bought ─────────────────────────────────────────── */}
        <Card padding="none">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[600px] border-collapse text-left">
              <thead>
                <tr className="border-b border-edge">
                  <th
                    scope="col"
                    className="px-s-5 py-s-3 font-mono text-mono-label uppercase text-steel"
                  >
                    Item
                  </th>
                  <th
                    scope="col"
                    className="px-s-5 py-s-3 text-right font-mono text-mono-label uppercase text-steel"
                  >
                    Qty
                  </th>
                  <th
                    scope="col"
                    className="px-s-5 py-s-3 text-right font-mono text-mono-label uppercase text-steel"
                  >
                    Each
                  </th>
                  <th
                    scope="col"
                    className="px-s-5 py-s-3 text-right font-mono text-mono-label uppercase text-steel"
                  >
                    Line
                  </th>
                </tr>
              </thead>
              <tbody>
                {lines.map((line) => {
                  const spec = specLine(line);
                  return (
                    <tr key={line.id} className="border-b border-edge last:border-b-0">
                      <td className="px-s-5 py-s-4 align-top">
                        <div className="flex flex-col gap-s-2">
                          <span className="text-body text-chrome">{line.name}</span>
                          <div className="flex flex-wrap items-center gap-s-2">
                            <span className="font-mono text-[12px] leading-[16px] text-steel">
                              {line.sku}
                            </span>
                            {spec && <SpecBadge label="Size" value={spec} chamfered />}
                            {line.kind === "service" && <Chip>Service</Chip>}
                          </div>
                        </div>
                      </td>
                      <td className="px-s-5 py-s-4 text-right align-top font-mono text-mono-spec text-chrome">
                        {line.qty}
                      </td>
                      <td className="px-s-5 py-s-4 text-right align-top font-mono text-mono-spec text-steel">
                        {formatCents(line.unitPriceCents)}
                      </td>
                      <td className="px-s-5 py-s-4 text-right align-top">
                        <span className="block font-mono text-mono-spec text-chrome">
                          {formatCents(line.lineTotalCents)}
                        </span>
                        {line.lineDiscountCents > 0 && (
                          <span className="block font-mono text-[12px] leading-[16px] text-confirm">
                            &minus;{formatCents(line.lineDiscountCents)}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>

        {/* ── the money ───────────────────────────────────────────────── */}
        <Card padding="s-6" className="flex h-fit flex-col gap-s-3">
          <h2 className="text-subhead normal-case text-chrome">Breakdown</h2>
          <Rule />

          <MoneyRow label="Subtotal" value={formatCents(order.subtotalCents)} />

          {order.installationCents > 0 && (
            <MoneyRow
              label="of which installation"
              value={formatCents(order.installationCents)}
              muted
            />
          )}

          {discounts.map((discount) => (
            <MoneyRow
              key={discount.id}
              label={discount.label}
              sublabel={discount.code ? `code ${discount.code}` : "automatic"}
              value={`−${formatCents(discount.amountCents)}`}
              tone="discount"
            />
          ))}

          {discounts.length === 0 && order.discountTotalCents > 0 && (
            <MoneyRow
              label="Discount"
              value={`−${formatCents(order.discountTotalCents)}`}
              tone="discount"
            />
          )}

          {order.ecoFeeCents > 0 ? (
            <MoneyRow
              label="Recycling fee"
              sublabel={
                tireQty > 0
                  ? `${tireQty} × ${formatCents(ECO_FEE_CENTS_PER_TIRE)} per tire`
                  : undefined
              }
              value={formatCents(order.ecoFeeCents)}
            />
          ) : null}

          <MoneyRow
            label="HST"
            sublabel={`${Math.round(HST_RATE * 100)}% Ontario`}
            value={formatCents(order.taxCents)}
          />

          <Rule />

          <div className="flex items-baseline justify-between gap-s-4">
            <span className="font-display text-[14px] font-extrabold uppercase tracking-[0.06em] text-chrome">
              Total
            </span>
            <span className="font-mono text-[22px] leading-[26px] text-chrome">
              {formatCents(order.totalCents)}
            </span>
          </div>

          {order.ecoFeeCents === 0 && tireQty > 0 && (
            <p className="text-small text-steel">
              Tire recycling fee charged in store:{" "}
              <span className="font-mono text-chrome">
                {tireQty} × {formatCents(ECO_FEE_CENTS_PER_TIRE)}
              </span>{" "}
              plus HST, paid at the counter.
            </p>
          )}

          {!reconciles && (
            <p className="font-mono text-[12px] leading-[16px] text-torch">
              Stored total does not reconcile with its parts. Charged:{" "}
              {formatCents(order.totalCents)}.
            </p>
          )}

          {order.paymentMethod && (
            <p className="text-small text-steel">
              {CARD_LABEL[order.paymentMethod] ?? order.paymentMethod}
              {order.paymentLast4 && (
                <>
                  {" "}
                  ending{" "}
                  <span className="font-mono text-chrome">{order.paymentLast4}</span>
                </>
              )}
              {order.paidAt && ` · paid ${formatDay(order.paidAt)}`}
            </p>
          )}
        </Card>
      </div>

      {/* ── context ───────────────────────────────────────────────────── */}
      <div className="grid grid-cols-1 gap-s-4 md:grid-cols-2 xl:grid-cols-3">
        <Card padding="s-6" className="flex flex-col gap-s-3">
          <h2 className="text-subhead normal-case text-chrome">Vehicle</h2>
          <Rule />
          {vehicle ? (
            <div className="flex flex-col gap-s-2">
              <span className="text-body text-chrome">{vehicleLabel(vehicle)}</span>
              {vehicle.nickname && (
                <span className="text-small text-steel">
                  &ldquo;{vehicle.nickname}&rdquo;
                </span>
              )}
              <div className="flex flex-wrap gap-s-2">
                {vehicle.sizeCode && (
                  <SpecBadge label="Fitment" value={vehicle.sizeCode} chamfered />
                )}
                {vehicle.plate && (
                  <SpecBadge label="Plate" value={vehicle.plate} chamfered />
                )}
              </div>
            </div>
          ) : (
            <p className="text-small text-steel">No vehicle recorded on this order.</p>
          )}
        </Card>

        <Card padding="s-6" className="flex flex-col gap-s-3">
          <h2 className="text-subhead normal-case text-chrome">Timeline</h2>
          <Rule />
          <ul className="flex flex-col gap-s-2">
            {timeline.map((entry) => (
              <li key={entry.label} className="flex items-baseline justify-between gap-s-4">
                <span className="text-small text-steel">{entry.label}</span>
                <span className="font-mono text-[13px] leading-[18px] text-chrome">
                  {formatDayTime(entry.at)}
                </span>
              </li>
            ))}
          </ul>
          {order.notes && (
            <p className="text-small text-steel">{order.notes}</p>
          )}
        </Card>

        <Card padding="s-6" className="flex flex-col gap-s-3">
          <h2 className="text-subhead normal-case text-chrome">Contact</h2>
          <Rule />
          <div className="flex flex-col gap-s-1">
            <span className="text-body text-chrome">{order.name}</span>
            <span className="text-small text-steel">{order.email}</span>
            {order.phone && (
              <span className="font-mono text-[13px] leading-[18px] text-steel">
                {order.phone}
              </span>
            )}
          </div>
          {address && (
            <p className="text-small text-steel">
              {address.line1}
              {address.line2 ? `, ${address.line2}` : ""}
              <br />
              {address.city}, {address.province}{" "}
              <span className="font-mono text-chrome">{address.postalCode}</span>
            </p>
          )}
        </Card>
      </div>

      {(storageRows.length > 0 || appointmentRows.length > 0) && (
        <div className="grid grid-cols-1 gap-s-4 md:grid-cols-2">
          {storageRows.length > 0 && (
            <Card padding="s-6" className="flex flex-col gap-s-3">
              <div className="flex flex-wrap items-center justify-between gap-s-3">
                <h2 className="text-subhead normal-case text-chrome">
                  Storage from this order
                </h2>
                <Link
                  href="/account/storage"
                  className="font-mono text-mono-label uppercase text-steel hover:text-chrome"
                >
                  Open
                </Link>
              </div>
              <Rule />
              <ul className="flex flex-col gap-s-3">
                {storageRows.map((contract) => (
                  <li
                    key={contract.id}
                    className="flex flex-wrap items-center justify-between gap-s-3"
                  >
                    <div className="flex flex-wrap items-center gap-s-2">
                      <SpecBadge label="Bay" value={contract.bay} chamfered />
                      <span className="font-mono text-[12px] leading-[16px] text-steel">
                        {contract.reference}
                      </span>
                    </div>
                    <span className="text-small text-steel">
                      {storageStatusLabel(contract.status)} · out{" "}
                      {formatDay(contract.endsAt)}
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
          )}

          {appointmentRows.length > 0 && (
            <Card padding="s-6" className="flex flex-col gap-s-3">
              <h2 className="text-subhead normal-case text-chrome">Shop visits</h2>
              <Rule />
              <ul className="flex flex-col gap-s-3">
                {appointmentRows.map((appointment) => (
                  <li
                    key={appointment.id}
                    className="flex flex-wrap items-center justify-between gap-s-3"
                  >
                    <div className="flex flex-col gap-s-1">
                      <span className="font-mono text-[13px] leading-[18px] text-chrome">
                        {appointment.reference}
                      </span>
                      <span className="text-small text-steel">
                        {formatDayTime(appointment.startsAt)} · bay{" "}
                        <span className="font-mono text-chrome">{appointment.bay}</span>
                      </span>
                    </div>
                    <AppointmentStatusChip status={appointment.status} />
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}

function MoneyRow({
  label,
  sublabel,
  value,
  tone = "plain",
  muted = false,
}: {
  label: string;
  sublabel?: string;
  value: string;
  tone?: "plain" | "discount";
  muted?: boolean;
}) {
  return (
    <div className="flex items-baseline justify-between gap-s-4">
      <span className="flex min-w-0 flex-col">
        <span className={muted ? "text-small text-steel" : "text-small text-chrome"}>
          {label}
        </span>
        {sublabel && (
          <span className="font-mono text-[11px] leading-[14px] text-steel">
            {sublabel}
          </span>
        )}
      </span>
      <span
        className={
          tone === "discount"
            ? "shrink-0 font-mono text-mono-spec text-confirm"
            : muted
              ? "shrink-0 font-mono text-[13px] leading-[18px] text-steel"
              : "shrink-0 font-mono text-mono-spec text-chrome"
        }
      >
        {value}
      </span>
    </div>
  );
}
