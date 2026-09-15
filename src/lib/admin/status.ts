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

import type { AppointmentStatus, OrderStatus, StorageStatus } from "@/db";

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

/** What the counter is actually allowed to do next. */
export const ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  pending: ["paid", "cancelled"],
  paid: ["scheduled", "in_service", "fulfilled", "refunded"],
  scheduled: ["in_service", "fulfilled", "cancelled"],
  in_service: ["fulfilled", "cancelled"],
  fulfilled: ["refunded"],
  cancelled: [],
  refunded: [],
};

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

export const APPOINTMENT_TRANSITIONS: Record<AppointmentStatus, AppointmentStatus[]> = {
  booked: ["confirmed", "in_service", "cancelled"],
  confirmed: ["in_service", "no_show", "cancelled"],
  in_service: ["completed"],
  completed: [],
  no_show: ["booked"],
  cancelled: ["booked"],
};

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
