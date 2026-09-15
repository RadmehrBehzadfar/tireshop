import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { and, eq } from "drizzle-orm";

import { Button, Card, Rule, SpecBadge } from "@/components/ui";
import { KaissaNotice } from "@/components/shop/KaissaNotice";
import { Container } from "@/components/shop/PageHeader";
import { formatDateLong, formatTime } from "@/components/shop/format";
import { getSession } from "@/components/shop/integrations";
import { ADDRESS_LINES, SHOP } from "@/components/shop/shop-info";
import {
  appointments,
  db,
  orderDiscounts,
  orderLines,
  orders,
  schema,
  storageContracts,
} from "@/db";
import { isKaissaEnabled } from "@/lib/kaissa/config";
import { refreshOrderStatus } from "@/lib/kaissa/order-sync";
import { kaissaStatusLabel } from "@/lib/kaissa/status";
import { ECO_FEE_CENTS_PER_TIRE, formatCents } from "@/lib/money";

type Params = { params: Promise<{ ref: string }> };

export const metadata: Metadata = {
  title: "Order confirmed",
  robots: { index: false, follow: false },
};

const APPOINTMENT_LABEL: Record<string, string> = {
  install: "Fitting appointment",
  changeover: "Changeover appointment",
  storage_dropoff: "Storage drop-off",
  storage_pickup: "Storage collection",
  repair: "Repair appointment",
  inspection: "Inspection",
};

function Row({
  label,
  value,
  tone = "chrome",
}: {
  label: string;
  value: string;
  tone?: "chrome" | "torch" | "steel";
}) {
  return (
    <div className="flex items-baseline justify-between gap-s-4 py-s-2">
      <dt className="text-small text-steel">{label}</dt>
      <dd
        className={`shrink-0 font-mono text-mono-spec tabular-nums ${
          tone === "torch" ? "text-torch" : tone === "steel" ? "text-steel" : "text-chrome"
        }`}
      >
        {value}
      </dd>
    </div>
  );
}

/**
 * The Kaissa side of an order, refreshed on open. A row that never reached
 * Kaissa is left alone: the retry job owns it, and asking for an order number
 * Kaissa has never seen would only be a 404.
 */
async function readKaissaOrder(orderId: number) {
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
      // A status we could not refresh is shown as the last one we read.
      console.error("could not refresh the Kaissa status for order", orderId, error);
    }
  }
  return row;
}

export default async function ConfirmationPage({ params }: Params) {
  const { ref } = await params;
  const reference = decodeURIComponent(ref).toUpperCase();

  /* The reference alone buys the order itself — what was bought, what it cost,
     when to turn up — and nothing about the person who bought it. So the read
     that a bare reference performs never selects a personal column: there is
     no row in memory to leak by accident. */
  const [order] = await db
    .select({
      id: orders.id,
      reference: orders.reference,
      status: orders.status,
      placedAt: orders.placedAt,
      subtotalCents: orders.subtotalCents,
      ecoFeeCents: orders.ecoFeeCents,
      taxCents: orders.taxCents,
      totalCents: orders.totalCents,
    })
    .from(orders)
    .where(eq(orders.reference, reference))
    .limit(1);
  if (!order) notFound();

  const session = await getSession();

  /* Name, email and phone come back only from a query that carries the
     ownership test in its own WHERE clause. Fetching the row and comparing
     afterwards would put the details a branch away from the browser; this way
     a visitor who does not own the order never has them on the server either.
     The phone number in particular is deliberately kept off Kaissa (spec
     section 8), so this database is the only place it exists. */
  const [owned] =
    session == null
      ? []
      : await db
          .select({ name: orders.name, email: orders.email, phone: orders.phone })
          .from(orders)
          .where(and(eq(orders.reference, reference), eq(orders.userId, session.id)))
          .limit(1);

  /* References this storefront issues carry six random characters, so the link
     itself is enough to reach the order. Anything else — a seeded FT- order,
     say — opens only for the customer it belongs to or for the shop. */
  const selfIssued = reference.startsWith("FH-");
  const permitted =
    selfIssued ||
    owned != null ||
    session?.role === "staff" ||
    session?.role === "owner";
  if (!permitted) notFound();

  const signInHref = `/login?next=${encodeURIComponent(
    `/checkout/confirmation/${encodeURIComponent(order.reference)}`,
  )}`;

  const [lines, discounts, booking, storage] = await Promise.all([
    db.select().from(orderLines).where(eq(orderLines.orderId, order.id)).orderBy(orderLines.id),
    db.select().from(orderDiscounts).where(eq(orderDiscounts.orderId, order.id)),
    db.select().from(appointments).where(eq(appointments.orderId, order.id)).limit(1),
    db.select().from(storageContracts).where(eq(storageContracts.orderId, order.id)).limit(1),
  ]);

  const appointment = booking[0];
  const contract = storage[0];
  const tireCount = lines
    .filter((line) => line.kind === "tire")
    .reduce((total, line) => total + line.qty, 0);

  /* Section 6.5: read the status back from Kaissa whenever the customer opens
     the page. The website never changes it — staff do that at the till. */
  const kaissaRow = isKaissaEnabled() ? await readKaissaOrder(order.id) : null;
  const kaissaStatus = kaissaRow?.kaissaStatus ? kaissaStatusLabel(kaissaRow.kaissaStatus) : null;
  const awaitingKaissa = kaissaRow != null && kaissaRow.kaissaOrderNumber == null;

  return (
    <Container className="pb-s-9">
      <div className="border-b border-edge pt-s-7 pb-s-6 lg:pt-s-8">
        <p className="font-mono text-mono-label text-confirm uppercase">Order placed</p>
        <h1 className="mt-s-3 font-display text-display-l text-chrome">
          {appointment ? "You are booked in" : "That is on the shelf for you"}
        </h1>
        <div className="mt-s-5 flex flex-wrap items-center gap-s-3">
          <SpecBadge label="Order" value={order.reference} chamfered />
          {kaissaRow?.kaissaOrderNumber ? (
            <SpecBadge label="Shop order" value={kaissaRow.kaissaOrderNumber} chamfered />
          ) : null}
          <SpecBadge label="Placed" value={formatDateLong(order.placedAt)} chamfered />
          <SpecBadge
            label="Status"
            /* Kaissa has not answered yet: say so in words. The raw local
               status ("pending") is an internal value, not customer copy. */
            value={
              kaissaStatus
                ? kaissaStatus.label
                : awaitingKaissa
                  ? "Being confirmed"
                  : order.status.replace("_", " ")
            }
            chamfered
          />
        </div>
        <p className="mt-s-5 max-w-[64ch] text-body text-steel">
          A copy is on its way to{" "}
          {owned ? (
            <span className="font-mono text-chrome">{owned.email}</span>
          ) : (
            "the email address on this order"
          )}
          . Keep the reference — it is the fastest way for us to find you at the counter.
        </p>
      </div>

      <div className="mt-s-6 grid gap-s-6 lg:grid-cols-[minmax(0,1fr)_380px] lg:gap-s-7">
        <div className="flex flex-col gap-s-5">
          {awaitingKaissa ? (
            <KaissaNotice title="Being confirmed">
              We have your order and we are passing it to the shop&rsquo;s system now. It usually
              takes a moment; if it takes longer we will email you. Nothing more is needed from
              you — keep the reference above.
            </KaissaNotice>
          ) : null}

          {kaissaStatus && !awaitingKaissa ? (
            <KaissaNotice
              title={kaissaStatus.label}
              tone={kaissaStatus.tone === "attention" ? "attention" : "quiet"}
            >
              {kaissaStatus.tone === "attention"
                ? "The shop has changed this order. Call us on the number below and we will explain exactly what happened and what you are owed."
                : "The shop has your order. Staff accept it at the counter, and this page shows the change the next time you open it."}
            </KaissaNotice>
          ) : null}

          <div className="border-l-2 border-torch bg-panel px-s-5 py-s-4">
            <p className="font-mono text-mono-label text-torch uppercase">
              Demo order — no payment was processed
            </p>
            <p className="mt-s-2 max-w-[60ch] text-small text-steel">
              This is a demonstration storefront. No card details were collected and nothing was
              charged. The order and the booking below are real rows in the shop&rsquo;s database.
            </p>
          </div>

          {appointment ? (
            <Card className="flex flex-col gap-s-4">
              <h2 className="font-display text-heading text-chrome">
                {APPOINTMENT_LABEL[appointment.type] ?? "Appointment"}
              </h2>
              <div className="flex flex-wrap items-center gap-s-3">
                <SpecBadge label="Ref" value={appointment.reference} chamfered />
                <SpecBadge label="Bay" value={String(appointment.bay)} chamfered />
                <SpecBadge
                  label="Length"
                  value={`${appointment.durationMinutes} min`}
                  chamfered
                />
              </div>
              <p className="font-mono text-[20px] leading-[26px] text-chrome">
                {formatDateLong(appointment.startsAt)}
                <span className="block text-torch">
                  {formatTime(appointment.startsAt)} – {formatTime(appointment.endsAt)}
                </span>
              </p>
              <Rule />
              <address className="flex flex-col gap-s-1 text-body text-chrome not-italic">
                <span>{SHOP.street}</span>
                <span>
                  {SHOP.city}, {SHOP.province} {SHOP.postalCode}
                </span>
                <a href={SHOP.phoneHref} className="font-mono text-mono-spec hover:text-torch">
                  {SHOP.phone}
                </a>
              </address>
              <p className="max-w-[56ch] text-small text-steel">
                Bring the locking wheel nut key if your car has one. If you are running late,
                phone — we would rather move you than have you hurry.
              </p>
            </Card>
          ) : null}

          {contract ? (
            <Card className="flex flex-col gap-s-3">
              <h2 className="font-display text-heading text-chrome">Storage contract</h2>
              <div className="flex flex-wrap items-center gap-s-3">
                <SpecBadge label="Ref" value={contract.reference} chamfered />
                <SpecBadge label="Bay" value={contract.bay} chamfered />
                <SpecBadge
                  label="Season"
                  value={contract.season === "summer" ? "Summer set" : "Winter set"}
                  chamfered
                />
              </div>
              <p className="text-body text-steel">
                On the rack from{" "}
                <span className="font-mono text-chrome">{formatDateLong(contract.startsAt)}</span>{" "}
                to <span className="font-mono text-chrome">{formatDateLong(contract.endsAt)}</span>.
                We will call you before the changeover queue starts.
              </p>
            </Card>
          ) : null}

          <section>
            <h2 className="font-display text-heading text-chrome">What you ordered</h2>
            <ul className="mt-s-4 flex flex-col border-t border-edge">
              {lines.map((line) => (
                <li
                  key={line.id}
                  className="flex flex-wrap items-baseline justify-between gap-s-3 border-b border-edge py-s-4"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block text-body text-chrome">{line.name}</span>
                    <span className="mt-s-2 flex flex-wrap items-center gap-s-2">
                      {line.sizeCode ? (
                        <SpecBadge label="Size" value={line.sizeCode} chamfered />
                      ) : null}
                      <SpecBadge label="SKU" value={line.sku} chamfered />
                      <SpecBadge label="Qty" value={String(line.qty)} chamfered />
                    </span>
                  </span>
                  <span className="text-right">
                    <span className="block font-mono text-mono-spec text-chrome tabular-nums">
                      {formatCents(line.lineTotalCents)}
                    </span>
                    {line.lineDiscountCents > 0 ? (
                      <span className="block font-mono text-[12px] text-torch tabular-nums">
                        −{formatCents(line.lineDiscountCents)}
                      </span>
                    ) : null}
                  </span>
                </li>
              ))}
            </ul>
          </section>

          <div className="flex flex-wrap gap-s-3">
            <Button href="/tires" variant="secondary">
              Back to the catalogue
            </Button>
            <Button href="/storage" variant="ghost">
              Add seasonal storage
            </Button>
          </div>
        </div>

        <div className="lg:sticky lg:top-[88px] lg:self-start">
          <div className="flex flex-col gap-s-3 border border-edge bg-panel p-s-5 chamfer-14">
            <h2 className="font-display text-heading text-chrome">Receipt</h2>
            <dl className="flex flex-col divide-y divide-edge">
              <Row label="Subtotal" value={formatCents(order.subtotalCents)} />
              {discounts.map((discount) => (
                <Row
                  key={discount.id}
                  label={discount.label}
                  value={`-${formatCents(Math.abs(discount.amountCents))}`}
                  tone="torch"
                />
              ))}
              {order.ecoFeeCents > 0 ? (
                <Row
                  label={`Ontario recycling fee (${tireCount} ${tireCount === 1 ? "tire" : "tires"})`}
                  value={formatCents(order.ecoFeeCents)}
                />
              ) : null}
              <Row label="HST 13%" value={formatCents(order.taxCents)} />
            </dl>
            <Rule />
            <div className="flex items-baseline justify-between gap-s-4">
              <span className="font-display text-subhead text-chrome uppercase">Total</span>
              <span className="font-mono text-[24px] leading-[28px] font-medium text-chrome tabular-nums">
                {formatCents(order.totalCents)}
              </span>
            </div>
            {order.ecoFeeCents === 0 && tireCount > 0 ? (
              <p className="text-small text-steel">
                Tire recycling fee charged in store:{" "}
                <span className="font-mono text-chrome">
                  {tireCount} × {formatCents(ECO_FEE_CENTS_PER_TIRE)}
                </span>{" "}
                ={" "}
                <span className="font-mono text-chrome">
                  {formatCents(ECO_FEE_CENTS_PER_TIRE * tireCount)}
                </span>{" "}
                plus HST, paid at the counter when you collect.
              </p>
            ) : null}
            {owned ? (
              <p className="text-small text-steel">
                {owned.name} · {owned.phone ?? SHOP.phone}
              </p>
            ) : (
              <p className="text-small text-steel">
                Name, email and phone are hidden here.{" "}
                {session == null ? (
                  <>
                    <Link
                      href={signInHref}
                      className="text-chrome underline underline-offset-4 hover:text-torch"
                    >
                      Sign in
                    </Link>{" "}
                    to the account that placed this order to see them.
                  </>
                ) : (
                  "They are shown only to the account that placed this order."
                )}
              </p>
            )}
            <Rule />
            <div className="flex flex-col gap-s-1 text-small text-steel">
              {ADDRESS_LINES.map((line) => (
                <span key={line}>{line}</span>
              ))}
              <Link href="/services" className="mt-s-2 text-chrome underline underline-offset-4 hover:text-torch">
                Opening hours and what else we do
              </Link>
            </div>
          </div>
        </div>
      </div>
    </Container>
  );
}
