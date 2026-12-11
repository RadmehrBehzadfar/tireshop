import "server-only";

/**
 * The emails the Kaissa integration owes the shop and the customer.
 *
 * Every message is a row in email_outbox (@/lib/email/outbox), delivered by the
 * per-minute drain. This module's job is to decide what each one says and to
 * make sure it is said once: every call carries a dedupe key built from the
 * order, so a retry loop or two overlapping job runs cannot say it twice.
 *
 * Two things only exist on this side of the wire and therefore belong in
 * every message about an order (spec section 8):
 *   - the customer's phone number, which Kaissa does not store;
 *   - the requested appointment time, which Kaissa has no field for.
 *
 * Nothing here throws. An email is a notification about something that already
 * happened; failing to write one must never roll back the thing it describes,
 * so every function logs and returns null instead. Logs carry the kind and ids
 * only: the text of these emails is full of names, phones and addresses.
 */

import { asc, eq } from "drizzle-orm";

import { db, schema } from "@/db";
import { FULFILMENT_LABELS } from "@/lib/admin/status";
import { formatClock, formatDayTime, formatWeekday } from "@/lib/admin/time";
import {
  customerOrderNotPlacedEmail,
  orderConfirmationEmail,
  queueEmail,
  type EmailKind,
} from "@/lib/email/outbox";
import { formatCents } from "@/lib/money";
import { log } from "@/lib/platform/log";
import { siteOrigin } from "@/lib/platform/settings";

import { shopSettings } from "./config";
import type { OrderException, UnfulfillableLine } from "./types";

const { appointments, orderDiscounts, orderLines, orders, payments } = schema;

/** Site-wide, and in every email: the fee is taken at the counter, not online. */
const ECO_FEE_NOTE = "Tire recycling fee charged in store.";

const LABEL_WIDTH = 15;

export type OrderNotice = {
  /** The website's own order id. */
  orderId: number;
  /** "web-FT-7K2M9Q" — created once per checkout and never regenerated. */
  externalOrderId: string;
  /** Kaissa's order number, once Kaissa holds the order. */
  orderNumber?: string | null;
};

function row(label: string, value: string): string {
  return `${label.padEnd(LABEL_WIDTH)}${value}`;
}

/** Kaissa product names and customer notes are free text; keep them on one line. */
function inline(value: string, max = 200): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function money(cents: number | null | undefined): string {
  if (cents == null || !Number.isInteger(cents)) return "—";
  try {
    return formatCents(cents);
  } catch {
    return "—";
  }
}

/**
 * Everything the shop needs to act on the order without opening the website:
 * who it is, how to reach them, when they asked to come in, and what they
 * bought. Never throws; a missing order degrades to the reference alone.
 *
 * Async, and every caller awaits it BEFORE building its text: a Promise
 * interpolated into a template literal becomes "[object Promise]" with no type
 * error, which is exactly the email nobody would notice was broken.
 */
export async function orderBlock(notice: OrderNotice): Promise<string> {
  const lines: string[] = [];
  try {
    const [order] = await db.select().from(orders).where(eq(orders.id, notice.orderId)).limit(1);

    lines.push(row("Website order", order?.reference ?? `#${notice.orderId}`));
    lines.push(row("Kaissa order", notice.orderNumber || "not yet issued"));
    lines.push(row("External id", notice.externalOrderId));
    if (order) {
      lines.push(row("Placed", formatDayTime(order.placedAt)));
      lines.push(row("Customer", inline(order.name)));
      lines.push(row("Email", inline(order.email, 320)));
      // Kaissa stores neither of these, so the email is the only place they reach staff.
      lines.push(row("Phone", order.phone ? inline(order.phone, 40) : "not given"));
      lines.push(row("Fulfilment", FULFILMENT_LABELS[order.fulfilment] ?? order.fulfilment));
      if (order.paymentMethod === "pay_in_store") lines.push(row("Payment", "pay in store — nothing taken online"));

      const [booking] = await db
        .select()
        .from(appointments)
        .where(eq(appointments.orderId, notice.orderId))
        .orderBy(asc(appointments.startsAt), asc(appointments.id))
        .limit(1);
      if (booking) {
        lines.push(
          row(
            "Appointment",
            `${formatWeekday(booking.startsAt)} at ${formatClock(booking.startsAt)} · bay ${booking.bay} · ${booking.type}`,
          ),
        );
        if (booking.customerNote) lines.push(row("Customer note", inline(booking.customerNote, 300)));
      } else if (order.notes) {
        lines.push(row("Customer note", inline(order.notes, 300)));
      }

      const items = await db
        .select()
        .from(orderLines)
        .where(eq(orderLines.orderId, notice.orderId))
        .orderBy(asc(orderLines.id));
      if (items.length > 0) {
        lines.push("Lines");
        for (const item of items) {
          const spec = item.sizeCode ? ` ${item.sizeCode}` : "";
          lines.push(
            `  ${String(item.qty).padStart(2)} x ${item.sku.padEnd(22)} ${inline(item.name, 60)}${spec}` +
              `  ${money(item.unitPriceCents)} each  ${money(item.lineTotalCents)}`,
          );
        }
      }
      lines.push(row(order.paymentMethod === "pay_in_store" ? "Total to pay" : "Total charged", money(order.totalCents)));
    }
  } catch (error) {
    log.error("kaissa.notify.order_read_failed", error, { orderId: notice.orderId });
  }
  lines.push(ECO_FEE_NOTE);
  return lines.join("\n");
}

/**
 * Every message here quotes a customer or names an order, so every one says
 * which: `orderId` and `relatedRef` are required (null only for the key alert,
 * which is about no order). Account closure finds the shop's own mail about a
 * customer by exactly these two columns and empties it (P-022); a message
 * that left both blank would keep the customer's name and phone after they
 * asked to be erased.
 */
type Queued = {
  kind: EmailKind;
  to: string;
  subject: string;
  text: string;
  orderId: number | null;
  relatedRef: string | null;
  dedupeKey?: string | null;
};

/** One door onto the outbox, so a broken notification can never break a flow. */
async function send(email: Queued): Promise<number | null> {
  try {
    return await queueEmail(email);
  } catch (error) {
    log.error("email.queue_failed", error, { kind: email.kind, orderId: email.orderId ?? undefined });
    return null;
  }
}

function shopEmail(): string {
  return shopSettings().notifyEmail;
}

function reference(notice: OrderNotice): string {
  return notice.orderNumber || notice.externalOrderId;
}

type CustomerContact = { email: string; name: string; reference: string };

/**
 * Where to write to the customer about this order, or null. An order whose
 * contact fields were erased at account closure has nobody left to write to,
 * and its tombstone address must never receive mail.
 */
async function customerContact(orderId: number): Promise<CustomerContact | null> {
  try {
    const [order] = await db
      .select({
        email: orders.email,
        name: orders.name,
        reference: orders.reference,
        erasedAt: orders.personalDataErasedAt,
      })
      .from(orders)
      .where(eq(orders.id, orderId))
      .limit(1);
    if (!order || order.erasedAt != null || !order.email.includes("@")) return null;
    return { email: order.email, name: order.name, reference: order.reference };
  } catch (error) {
    log.error("kaissa.notify.customer_read_failed", error, { orderId });
    return null;
  }
}

/* ────────────────────────────────────────────────────────────────────────────
   Order went through, with something on it
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Kaissa took the order and recorded at least one error-severity exception —
 * an oversell, or a total that does not match Kaissa's own (section 6.4). The
 * order stands; a human has to look at it.
 */
export async function notifyOrderExceptions(
  notice: OrderNotice,
  exceptions: OrderException[],
): Promise<number | null> {
  const detail = exceptions
    .map((exception) => {
      const kind = inline(String(exception.kind ?? "unknown"), 40);
      const severity = inline(String(exception.severity ?? "unknown"), 20);
      return `  - ${kind} (${severity}): ${inline(String(exception.detail ?? ""), 300)}`;
    })
    .join("\n");
  const block = await orderBlock(notice);

  return send({
    kind: "order_exception",
    to: shopEmail(),
    subject: `Kaissa flagged web order ${reference(notice)}`,
    text: [
      "Kaissa accepted this web order and recorded a problem with it.",
      "The order stands and the payment was taken. Check it at the till before you fill it.",
      "",
      detail || "  - Kaissa reported an exception with no detail.",
      "",
      block,
    ].join("\n"),
    orderId: notice.orderId,
    relatedRef: reference(notice),
    dedupeKey: `kaissa:exception:${notice.externalOrderId}`,
  });
}

/* ────────────────────────────────────────────────────────────────────────────
   Kaissa would not take the order
   ──────────────────────────────────────────────────────────────────────────*/

/** 422 VAL_ORDER_UNFULFILLABLE. The payment was voided; nothing was charged. */
export async function notifyOrderRefused(
  notice: OrderNotice,
  userMessage: string,
  lines: UnfulfillableLine[],
): Promise<number | null> {
  const detail = lines
    .map((line) => {
      const parts = [`  - ${inline(String(line.sku ?? "unknown sku"), 60)}: ${inline(String(line.reason ?? ""), 60)}`];
      if (typeof line.requested === "number") parts.push(`requested ${line.requested}`);
      if (typeof line.available === "number") parts.push(`available ${line.available}`);
      return parts.join(", ");
    })
    .join("\n");
  const block = await orderBlock(notice);

  return send({
    kind: "order_refused",
    to: shopEmail(),
    subject: `Kaissa refused web order ${reference(notice)}`,
    text: [
      "Kaissa would not take this web order, so the payment was voided and nothing was charged.",
      `Kaissa said: ${inline(userMessage, 300)}`,
      "",
      detail || "  - Kaissa did not say which line was the problem.",
      "",
      "If the stock is actually there, the listing on the web channel is wrong.",
      "",
      block,
    ].join("\n"),
    orderId: notice.orderId,
    relatedRef: reference(notice),
    dedupeKey: `kaissa:refused:${notice.externalOrderId}`,
  });
}

/** 409 VAL_CHANNEL_INACTIVE. Online selling was switched off mid-checkout. */
export async function notifyOrderPaused(notice: OrderNotice, userMessage: string): Promise<number | null> {
  const block = await orderBlock(notice);
  return send({
    kind: "order_refused",
    to: shopEmail(),
    subject: `Online ordering is switched off — web order ${reference(notice)} was not taken`,
    text: [
      "Kaissa reports that online selling is switched off for the web channel,",
      "so this order was not created. The payment was voided and nothing was charged.",
      `Kaissa said: ${inline(userMessage, 300)}`,
      "",
      "Switch the channel back on in Kaissa (Operations → Channels), then ask the customer to order again.",
      "",
      block,
    ].join("\n"),
    orderId: notice.orderId,
    relatedRef: reference(notice),
    dedupeKey: `kaissa:paused:${notice.externalOrderId}`,
  });
}

/** 400, 401, 413 or another non-retryable 4xx: a bug or a bad key, not a shop problem. */
export async function notifyIntegrationFailure(
  notice: OrderNotice,
  failure: { code: string; status: number; requestId: string | null; userMessage: string },
): Promise<number | null> {
  const block = await orderBlock(notice);
  return send({
    kind: "integration_alert",
    to: shopEmail(),
    subject: `Website could not send web order ${reference(notice)} to Kaissa`,
    text: [
      "Kaissa rejected the website's request outright. This is a fault on the website's side",
      "or a problem with the storefront key, not a stock problem.",
      "The payment was voided and nothing was charged. The customer saw a generic error.",
      "",
      row("Kaissa code", inline(failure.code, 64)),
      row("HTTP status", String(failure.status)),
      row("Request id", failure.requestId ? inline(failure.requestId, 128) : "none"),
      row("Kaissa said", inline(failure.userMessage, 300)),
      "",
      "Send the request id to whoever looks after the website and to the Kaissa admin:",
      "server errors are logged under it.",
      "",
      block,
    ].join("\n"),
    orderId: notice.orderId,
    relatedRef: reference(notice),
    dedupeKey: `kaissa:alert:${notice.externalOrderId}`,
  });
}

/**
 * Kaissa answered a POST /orders with success, but in an API major version the
 * website does not understand (spec hard rule 10: a hard error). Kaissa very
 * probably created the order, so nothing is voided and the customer is told
 * nothing: a person has to look in Kaissa first (P-097).
 */
export async function notifyApiVersionMismatch(
  notice: OrderNotice,
  detail: { apiVersion: string | null; requestId: string | null; holdLapsesAt: number | null },
): Promise<number | null> {
  const block = await orderBlock(notice);
  return send({
    kind: "integration_alert",
    to: shopEmail(),
    subject: `Check Kaissa for web order ${reference(notice)} — Kaissa answered in an unknown API version`,
    text: [
      "The website sent this order and Kaissa answered that it succeeded, but in an API version",
      "the website was not built for. Kaissa has PROBABLY created the order. The website has stopped",
      "sending it, and has not charged, released or cancelled anything. The customer has not been told.",
      "",
      row("API version", detail.apiVersion ? inline(detail.apiVersion, 32) : "missing"),
      row("Request id", detail.requestId ? inline(detail.requestId, 128) : "none"),
      "",
      `Look up ${notice.externalOrderId} in Kaissa (Online orders).`,
      "  - If it is there: fill it as normal and take payment at the till. The card hold the website",
      "    placed is left alone and lapses on its own" +
        (detail.holdLapsesAt ? ` (${formatDayTime(detail.holdLapsesAt)}).` : "."),
      "  - If it is not there: call the customer and write the order up at the counter.",
      "",
      "Every web order will do this until the website is updated for Kaissa's new API version.",
      "Tell whoever looks after the website today.",
      "",
      block,
    ].join("\n"),
    orderId: notice.orderId,
    relatedRef: reference(notice),
    dedupeKey: `kaissa:api-version:${notice.externalOrderId}`,
  });
}

/**
 * A pay-in-store reservation in Kaissa mode. The spec gives a web order no way
 * to say "not paid" — Kaissa never sees payment status, and staff treat a web
 * order as paid online — so the website does not send these to Kaissa at all.
 * The shop writes it up at the till from this email. Whether and how they
 * should reach Kaissa automatically is an owner decision.
 */
export async function notifyPayInStoreOrderHeld(notice: OrderNotice): Promise<number | null> {
  const block = await orderBlock(notice);
  return send({
    kind: "integration_alert",
    to: shopEmail(),
    subject: `Pay-in-store web order ${reference(notice)} — write it up at the till`,
    text: [
      "A customer reserved this order online to pay in store. Nothing was charged online.",
      "",
      "It has NOT been sent to Kaissa: Kaissa has no way to mark a web order as unpaid, and a web",
      "order in Kaissa reads as already paid. Enter it at the till as a counter sale when the",
      "customer comes in, and take payment then.",
      "",
      block,
    ].join("\n"),
    orderId: notice.orderId,
    relatedRef: reference(notice),
    dedupeKey: `kaissa:pay-in-store:${notice.externalOrderId}`,
  });
}

/**
 * Kaissa refused the key itself, away from any one order: a scheduled sync, or
 * a shopper's availability read. Section 5 says AUTH_002 is never retried and
 * the developer is told, and a wrong or revoked key stops the whole shop
 * selling, so it must not sit silently in a log.
 *
 * Nobody can fix this quickly enough for the hundredth email to help, and a
 * broken key fails on every page render, so the dedupe key buckets by the hour:
 * at most one alert an hour per code per context.
 */
export async function notifyKaissaAuthFailure(
  context: string,
  failure: { code: string; status: number; requestId: string | null },
): Promise<number | null> {
  const hourBucket = new Date(Date.now()).toISOString().slice(0, 13);
  const code = inline(failure.code, 64);
  return send({
    kind: "integration_alert",
    to: shopEmail(),
    subject: `Kaissa refused the website's storefront key (${code})`,
    text: [
      "Kaissa would not accept the website's storefront key, so the website cannot read",
      "stock or send orders. Nothing can be sold online until this is fixed.",
      "",
      "Shoppers see the last catalogue the website read, with a note that availability is",
      "being confirmed. Add to cart and checkout refuse. No payment has been taken.",
      "",
      row("Kaissa code", code),
      row("HTTP status", String(failure.status)),
      row("Request id", failure.requestId ? inline(failure.requestId, 128) : "none"),
      row("Where", inline(context, 120)),
      "",
      "Usual causes: the wrong key, a revoked or expired key, a key missing one of the four",
      "scopes (catalog:read, inventory:read, orders:write, orders:read), or the channel",
      "switched off in Kaissa. Check the key on the server, then Operations -> Channels.",
      "",
      "Send the request id to the shop's Kaissa admin; server errors are logged under it.",
    ].join("\n"),
    orderId: null,
    relatedRef: null,
    dedupeKey: `kaissa:auth:${code}:${inline(context, 60)}:${hourBucket}`,
  });
}

/**
 * Generic alert for an integration problem. Pass `orderId` and `relatedRef`
 * whenever the text is about an order or quotes a customer: account closure
 * finds the shop's mail about a customer by those columns (see Queued).
 */
export async function notifyIntegrationAlert(input: {
  subject: string;
  text: string;
  orderId?: number | null;
  relatedRef?: string | null;
  dedupeKey?: string | null;
}): Promise<number | null> {
  return send({
    kind: "integration_alert",
    to: shopEmail(),
    subject: input.subject,
    text: input.text,
    orderId: input.orderId ?? null,
    relatedRef: input.relatedRef ?? null,
    dedupeKey: input.dedupeKey ?? null,
  });
}

/* ────────────────────────────────────────────────────────────────────────────
   Kaissa has not answered yet
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Fifteen minutes of retries and Kaissa still has not confirmed (section 6.4).
 * The shop and the customer each hear once; the dedupe keys see to that even
 * if the retry job runs twice over the same row.
 */
export async function notifyOrderDelayed(
  notice: OrderNotice,
  waited: { sinceMs: number; nowMs: number },
): Promise<{ shop: number | null; customer: number | null }> {
  const minutes = Math.max(1, Math.round((waited.nowMs - waited.sinceMs) / 60_000));
  const block = await orderBlock(notice);

  const shop = await send({
    kind: "order_delayed",
    to: shopEmail(),
    subject: `Web order ${reference(notice)} has not reached Kaissa`,
    text: [
      `The website has been trying to send this order to Kaissa for ${minutes} minutes and has not got through.`,
      "The payment is authorised but not taken, and the website keeps retrying with the same order id,",
      "so nothing will be duplicated.",
      "",
      "If Kaissa is up and this order is not in it, write it up at the till and tell whoever",
      "looks after the website, so the hold can be released.",
      "",
      block,
    ].join("\n"),
    orderId: notice.orderId,
    relatedRef: reference(notice),
    dedupeKey: `kaissa:delayed:shop:${notice.externalOrderId}`,
  });

  const contact = await customerContact(notice.orderId);
  const customer = contact
    ? await send({
        kind: "customer_order_delayed",
        to: contact.email,
        subject: "We have your order — we are still confirming it with the shop",
        text: [
          "Thanks for your order. We have it, and your card has not been charged yet.",
          "",
          "Our shop system is not answering at the moment, so the order is not confirmed yet.",
          "We keep trying automatically. You will get a confirmation as soon as it goes through,",
          "and if it cannot go through we will release the hold on your card and tell you.",
          "",
          "Nothing needs doing at your end.",
          "",
          row("Your order", contact.reference),
          "",
          ECO_FEE_NOTE,
        ].join("\n"),
        orderId: notice.orderId,
        relatedRef: reference(notice),
        dedupeKey: `kaissa:delayed:customer:${notice.externalOrderId}`,
      })
    : null;

  return { shop, customer };
}

/* ────────────────────────────────────────────────────────────────────────────
   The order is not going to happen, and the customer thinks it is
   ──────────────────────────────────────────────────────────────────────────*/

/** Why an order the customer already believes in is not going to happen. */
export type OrderFailureKind = "refused" | "paused" | "failed" | "abandoned";

/**
 * Checkout deferred this order — 429, a 5xx, a timeout or a dead socket — and
 * told the customer it was received and being confirmed (section 6.4). It then
 * turned out to be refused, paused, broken or held too long to be safe, so the
 * customer has to be told plainly that there is no order.
 *
 * Its own kind, customer_order_not_placed (P-096): the shop's alert about the
 * same order is a different letter to a different person. The template's
 * dedupe key is one per order, not one per reason: however many times a retry
 * pass reaches this, the customer hears it once.
 */
export async function notifyCustomerOrderNotPlaced(
  notice: OrderNotice,
  outcome: { kind: OrderFailureKind; userMessage?: string | null; heldCard: boolean },
): Promise<number | null> {
  const contact = await customerContact(notice.orderId);
  if (!contact) return null;

  let template;
  try {
    template = customerOrderNotPlacedEmail({
      orderId: notice.orderId,
      reference: contact.reference,
      customerName: contact.name,
      reason: outcome.kind,
      shopMessage: outcome.userMessage ?? null,
      heldCard: outcome.heldCard,
    });
  } catch (error) {
    log.error("email.template_failed", error, { kind: "customer_order_not_placed", orderId: notice.orderId });
    return null;
  }
  return send({ ...template, to: contact.email });
}

/* ────────────────────────────────────────────────────────────────────────────
   The customer's written copy
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * The order confirmation (CPA 2002 s.39: the written copy of an internet
 * agreement), queued once the order is real. In Kaissa mode that is when
 * Kaissa has accepted it and the payment was taken — which may be at the
 * checkout, or minutes later from the retry job, after the customer was told
 * "received, being confirmed". The template's dedupe key is one per order, so
 * whichever path gets there first sends it and the other writes nothing.
 *
 * Built from the order row, with the customer's FULL name as given at
 * checkout: the written copy must name the consumer.
 */
export async function queueOrderConfirmation(orderId: number): Promise<number | null> {
  try {
    const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!order || order.personalDataErasedAt != null || !order.email.includes("@")) return null;

    const lines = await db
      .select()
      .from(orderLines)
      .where(eq(orderLines.orderId, orderId))
      .orderBy(asc(orderLines.id));
    const discounts = await db
      .select()
      .from(orderDiscounts)
      .where(eq(orderDiscounts.orderId, orderId))
      .orderBy(asc(orderDiscounts.id));
    const [booking] = await db
      .select()
      .from(appointments)
      .where(eq(appointments.orderId, orderId))
      .orderBy(asc(appointments.startsAt), asc(appointments.id))
      .limit(1);
    const paymentRows = await db
      .select({ state: payments.state, amountCents: payments.amountCents, provider: payments.provider })
      .from(payments)
      .where(eq(payments.orderId, orderId))
      .orderBy(asc(payments.id));

    const captured = paymentRows
      .filter((payment) => payment.state === "captured")
      .reduce((total, payment) => total + payment.amountCents, 0);
    const authorised = paymentRows
      .filter((payment) => payment.state === "authorised")
      .reduce((total, payment) => total + payment.amountCents, 0);

    /* The card brand is not stored (payment_method holds how, not which
       network), so the letter says "Card" and the last four when known. */
    const payment =
      order.paymentMethod === "pay_in_store" || paymentRows.some((p) => p.provider === "in_store")
        ? ({ method: "pay_in_store" } as const)
        : order.paymentMethod === "demo"
          ? ({ method: "demo" } as const)
          : ({
              method: "card",
              brand: null,
              last4: order.paymentLast4,
              capturedCents: captured,
              authorisedCents: authorised,
            } as const);

    const origin = siteOrigin();
    const template = orderConfirmationEmail({
      orderId,
      reference: order.reference,
      placedAt: order.placedAt,
      customerName: order.name,
      lines: lines.map((line) => ({
        name: line.name,
        sku: line.sku,
        sizeCode: line.sizeCode,
        loadIndex: line.loadIndex,
        speedRating: line.speedRating,
        qty: line.qty,
        unitPriceCents: line.unitPriceCents,
        lineTotalCents: line.lineTotalCents,
      })),
      discounts: discounts.map((discount) => ({
        label: discount.label,
        code: discount.code,
        amountCents: discount.amountCents,
      })),
      subtotalCents: order.subtotalCents,
      installationCents: order.installationCents,
      ecoFeeCents: order.ecoFeeCents,
      tireCount: lines.filter((line) => line.kind === "tire").reduce((total, line) => total + line.qty, 0),
      taxCents: order.taxCents,
      taxRateBps: shopSettings().taxRateBps,
      totalCents: order.totalCents,
      payment,
      fulfilment: {
        mode: order.fulfilment as "install" | "pickup" | "ship" | "storage",
        appointment: booking
          ? {
              reference: booking.reference,
              type: booking.type,
              startsAt: booking.startsAt,
              endsAt: booking.endsAt,
              bay: booking.bay,
            }
          : null,
      },
      // A guest's link needs the token only their checkout held; an account holder's does not.
      orderUrl: order.userId != null && origin ? `${origin}/account/orders/${order.id}` : null,
      termsVersion: order.termsVersion,
    });
    return await send({ ...template, to: order.email });
  } catch (error) {
    log.error("email.template_failed", error, { kind: "order_confirmation", orderId });
    return null;
  }
}

/* ────────────────────────────────────────────────────────────────────────────
   Staff changed the order inside Kaissa
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Kaissa now reads `cancelled` or `returned`. The website never refunds on its
 * own (the client's decision, spec section 13): it flags the order in admin
 * and tells the shop, once per status.
 */
export async function notifyKaissaStatusChange(
  notice: OrderNotice,
  status: "cancelled" | "returned",
): Promise<number | null> {
  const cancelled = status === "cancelled";
  const block = await orderBlock(notice);
  return send({
    kind: cancelled ? "order_cancelled" : "order_returned",
    to: shopEmail(),
    subject: cancelled
      ? `Kaissa shows web order ${reference(notice)} as cancelled`
      : `Kaissa shows web order ${reference(notice)} as returned`,
    text: [
      cancelled
        ? "Someone cancelled this web order in Kaissa. Any stock hold has been released."
        : "This web order was returned after it was fulfilled.",
      "",
      "The website has NOT refunded anything — refunds are always a decision someone makes here.",
      "The order is flagged in the website's admin so it is not missed.",
      "",
      block,
    ].join("\n"),
    orderId: notice.orderId,
    relatedRef: reference(notice),
    dedupeKey: `kaissa:status:${notice.externalOrderId}:${status}`,
  });
}

/**
 * The customer asked to cancel on the website. The website cannot cancel an
 * order inside Kaissa, so staff have to do it there (spec section 6.5).
 */
export async function notifyCustomerCancelRequest(
  notice: OrderNotice,
  reason: string | null,
): Promise<number | null> {
  const block = await orderBlock(notice);
  return send({
    kind: "customer_cancel_request",
    to: shopEmail(),
    subject: `Customer asked to cancel web order ${reference(notice)}`,
    text: [
      "A customer asked to cancel this order on the website.",
      "The website cannot cancel it in Kaissa — please cancel it there.",
      "Hold any refund until Kaissa reads cancelled.",
      reason ? `\nWhat they said: ${inline(reason, 300)}` : "",
      "",
      block,
    ].join("\n"),
    orderId: notice.orderId,
    relatedRef: reference(notice),
    dedupeKey: `kaissa:cancel-request:${notice.externalOrderId}`,
  });
}

/* ────────────────────────────────────────────────────────────────────────────
   Appointments
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * The requested install time and the phone number, emailed to the shop because
 * Kaissa stores neither (spec section 8). The time also rides along in the
 * service line's description, where staff see it on the order itself.
 */
export async function notifyAppointmentRequest(notice: OrderNotice): Promise<number | null> {
  const block = await orderBlock(notice);
  return send({
    kind: "appointment_request",
    to: shopEmail(),
    subject: `Install time requested for web order ${reference(notice)}`,
    text: [
      "This web order asked for a time in the shop. Kaissa has no field for an appointment",
      "or a phone number, so both are here.",
      "",
      block,
    ].join("\n"),
    orderId: notice.orderId,
    relatedRef: reference(notice),
    dedupeKey: `kaissa:appointment:${notice.externalOrderId}`,
  });
}
