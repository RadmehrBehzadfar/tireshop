import "server-only";

/**
 * The emails the Kaissa integration owes the shop and the customer.
 *
 * Nothing is sent: every message is a row in email_outbox that staff read in
 * admin (@/lib/email/outbox). This module's job is to decide what each one
 * says and to make sure it is said once.
 *
 * Two things only exist on this side of the wire and therefore belong in
 * every message about an order (spec section 8):
 *   - the customer's phone number, which Kaissa does not store;
 *   - the requested appointment time, which Kaissa has no field for.
 *
 * Nothing here throws. An email is a notification about something that already
 * happened; failing to write one must never roll back the thing it describes,
 * so every function logs and returns null instead.
 */

import { eq } from "drizzle-orm";

import { db, schema } from "@/db";
import { FULFILMENT_LABELS } from "@/lib/admin/status";
import { formatClock, formatDayTime, formatWeekday } from "@/lib/admin/time";
import { queueEmail, type EmailKind } from "@/lib/email/outbox";
import { formatCents } from "@/lib/money";

import { shopSettings } from "./config";
import type { OrderException, UnfulfillableLine } from "./types";

const { appointments, orderLines, orders } = schema;

/** Site-wide, and in every email: the fee is taken at the counter, not online. */
const ECO_FEE_NOTE = "Tire recycling fee charged in store.";

const LABEL_WIDTH = 15;

export type OrderNotice = {
  /** The website's own order id. */
  orderId: number;
  /** "web-FH-7K2Q9M" — created once per checkout and never regenerated. */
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
 */
export function orderBlock(notice: OrderNotice): string {
  const lines: string[] = [];
  try {
    const order = db.select().from(orders).where(eq(orders.id, notice.orderId)).get();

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

      const booking = db
        .select()
        .from(appointments)
        .where(eq(appointments.orderId, notice.orderId))
        .orderBy(appointments.startsAt)
        .get();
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

      const items = db.select().from(orderLines).where(eq(orderLines.orderId, notice.orderId)).all();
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
      lines.push(row("Total charged", money(order.totalCents)));
    }
  } catch (error) {
    console.error("[kaissa] could not read the order for a notification", error);
  }
  lines.push(ECO_FEE_NOTE);
  return lines.join("\n");
}

type Queued = {
  kind: EmailKind;
  to: string;
  subject: string;
  text: string;
  orderId?: number | null;
  relatedRef?: string | null;
  dedupeKey?: string | null;
};

/** One door onto the outbox, so a broken notification can never break a flow. */
async function send(email: Queued): Promise<number | null> {
  try {
    return await queueEmail(email);
  } catch (error) {
    console.error(`[kaissa] could not queue the ${email.kind} email`, error);
    return null;
  }
}

function shopEmail(): string {
  return shopSettings().notifyEmail;
}

function reference(notice: OrderNotice): string {
  return notice.orderNumber || notice.externalOrderId;
}

function customerAddress(orderId: number): string | null {
  try {
    const order = db.select({ email: orders.email }).from(orders).where(eq(orders.id, orderId)).get();
    return order?.email ?? null;
  } catch (error) {
    console.error("[kaissa] could not read the customer's email address", error);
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
      orderBlock(notice),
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
      orderBlock(notice),
    ].join("\n"),
    orderId: notice.orderId,
    relatedRef: reference(notice),
    dedupeKey: `kaissa:refused:${notice.externalOrderId}`,
  });
}

/** 409 VAL_CHANNEL_INACTIVE. Online selling was switched off mid-checkout. */
export async function notifyOrderPaused(notice: OrderNotice, userMessage: string): Promise<number | null> {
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
      orderBlock(notice),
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
      orderBlock(notice),
    ].join("\n"),
    orderId: notice.orderId,
    relatedRef: reference(notice),
    dedupeKey: `kaissa:alert:${notice.externalOrderId}`,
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
    dedupeKey: `kaissa:auth:${code}:${context}:${hourBucket}`,
  });
}

/** Generic alert for an integration problem with no single order behind it. */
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
      orderBlock(notice),
    ].join("\n"),
    orderId: notice.orderId,
    relatedRef: reference(notice),
    dedupeKey: `kaissa:delayed:shop:${notice.externalOrderId}`,
  });

  const to = customerAddress(notice.orderId);
  const customer = to
    ? await send({
        kind: "customer_order_delayed",
        to,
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
          row("Your order", orderReference(notice.orderId) ?? notice.externalOrderId),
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

function orderReference(orderId: number): string | null {
  try {
    return db.select({ reference: orders.reference }).from(orders).where(eq(orders.id, orderId)).get()?.reference ?? null;
  } catch {
    return null;
  }
}

/* ────────────────────────────────────────────────────────────────────────────
   The order is not going to happen, and the customer thinks it is
   ──────────────────────────────────────────────────────────────────────────*/

/** Why an order the customer already believes in is not going to happen. */
export type OrderFailureKind = "refused" | "paused" | "failed" | "abandoned";

const NOT_PLACED_SUBJECT: Record<OrderFailureKind, string> = {
  refused: "Your order could not be filled — nothing has been charged",
  paused: "Your order could not be placed — nothing has been charged",
  failed: "Your order could not be placed — nothing has been charged",
  abandoned: "Your order could not be confirmed — nothing has been charged",
};

/** What happened, in the words someone reads on their phone. */
const NOT_PLACED_WHAT: Record<OrderFailureKind, string[]> = {
  refused: [
    "We could not fill the order you placed. When the shop's system checked it, the tires you",
    "ordered were not all on the shelf, so the order was not created.",
  ],
  paused: [
    "We could not place your order. Online ordering was switched off at the shop while your",
    "order was going through, so it was never created.",
  ],
  failed: [
    "We could not place your order. Something went wrong between the website and the shop's",
    "system, so the order was not created. We are looking into it.",
  ],
  abandoned: [
    "We could not confirm your order with the shop. The website kept trying for as long as the",
    "hold on your card could safely be kept, and the order never went through.",
  ],
};

/** What to do next, if they still want the tires. */
const NOT_PLACED_NEXT: Record<OrderFailureKind, string[]> = {
  refused: [
    "If you still want them, order again on the website — the listing now shows what the shop",
    "can fill today — or call the shop and we will get them in for you.",
  ],
  paused: ["Call the shop and we will take the order over the phone, or try the website again later."],
  failed: [
    "If you still want the tires, order again in a little while, or call the shop and we will",
    "take the order over the phone.",
  ],
  abandoned: [
    "If you still want the tires, order again on the website, or call the shop and they will",
    "write the order up at the counter.",
  ],
};

/**
 * Checkout deferred this order — 429, a 5xx, a timeout or a dead socket — and
 * told the customer it was received and being confirmed (section 6.4). It then
 * turned out to be refused, paused, broken or held too long to be safe, so the
 * customer has to be told plainly that there is no order.
 *
 * The dedupe key is one per order, not one per kind: however many times a retry
 * pass reaches this, the customer hears it once.
 */
export async function notifyCustomerOrderNotPlaced(
  notice: OrderNotice,
  outcome: { kind: OrderFailureKind; userMessage?: string | null; heldCard: boolean },
): Promise<number | null> {
  const to = customerAddress(notice.orderId);
  if (!to) return null;

  const shopSaid =
    (outcome.kind === "refused" || outcome.kind === "paused") && outcome.userMessage
      ? ["", `The shop's system said: ${inline(outcome.userMessage, 300)}`]
      : [];

  const money = outcome.heldCard
    ? [
        "Your card was authorised when you ordered, never charged, and that hold has been",
        "released. Your bank can take a few days to drop it off your statement.",
      ]
    : ["Nothing has been charged."];

  return send({
    kind: "order_refused",
    to,
    subject: NOT_PLACED_SUBJECT[outcome.kind],
    text: [
      ...NOT_PLACED_WHAT[outcome.kind],
      ...shopSaid,
      "",
      ...money,
      "",
      ...NOT_PLACED_NEXT[outcome.kind],
      "",
      row("Your order", orderReference(notice.orderId) ?? notice.externalOrderId),
    ].join("\n"),
    orderId: notice.orderId,
    relatedRef: reference(notice),
    dedupeKey: `kaissa:not-placed:customer:${notice.externalOrderId}`,
  });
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
      orderBlock(notice),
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
      orderBlock(notice),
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
  return send({
    kind: "appointment_request",
    to: shopEmail(),
    subject: `Install time requested for web order ${reference(notice)}`,
    text: [
      "This web order asked for a time in the shop. Kaissa has no field for an appointment",
      "or a phone number, so both are here.",
      "",
      orderBlock(notice),
    ].join("\n"),
    orderId: notice.orderId,
    relatedRef: reference(notice),
    dedupeKey: `kaissa:appointment:${notice.externalOrderId}`,
  });
}
