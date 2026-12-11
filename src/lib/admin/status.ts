/**
 * Status vocabulary for the admin: what each state is called, how it should
 * read, and where it is allowed to go next.
 *
 * The transitions are the important part. A counter tool that lets anyone set
 * any status is a counter tool that produces orders which were refunded before
 * they were paid. Each map below is the whole set of legal moves, and both the
 * buttons and the server action read from it — the UI cannot offer a move the
 * action would reject, and the action never trusts the UI.
 *
 * Tone drives colour only. The palette has no red, and Torch is capped at ~5%
 * of a layout, so "needs a human now" is Torch on a hairline, "settled" is
 * Confirm, "done with" is the disabled grey, and everything else is Chrome.
 */

import type { AppointmentStatus, OrderStatus, PaymentStatus, StorageStatus } from "@/db/enums";
import { ecoFeeFor, taxOn } from "@/lib/money";

export type StatusTone = "neutral" | "attention" | "good" | "dead";

/* ─────────────────────────────────────────────────────────────── orders ──*/

export const ORDER_STATUS_LABELS: Record<OrderStatus, string> = {
  pending: "Pending",
  paid: "Paid",
  scheduled: "Scheduled",
  in_service: "In service",
  fulfilled: "Fulfilled",
  cancelled: "Cancelled",
  refunded: "Refunded",
};

export const ORDER_STATUS_TONES: Record<OrderStatus, StatusTone> = {
  pending: "neutral",
  paid: "good",
  scheduled: "neutral",
  in_service: "attention",
  fulfilled: "good",
  cancelled: "dead",
  refunded: "dead",
};

/**
 * What the counter is actually allowed to do next.
 *
 * The work moves on whether or not it has been paid for: a pay-in-store
 * reservation is fitted first and paid at the till, and a trade account is
 * invoiced net 30. So an unpaid (`pending`) order can be booked in, started
 * and finished; the money column says it is still owed. `paid`, `refunded`
 * and `cancelled` are money decisions and each has its own owner-checked
 * action (see ORDER_WORK_MOVES) — the status buttons never set them.
 */
export const ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  pending: ["paid", "scheduled", "in_service", "fulfilled", "cancelled"],
  paid: ["scheduled", "in_service", "fulfilled", "refunded", "cancelled"],
  scheduled: ["in_service", "fulfilled", "cancelled", "refunded"],
  in_service: ["fulfilled", "cancelled", "refunded"],
  fulfilled: ["refunded"],
  cancelled: [],
  refunded: [],
};

/**
 * The moves `advanceOrderStatus` makes: where the work stands, nothing else.
 * Marking paid needs a payment row, refunding needs an amount and a reason,
 * and cancelling releases bookings and stock — each of those is a form of its
 * own, so no status button can say money moved when it did not.
 */
export const ORDER_WORK_MOVES: readonly OrderStatus[] = ["scheduled", "in_service", "fulfilled"];

/** The work moves open from `status`, in the order the buttons show them. */
export function orderWorkTransitions(status: OrderStatus): OrderStatus[] {
  return (ORDER_TRANSITIONS[status] ?? []).filter((next) => ORDER_WORK_MOVES.includes(next));
}

/** The verb on the button. "Mark paid" reads better than "Set status: paid". */
export const ORDER_TRANSITION_VERBS: Record<OrderStatus, string> = {
  pending: "Reopen as pending",
  paid: "Mark paid",
  scheduled: "Book it in",
  in_service: "Start work",
  fulfilled: "Mark fulfilled",
  cancelled: "Cancel order",
  refunded: "Record refund",
};

/* ──────────────────────────────────────────────────────────── payment ──*/

/**
 * Where the money stands, which is not where the work stands: a fitted set can
 * be unpaid, and a paid set can be waiting for its slot.
 */
export const PAYMENT_STATUS_LABELS: Record<PaymentStatus, string> = {
  unpaid: "Unpaid",
  authorised: "Card held",
  paid: "Paid",
  partially_refunded: "Part refunded",
  refunded: "Refunded",
  voided: "Hold released",
};

export const PAYMENT_STATUS_TONES: Record<PaymentStatus, StatusTone> = {
  unpaid: "attention",
  authorised: "attention",
  paid: "good",
  partially_refunded: "neutral",
  refunded: "dead",
  voided: "dead",
};

/**
 * What the counter actually takes when a customer pays for a web order.
 *
 * Web orders carry no recycling fee by client decision: it is collected in
 * store, with HST on it. So the till takes the order total, plus the fee and
 * its tax when the order did not charge them. The payment row is the order
 * total (that is what the website sold); the fee is the shop's own counter
 * sale, said out loud here so it is never missed and recorded in the audit
 * line of the payment.
 */
export function counterCollection(
  totalCents: number,
  ecoFeeChargedCents: number,
  tireQty: number,
): { orderTotalCents: number; feeCents: number; feeTaxCents: number; collectCents: number } {
  const feeCents = ecoFeeChargedCents === 0 ? ecoFeeFor(tireQty) : 0;
  const feeTaxCents = feeCents === 0 ? 0 : taxOn(feeCents);
  return { orderTotalCents: totalCents, feeCents, feeTaxCents, collectCents: totalCents + feeCents + feeTaxCents };
}

/** Money has been taken on the order and not all of it given back. */
export function paymentTaken(paymentStatus: string): boolean {
  return paymentStatus === "paid" || paymentStatus === "partially_refunded";
}

/**
 * Whether a status move is the OWNER's to make (owner decision: refund,
 * mark-paid and cancel-after-paid authority is owner only).
 *
 *   → paid        records that money was taken
 *   → refunded    gives money back
 *   → cancelled   once money has been taken, cancelling is a refund decision
 *
 * The order page uses this to leave those buttons off a staff session; the
 * status action must apply the same test server-side before it writes.
 */
export function orderTransitionNeedsOwner(to: OrderStatus, paymentStatus: string): boolean {
  if (to === "paid" || to === "refunded") return true;
  if (to === "cancelled") return paymentTaken(paymentStatus) || paymentStatus === "authorised";
  return false;
}

export const FULFILMENT_LABELS: Record<string, string> = {
  install: "Install here",
  pickup: "Counter pickup",
  ship: "Ship out",
  storage: "Into storage",
};

/* ───────────────────────────────────────────────────────── appointments ──*/

export const APPOINTMENT_STATUS_LABELS: Record<AppointmentStatus, string> = {
  booked: "Booked",
  confirmed: "Confirmed",
  in_service: "In service",
  completed: "Completed",
  no_show: "No show",
  cancelled: "Cancelled",
};

export const APPOINTMENT_STATUS_TONES: Record<AppointmentStatus, StatusTone> = {
  booked: "neutral",
  confirmed: "good",
  in_service: "attention",
  completed: "good",
  no_show: "dead",
  cancelled: "dead",
};

/**
 * A cancelled booking gives its slot back (the bay/slot index ignores
 * cancelled rows), so re-booking one re-takes the slot and is refused if
 * somebody else has it by then. A no-show still holds its slot: the ramp sat
 * empty at that hour and the record should say so.
 */
export const APPOINTMENT_TRANSITIONS: Record<AppointmentStatus, AppointmentStatus[]> = {
  booked: ["confirmed", "in_service", "no_show", "cancelled"],
  confirmed: ["in_service", "no_show", "cancelled"],
  in_service: ["completed"],
  completed: [],
  no_show: ["booked"],
  cancelled: ["booked"],
};

/** The verb on the button. */
export const APPOINTMENT_TRANSITION_VERBS: Record<AppointmentStatus, string> = {
  booked: "Re-book",
  confirmed: "Confirm",
  in_service: "Check in",
  completed: "Complete",
  no_show: "No show",
  cancelled: "Cancel",
};

/** Statuses an appointment can be moved to a different slot from. */
export const APPOINTMENT_MOVABLE: readonly AppointmentStatus[] = ["booked", "confirmed"];

export const APPOINTMENT_TYPE_LABELS: Record<string, string> = {
  install: "Install",
  changeover: "Changeover",
  storage_dropoff: "Storage drop-off",
  storage_pickup: "Storage pickup",
  repair: "Repair",
  inspection: "Inspection",
};

/* ───────────────────────────────────────────────────────────── storage ──*/

export const STORAGE_STATUS_LABELS: Record<StorageStatus, string> = {
  awaiting_dropoff: "Awaiting drop-off",
  active: "In the rack",
  ready_for_swap: "Ready to swap",
  completed: "Completed",
  expired: "Expired",
  cancelled: "Cancelled",
};

export const STORAGE_STATUS_TONES: Record<StorageStatus, StatusTone> = {
  awaiting_dropoff: "neutral",
  active: "good",
  ready_for_swap: "attention",
  completed: "dead",
  expired: "dead",
  cancelled: "dead",
};

export const STORAGE_TRANSITIONS: Record<StorageStatus, StorageStatus[]> = {
  awaiting_dropoff: ["active", "cancelled"],
  active: ["ready_for_swap", "completed", "expired"],
  ready_for_swap: ["completed", "active", "expired"],
  completed: [],
  expired: ["active"],
  cancelled: [],
};

/** `storage_contracts.season` names the set IN the rack, not the weather outside. */
export const STORAGE_SEASON_LABELS: Record<string, string> = {
  winter: "Winter set",
  summer: "Summer set",
};

/**
 * A rack code: block letter, rack, shelf — "B-14-03". The mezzanine overflow
 * uses the same shape under block M. Upper-cased and trimmed before it is
 * compared, so "b-14-03 " and "B-14-03" can never be two shelves.
 */
export const RACK_CODE_PATTERN = /^[A-Z]-\d{2}-\d{2}$/;

export function normaliseRackCode(raw: string): string | null {
  const code = raw.trim().toUpperCase();
  return RACK_CODE_PATTERN.test(code) ? code : null;
}

export const STORAGE_TRANSITION_VERBS: Record<StorageStatus, string> = {
  awaiting_dropoff: "Back to awaiting drop-off",
  active: "Racked",
  ready_for_swap: "Open the swap window",
  completed: "Handed back",
  expired: "Mark expired",
  cancelled: "Cancel contract",
};

/* ──────────────────────────────────────────────────────────── promotions ──*/

export const PROMOTION_WINDOW_TONES: Record<string, StatusTone> = {
  live: "good",
  scheduled: "attention",
  expired: "dead",
  paused: "dead",
  archived: "dead",
};

/** One place that knows what a status pill looks like in each tone. */
export const TONE_CLASSES: Record<StatusTone, string> = {
  neutral: "border-edge text-chrome",
  attention: "border-torch text-torch",
  good: "border-edge text-confirm",
  dead: "border-edge text-disabled-text",
};

/* ─────────────────────────────────────────────────────── money totals ──*/

/*
 * `formatCents` in @/lib/money refuses anything past $10,000,000.00: on the
 * money path (a price, a line, an order) a value that large is a bug, and
 * throwing is right. The admin read side also shows SUMS — "value matching"
 * over every order ever placed, lifetime value across all customers, stock at
 * cost, a multi-year HST export — and those pass $10M legitimately once the
 * shop has traded long enough. Thrown from a page, that cap takes the whole
 * screen down to the error boundary; thrown from an export, the download is
 * a 500. So amounts read back for display go through these instead: same
 * output as `formatCents` / `formatCentsPlain` for every in-range value, no
 * cap. A value that is not a safe integer is still a bug, and still throws.
 */

const storedCentsFormatter = new Intl.NumberFormat("en-CA", {
  style: "currency",
  currency: "CAD",
  currencyDisplay: "symbol",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function assertStoredCents(cents: number): number {
  if (!Number.isSafeInteger(cents)) {
    throw new TypeError(`cents must be a safe integer, received ${String(cents)}`);
  }
  return cents;
}

/** `24995` -> `"$249.95"`, `2_500_000_000` -> `"$25,000,000.00"`. Display only. */
export function formatStoredCents(cents: number): string {
  return storedCentsFormatter.format(assertStoredCents(cents) / 100);
}

/**
 * `24995` -> `"249.95"`, `-1500` -> `"-15.00"`. Exact for every safe integer:
 * the dollars and the cents are split with integer arithmetic, so no float
 * division ever rounds a large sum. For CSV and other machine-read cells.
 */
export function formatStoredCentsPlain(cents: number): string {
  const abs = Math.abs(assertStoredCents(cents));
  const remainder = abs % 100;
  const dollars = (abs - remainder) / 100;
  return `${cents < 0 ? "-" : ""}${dollars}.${String(remainder).padStart(2, "0")}`;
}
