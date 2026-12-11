/**
 * GET /admin/exports/storage — every storage contract, every status, with the
 * customer to call about it. Owner only. Streamed; see ../csv.ts.
 */

import { openStorageExport } from "@/lib/admin/queries";

import { auditExport, exportFilename, money, ownerOrNotFound, streamCsv, when } from "../csv";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HEADER = [
  "reference",
  "rack",
  "season",
  "status",
  "starts",
  "ends",
  "season_fee",
  "auto_renew",
  "tires",
  "tire_description",
  "size",
  "reminder_logged",
  "customer_id",
  "customer_name",
  "customer_email",
  "customer_phone",
] as const;

export async function GET(): Promise<Response> {
  const refused = await ownerOrNotFound();
  if (refused) return refused;

  const filename = exportFilename("storage");
  await auditExport(filename, "everything");
  const cursor = await openStorageExport();
  return streamCsv(filename, HEADER, cursor, (row) => [
    row.reference,
    row.bay,
    row.season,
    row.status,
    when(row.startsAt),
    when(row.endsAt),
    money(row.priceCents),
    row.autoRenew,
    row.tireCount,
    row.tireDescription,
    row.sizeCode,
    when(row.reminderSentAt),
    row.customerId,
    row.customerName,
    row.customerEmail,
    row.customerPhone,
  ]);
}
