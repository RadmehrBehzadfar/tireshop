/**
 * GET /admin/exports/order-lines[?from=YYYY-MM-DD&to=YYYY-MM-DD] — every line
 * of every order placed in the range, with landed cost. Owner only. Streamed;
 * see ../csv.ts.
 */

import { openOrderLinesExport } from "@/lib/admin/queries";

import { auditExport, dayRange, describeRange, exportFilename, money, ownerOrNotFound, streamCsv, when } from "../csv";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HEADER = [
  "order_reference",
  "placed",
  "paid",
  "order_status",
  "payment_status",
  "sku",
  "name",
  "kind",
  "category",
  "brand",
  "size",
  "qty",
  "unit_price",
  "line_subtotal",
  "line_discount",
  "line_total",
  "unit_cost",
] as const;

export async function GET(request: Request): Promise<Response> {
  const refused = await ownerOrNotFound();
  if (refused) return refused;

  const range = dayRange(new URL(request.url));
  const filename = exportFilename("order-lines");
  await auditExport(filename, describeRange(range));
  const cursor = await openOrderLinesExport(range);
  return streamCsv(filename, HEADER, cursor, (row) => [
    row.orderReference,
    when(row.placedAt),
    when(row.paidAt),
    row.status,
    row.paymentStatus,
    row.sku,
    row.name,
    row.kind,
    row.category,
    row.brandSlug,
    row.sizeCode,
    row.qty,
    money(row.unitPriceCents),
    money(row.lineSubtotalCents),
    money(row.lineDiscountCents),
    money(row.lineTotalCents),
    money(row.unitCostCents),
  ]);
}
