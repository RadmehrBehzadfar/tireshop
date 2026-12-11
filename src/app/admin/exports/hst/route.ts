/**
 * GET /admin/exports/hst[?from=YYYY-MM&to=YYYY-MM] — the monthly tax summary
 * as CSV: net sales, eco fees, HST collected and gross by the month orders
 * were paid, and refunds by the month they were recorded. The same numbers as
 * the table on /admin/reports (both come from `taxSummary`). Defaults to the
 * last twelve months. Owner only.
 */

import { hstExport } from "@/lib/admin/queries";
import { toDateInput } from "@/lib/admin/time";

import { auditExport, csvResponse, describeRange, exportFilename, money, monthRange, ownerOrNotFound, type CsvCell } from "../csv";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const refused = await ownerOrNotFound();
  if (refused) return refused;

  const range = monthRange(new URL(request.url));
  const filename = exportFilename("hst");
  await auditExport(filename, describeRange(range));
  const months = await hstExport(range);

  const totals = months.reduce(
    (sum, month) => ({
      orders: sum.orders + month.orders,
      net: sum.net + month.netSalesCents,
      eco: sum.eco + month.ecoFeeCents,
      tax: sum.tax + month.taxCents,
      gross: sum.gross + month.grossCents,
      refunds: sum.refunds + month.refunds,
      refunded: sum.refunded + month.refundedCents,
    }),
    { orders: 0, net: 0, eco: 0, tax: 0, gross: 0, refunds: 0, refunded: 0 },
  );

  const lines: CsvCell[][] = [
    [
      "month",
      "orders_paid",
      "net_sales",
      "eco_fees",
      "hst_collected",
      "charged",
      "refunds",
      "refunded_incl_hst",
    ],
    ...months.map((month) => [
      // YYYY-MM of the Toronto month.
      toDateInput(month.start).slice(0, 7),
      month.orders,
      money(month.netSalesCents),
      money(month.ecoFeeCents),
      money(month.taxCents),
      money(month.grossCents),
      month.refunds,
      money(month.refundedCents),
    ]),
    [
      "total",
      totals.orders,
      money(totals.net),
      money(totals.eco),
      money(totals.tax),
      money(totals.gross),
      totals.refunds,
      money(totals.refunded),
    ],
  ];

  return csvResponse(filename, lines);
}
