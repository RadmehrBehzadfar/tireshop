/**
 * Customer-facing wording for a Kaissa order status (section 6.5). Pure and
 * client-safe. Staff change the status inside Kaissa; the website only reads it.
 */

import type { OrderStatus } from "./types";

export type StatusTone = "neutral" | "confirm" | "attention";

export type StatusLabel = { label: string; tone: StatusTone };

const LABELS = new Map<OrderStatus, StatusLabel>([
  // Kaissa has the order but holds no stock for it yet, so this is not a confirmation.
  ["received", { label: "Order received", tone: "neutral" }],
  ["accepted", { label: "Confirmed", tone: "confirm" }],
  ["fulfilled", { label: "Completed", tone: "confirm" }],
  ["cancelled", { label: "Cancelled", tone: "attention" }],
  ["returned", { label: "Returned", tone: "attention" }],
]);

/** A status Kaissa adds later is shown in its own plain words, never as markup. */
const READABLE_UNKNOWN = /^[a-z][a-z0-9 _-]{0,39}$/;

export function kaissaStatusLabel(status: string): StatusLabel {
  const key = typeof status === "string" ? status.trim().toLowerCase() : "";
  const known = LABELS.get(key as OrderStatus);
  if (known) return { ...known };
  if (!READABLE_UNKNOWN.test(key)) return { label: "Status unavailable", tone: "neutral" };
  const words = key.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  return { label: words.charAt(0).toUpperCase() + words.slice(1), tone: "neutral" };
}
