import { cn } from "@/lib/cn";
import {
  APPOINTMENT_STATUS_LABELS,
  APPOINTMENT_STATUS_TONES,
  ORDER_STATUS_LABELS,
  ORDER_STATUS_TONES,
  PROMOTION_WINDOW_TONES,
  STORAGE_STATUS_LABELS,
  STORAGE_STATUS_TONES,
  TONE_CLASSES,
  type StatusTone,
} from "@/lib/admin/status";
import type { AppointmentStatus, OrderStatus, StorageStatus } from "@/db";

const SHELL =
  "inline-flex items-center whitespace-nowrap chamfer-7 border px-[8px] py-[2px] font-mono text-[10px] uppercase leading-[16px] tracking-[0.12em]";

export function StatusPill({
  label,
  tone,
  className,
}: {
  label: string;
  tone: StatusTone;
  className?: string;
}) {
  return <span className={cn(SHELL, TONE_CLASSES[tone], className)}>{label}</span>;
}

export function OrderStatusPill({ status }: { status: string }) {
  const key = status as OrderStatus;
  return (
    <StatusPill
      label={ORDER_STATUS_LABELS[key] ?? status}
      tone={ORDER_STATUS_TONES[key] ?? "neutral"}
    />
  );
}

export function AppointmentStatusPill({ status }: { status: string }) {
  const key = status as AppointmentStatus;
  return (
    <StatusPill
      label={APPOINTMENT_STATUS_LABELS[key] ?? status}
      tone={APPOINTMENT_STATUS_TONES[key] ?? "neutral"}
    />
  );
}

export function StorageStatusPill({ status }: { status: string }) {
  const key = status as StorageStatus;
  return (
    <StatusPill
      label={STORAGE_STATUS_LABELS[key] ?? status}
      tone={STORAGE_STATUS_TONES[key] ?? "neutral"}
    />
  );
}

export function PromotionWindowPill({ window, label }: { window: string; label: string }) {
  return <StatusPill label={label} tone={PROMOTION_WINDOW_TONES[window] ?? "neutral"} />;
}
