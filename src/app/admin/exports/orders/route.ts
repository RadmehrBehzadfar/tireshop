/**
 * GET /admin/exports/orders[?from=YYYY-MM-DD&to=YYYY-MM-DD] — every order
 * placed in the range (all of them without one), every status, as CSV.
 * Owner only. Streamed; see ../csv.ts.
 */

import { openOrdersExport } from "@/lib/admin/queries";

import { auditExport, dayRange, describeRange, exportFilename, money, ownerOrNotFound, streamCsv, when } from "../csv";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HEADER = [
  "reference",
  "placed",
  "paid",
  "status",
  "payment_status",
  "payment_method",
  "fulfilment",
  "customer_id",
  "name",
  "email",
  "phone",
  "subtotal",
  "discount",
  "eco_fee",
  "installation_included",
  "hst",
  "total",
  "refunded",
  "kept",
  "kaissa_order_number",
] as const;

export async function GET(request: Request): Promise<Response> {
  const refused = await ownerOrNotFound();
  if (refused) return refused;

  const range = dayRange(new URL(request.url));
  const filename = exportFilename("orders");
  await auditExport(filename, describeRange(range));
  const cursor = await openOrdersExport(range);
  return streamCsv(filename, HEADER, cursor, (row) => [
    row.reference,
    when(row.placedAt),
    when(row.paidAt),
    row.status,
    row.paymentStatus,
    row.paymentMethod,
    row.fulfilment,
    row.customerId,
    row.name,
    row.email,
    row.phone,
    money(row.subtotalCents),
    money(row.discountCents),
    money(row.ecoFeeCents),
    money(row.installationCents),
    money(row.taxCents),
    money(row.totalCents),
    money(row.refundedCents),
    money(row.totalCents - row.refundedCents),
    row.kaissaOrderNumber,
  ]);
}
