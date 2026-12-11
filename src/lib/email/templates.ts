import { SHOP, ADDRESS_LINES } from "@/components/shop/shop-info";
import type { EmailKind, FulfilmentMode } from "@/db/enums";
import { ECO_FEE_CENTS_PER_TIRE, formatCents } from "@/lib/money";

import { oneLine } from "./text";

/**
 * The customer letters whose wording matters enough to live in one place.
 *
 * Pure: no database, no request. Each builder takes what the caller already
 * read and returns everything queueEmail needs except the recipient, so a
 * call site reads `queueEmail({ ...orderConfirmationEmail(input), to })`.
 *
 * Plain text, set for a phone: short lines, labels padded into a column so the
 * figures line up in any monospaced client and still read in a proportional
 * one. Anything a customer or staff member typed is forced onto one line.
 */

export type TemplatedEmail = {
  kind: EmailKind;
  subject: string;
  text: string;
  orderId: number | null;
  relatedRef: string | null;
  /** Once per order, however often the calling path runs. */
  dedupeKey: string;
};

const LABEL_WIDTH = 24;
const TIMEZONE = "America/Toronto";

/** A label column, and always at least one space before the value however long the label. */
function row(label: string, value: string): string {
  return label.length >= LABEL_WIDTH ? `${label} ${value}` : `${label.padEnd(LABEL_WIDTH)}${value}`;
}

function inline(value: string | null | undefined, max = 200): string {
  return oneLine(value ?? "", max);
}

function money(cents: number): string {
  return formatCents(cents);
}

function firstName(name: string): string {
  return inline(name, 80).split(" ")[0] || "there";
}

const dateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIMEZONE,
  weekday: "long",
  year: "numeric",
  month: "long",
  day: "numeric",
});
const timeFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIMEZONE,
  hour: "numeric",
  minute: "2-digit",
});

/** "Thursday, September 24, 2026" in Toronto, wherever the server runs. */
function formatDate(ms: number): string {
  return dateFormatter.format(new Date(ms));
}

/** "2:14 p.m." in Toronto. */
function formatTime(ms: number): string {
  return timeFormatter.format(new Date(ms));
}

/** 1300 basis points -> "13%"; 1275 -> "12.75%". */
function formatRate(bps: number): string {
  return `${Number((bps / 100).toFixed(2))}%`;
}

/* ─────────────────────────────────────────────────────────────── seller ── */

export type SellerParticulars = {
  legalName: string;
  addressLines: readonly string[];
  phone: string;
  email: string;
  /** GST/HST registration number. Printed when known (SHOP_HST_NUMBER). */
  hstNumber: string | null;
};

/**
 * Who the customer made the agreement with. The Consumer Protection Act wants
 * the supplier's name, address, telephone number and email on the copy of an
 * internet agreement; the HST number comes from the environment because the
 * business is being renamed and re-registered.
 */
export function sellerParticulars(): SellerParticulars {
  /* One number everywhere: the public setting the receipts and pages show,
     with the older server-only name still honoured. */
  const hst = SHOP.hstNumber ?? (process.env.SHOP_HST_NUMBER ?? "").trim();
  return {
    legalName: SHOP.legalName,
    addressLines: ADDRESS_LINES,
    phone: SHOP.phone,
    email: SHOP.email,
    hstNumber: hst === "" ? null : oneLine(hst, 40),
  };
}

function sellerBlock(seller: SellerParticulars): string[] {
  return [
    seller.legalName,
    ...seller.addressLines,
    row("Phone", seller.phone),
    row("Email", seller.email),
    ...(seller.hstNumber ? [row("HST registration", seller.hstNumber)] : []),
  ];
}

/* ────────────────────────────────────────────────── order confirmation ── */

export type OrderConfirmationLine = {
  name: string;
  sku: string;
  /** "225/65R17"; with load and speed it becomes "225/65R17 102H". */
  sizeCode?: string | null;
  loadIndex?: string | null;
  speedRating?: string | null;
  qty: number;
  unitPriceCents: number;
  lineTotalCents: number;
};

export type OrderConfirmationPayment =
  /** Reserved online, paid at the counter. Nothing has been taken. */
  | { method: "pay_in_store" }
  /** A card. `capturedCents` is what was actually taken; 0 with a hold means authorised only. */
  | { method: "card"; brand?: string | null; last4?: string | null; capturedCents: number; authorisedCents?: number }
  /** The demo storefront. */
  | { method: "demo" };

export type OrderConfirmationAppointment = {
  reference?: string | null;
  /** AppointmentType, or free text such as "Installation". */
  type: string;
  startsAt: number;
  endsAt?: number | null;
  bay?: number | null;
};

export type OrderConfirmationInput = {
  orderId: number;
  /** The customer-facing reference, e.g. "FT-7K2M9Q". */
  reference: string;
  placedAt: number;
  /** The customer's full name as given at checkout. Printed in full: the written copy must name the consumer. */
  customerName: string;
  lines: readonly OrderConfirmationLine[];
  /** Positive or negative; always shown as money off. */
  discounts: readonly { label: string; code?: string | null; amountCents: number }[];
  subtotalCents: number;
  /** The part of the subtotal that is installation labour, if any. */
  installationCents?: number;
  /** Recycling fee INCLUDED in this total. 0 when it is collected in store. */
  ecoFeeCents: number;
  /** Tires on the order: sizes the in-store recycling fee when ecoFeeCents is 0. */
  tireCount: number;
  taxCents: number;
  /** HST rate the tax was computed at, in basis points (1300 = 13%). */
  taxRateBps: number;
  totalCents: number;
  payment: OrderConfirmationPayment;
  fulfilment: { mode: FulfilmentMode; appointment?: OrderConfirmationAppointment | null };
  /** A link to the order (a signed guest link, or the account page). */
  orderUrl?: string | null;
  /** The terms of sale the customer accepted at checkout. */
  termsVersion?: string | null;
  termsUrl?: string | null;
  /**
   * The shop's cancellation and refund terms, once the owner's lawyer has
   * written them. Until then a plain statement of how to cancel is used.
   */
  cancellationTerms?: readonly string[] | null;
  /** Defaults to sellerParticulars(). */
  seller?: SellerParticulars;
};

const APPOINTMENT_LABEL: Record<string, string> = {
  install: "Installation",
  changeover: "Seasonal changeover",
  storage_dropoff: "Storage drop-off",
  storage_pickup: "Storage pick-up",
  repair: "Repair",
  inspection: "Inspection",
};

const FULFILMENT_LABEL: Record<FulfilmentMode, string> = {
  install: "Installed at the shop",
  pickup: "Pick up at the shop",
  ship: "Shipped",
  storage: "Stored at the shop",
};

function lineSpec(line: OrderConfirmationLine): string {
  const size = inline(line.sizeCode, 30);
  if (!size) return "";
  const index = `${inline(line.loadIndex, 6)}${inline(line.speedRating, 4)}`;
  return index ? `${size} ${index}` : size;
}

function paymentLines(input: OrderConfirmationInput): string[] {
  const { payment } = input;
  if (payment.method === "pay_in_store") {
    return [
      row("Payment", "Pay in store"),
      row("Charged today", money(0)),
      "",
      "Nothing has been charged. This order is a reservation: you pay at the counter",
      "when you collect, or when the work is done.",
    ];
  }
  if (payment.method === "demo") {
    return [row("Payment", "None (demo order)"), "", "This was a demonstration order. No payment was taken."];
  }
  const card = [inline(payment.brand, 20) || "Card", payment.last4 ? `ending ${inline(payment.last4, 4)}` : ""]
    .filter(Boolean)
    .join(" ");
  const out = [row("Payment", card), row("Charged", money(payment.capturedCents))];
  if (payment.capturedCents === 0 && (payment.authorisedCents ?? 0) > 0) {
    out.push(
      "",
      `Your card has a hold for ${money(payment.authorisedCents ?? 0)}. It is not a charge until the`,
      "shop confirms the order; if the order does not go ahead the hold is released.",
    );
  }
  return out;
}

function fulfilmentLines(input: OrderConfirmationInput): string[] {
  const out = [row("How", FULFILMENT_LABEL[input.fulfilment.mode] ?? inline(input.fulfilment.mode, 40))];
  const booking = input.fulfilment.appointment;
  if (booking) {
    const until = booking.endsAt ? ` – ${formatTime(booking.endsAt)}` : "";
    out.push(
      row("Appointment", APPOINTMENT_LABEL[booking.type] ?? inline(booking.type, 40)),
      row("Date", formatDate(booking.startsAt)),
      row("Time", `${formatTime(booking.startsAt)}${until}`),
    );
    if (booking.bay != null) out.push(row("Bay", String(booking.bay)));
    if (booking.reference) out.push(row("Booking reference", inline(booking.reference, 40)));
  } else if (input.fulfilment.mode === "pickup") {
    out.push("", "We will call or text when the order is ready to collect.");
  }
  out.push("", "The shop:", ...ADDRESS_LINES.map((line) => `  ${line}`));
  return out;
}

function cancellationLines(input: OrderConfirmationInput, seller: SellerParticulars): string[] {
  if (input.cancellationTerms && input.cancellationTerms.length > 0) {
    return input.cancellationTerms.map((line) => line.replace(/[\r\n]+/g, " "));
  }
  const out = [
    `To cancel or change this order, call the shop on ${seller.phone} or email ${seller.email}`,
    "with your order reference. Please tell us before your appointment if you can.",
  ];
  if (input.payment.method === "pay_in_store") {
    out.push("Nothing has been charged, so cancelling costs you nothing.");
  } else if (input.payment.method === "card") {
    out.push("Any refund goes back to the card you paid with.");
  }
  return out;
}

/**
 * The customer's written copy of their order — what CPA 2002 s.39 requires a
 * supplier to deliver for every internet agreement. Send it once the order is
 * real (Kaissa confirmed it, or the standalone checkout committed it).
 */
export function orderConfirmationEmail(input: OrderConfirmationInput): TemplatedEmail {
  const seller = input.seller ?? sellerParticulars();
  const reference = inline(input.reference, 40);
  const payInStore = input.payment.method === "pay_in_store";

  const itemLines: string[] = [];
  for (const line of input.lines) {
    const spec = lineSpec(line);
    itemLines.push(
      `${line.qty} x ${inline(line.name, 80)}${spec ? ` ${spec}` : ""}`,
      `    ${inline(line.sku, 40)} · ${money(line.unitPriceCents)} each · ${money(line.lineTotalCents)}`,
    );
  }

  const totals: string[] = [row("Subtotal", money(input.subtotalCents))];
  if ((input.installationCents ?? 0) > 0) {
    totals.push(row("  of which installation", money(input.installationCents ?? 0)));
  }
  for (const discount of input.discounts) {
    const label = inline(discount.code ? `${discount.label} (${discount.code})` : discount.label, 60);
    totals.push(row(label, `-${money(Math.abs(discount.amountCents))}`));
  }
  if (input.ecoFeeCents > 0) {
    totals.push(row(`Recycling fee (${input.tireCount} ${input.tireCount === 1 ? "tire" : "tires"})`, money(input.ecoFeeCents)));
  }
  totals.push(row(`HST ${formatRate(input.taxRateBps)}`, money(input.taxCents)));
  totals.push(row(payInStore ? "Total to pay in store" : "Total", money(input.totalCents)));

  const ecoInStore =
    input.ecoFeeCents === 0 && input.tireCount > 0
      ? [
          "",
          `Ontario tire recycling fee, payable in store: ${input.tireCount} x ${money(ECO_FEE_CENTS_PER_TIRE)}` +
            ` = ${money(ECO_FEE_CENTS_PER_TIRE * input.tireCount)}, plus HST.`,
          "It is not included in the total above.",
        ]
      : [];

  const terms: string[] = [];
  if (input.termsVersion) terms.push(row("Terms of sale", `version ${inline(input.termsVersion, 40)}`));
  if (input.termsUrl) terms.push(inline(input.termsUrl, 300));

  const text = [
    `Hello ${firstName(input.customerName)},`,
    "",
    "Thank you for your order. This email is your written copy of it — please keep it.",
    "",
    row("Order reference", reference),
    /* O. Reg. 17/05: the written copy of an internet agreement names the
       consumer and the date it was entered into ("Placed", below). */
    ...(inline(input.customerName, 120) ? [row("Customer", inline(input.customerName, 120))] : []),
    row("Placed", `${formatDate(input.placedAt)}, ${formatTime(input.placedAt)} (Toronto time)`),
    ...paymentLines(input),
    "",
    "WHAT YOU ORDERED",
    ...itemLines,
    "",
    ...totals,
    ...ecoInStore,
    "",
    "WHEN AND WHERE",
    ...fulfilmentLines(input),
    "",
    "CANCELLING OR CHANGING YOUR ORDER",
    ...cancellationLines(input, seller),
    ...(terms.length > 0 ? ["", ...terms] : []),
    ...(input.orderUrl ? ["", "Your order online:", inline(input.orderUrl, 500)] : []),
    "",
    "SELLER",
    ...sellerBlock(seller),
  ].join("\n");

  return {
    kind: "order_confirmation",
    subject: payInStore
      ? `Order ${reference} confirmed — nothing charged, pay in store`
      : input.payment.method === "demo"
        ? `Demo order ${reference}`
        : `Order ${reference} confirmed — your receipt`,
    text,
    orderId: input.orderId,
    relatedRef: reference,
    dedupeKey: `order_confirmation:${input.orderId}`,
  };
}

/* ───────────────────────────────────────────── the order was not placed ── */

/** Why an order the customer already believes in is not going to happen. */
export type OrderNotPlacedReason = "refused" | "paused" | "failed" | "abandoned";

export type CustomerOrderNotPlacedInput = {
  orderId: number;
  /** The reference the customer was shown. */
  reference: string;
  customerName?: string | null;
  reason: OrderNotPlacedReason;
  /** What Kaissa said, for a refusal or a pause. Shown on one line. */
  shopMessage?: string | null;
  /** True when a card hold was taken and has now been released. */
  heldCard: boolean;
  seller?: SellerParticulars;
};

const NOT_PLACED_SUBJECT: Record<OrderNotPlacedReason, string> = {
  refused: "Your order could not be filled — nothing has been charged",
  paused: "Your order could not be placed — nothing has been charged",
  failed: "Your order could not be placed — nothing has been charged",
  abandoned: "Your order could not be confirmed — nothing has been charged",
};

/** What happened, in the words someone reads on their phone. */
const NOT_PLACED_WHAT: Record<OrderNotPlacedReason, string[]> = {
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
    "We could not confirm your order with the shop. The website kept trying for as long as it",
    "safely could, and the order never went through.",
  ],
};

/** What to do next, if they still want the tires. */
const NOT_PLACED_NEXT: Record<OrderNotPlacedReason, string[]> = {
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
 * The customer was told their order was received; it then turned out to be
 * refused, paused, broken or held too long to be safe. Its own kind
 * (customer_order_not_placed), because the shop's alert about the same order
 * is a different letter to a different person and must not be filed with it
 * as urgent shop mail (P-096).
 */
export function customerOrderNotPlacedEmail(input: CustomerOrderNotPlacedInput): TemplatedEmail {
  const seller = input.seller ?? sellerParticulars();
  const reference = inline(input.reference, 40);
  const shopSaid =
    (input.reason === "refused" || input.reason === "paused") && input.shopMessage
      ? ["", `The shop's system said: ${inline(input.shopMessage, 300)}`]
      : [];
  const charged = input.heldCard
    ? [
        "Your card was authorised when you ordered, never charged, and that hold has been",
        "released. Your bank can take a few days to drop it off your statement.",
      ]
    : ["Nothing has been charged."];

  const text = [
    `Hello ${firstName(input.customerName ?? "")},`,
    "",
    ...NOT_PLACED_WHAT[input.reason],
    ...shopSaid,
    "",
    ...charged,
    "",
    ...NOT_PLACED_NEXT[input.reason],
    "",
    row("Your order", reference),
    "",
    `${seller.legalName} · ${seller.phone} · ${seller.email}`,
  ].join("\n");

  return {
    kind: "customer_order_not_placed",
    subject: NOT_PLACED_SUBJECT[input.reason],
    text,
    orderId: input.orderId,
    relatedRef: reference,
    dedupeKey: `customer_order_not_placed:${input.orderId}`,
  };
}
