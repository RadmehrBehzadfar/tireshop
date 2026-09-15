import { Chip } from "@/components/ui";

/**
 * Order, storage and appointment statuses as Chips.
 *
 * Three treatments only: neutral (the Chip's own resting state), Confirm for
 * anything settled or good, and a Torch outline for the one or two states that
 * are asking the customer to do something. Torch is never a fill here — a page
 * of filled chips would blow the 5% budget on its own.
 *
 * The colour overrides carry Tailwind's important modifier because they are
 * fighting the Chip's own `border-edge` / `text-steel`, and two utilities that
 * set the same property have equal specificity: source order would decide,
 * which is not something a component should depend on.
 */

type Tone = "neutral" | "good" | "attention";

const TONE: Record<Tone, string | undefined> = {
  neutral: undefined,
  good: "border-confirm! text-confirm!",
  attention: "border-torch! text-torch!",
};

type Entry = { label: string; tone: Tone };

const ORDER: Record<string, Entry> = {
  pending: { label: "Pending", tone: "neutral" },
  paid: { label: "Paid", tone: "good" },
  scheduled: { label: "Scheduled", tone: "neutral" },
  in_service: { label: "In service", tone: "attention" },
  fulfilled: { label: "Fulfilled", tone: "good" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  refunded: { label: "Refunded", tone: "neutral" },
};

const STORAGE: Record<string, Entry> = {
  awaiting_dropoff: { label: "Awaiting drop-off", tone: "neutral" },
  active: { label: "In the rack", tone: "good" },
  ready_for_swap: { label: "Ready to swap", tone: "attention" },
  completed: { label: "Returned", tone: "neutral" },
  expired: { label: "Expired", tone: "neutral" },
  cancelled: { label: "Cancelled", tone: "neutral" },
};

const APPOINTMENT: Record<string, Entry> = {
  booked: { label: "Booked", tone: "good" },
  confirmed: { label: "Confirmed", tone: "good" },
  in_service: { label: "In service", tone: "attention" },
  completed: { label: "Completed", tone: "neutral" },
  no_show: { label: "No show", tone: "neutral" },
  cancelled: { label: "Cancelled", tone: "neutral" },
};

/** Turns `ready_for_swap` into `Ready for swap` for anything unmapped. */
function fallback(status: string): Entry {
  const words = status.replace(/_/g, " ");
  return { label: words.charAt(0).toUpperCase() + words.slice(1), tone: "neutral" };
}

function render(entry: Entry) {
  return <Chip className={TONE[entry.tone]}>{entry.label}</Chip>;
}

export function OrderStatusChip({ status }: { status: string }) {
  return render(ORDER[status] ?? fallback(status));
}

export function StorageStatusChip({ status }: { status: string }) {
  return render(STORAGE[status] ?? fallback(status));
}

export function AppointmentStatusChip({ status }: { status: string }) {
  return render(APPOINTMENT[status] ?? fallback(status));
}

/** The plain-English label without the chip, for prose and headings. */
export function storageStatusLabel(status: string): string {
  return (STORAGE[status] ?? fallback(status)).label;
}
