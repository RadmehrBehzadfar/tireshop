/**
 * GET /admin/exports/customers — every open customer account, with paid order
 * count and lifetime value net of refunds. Closed accounts are left out: their
 * contact details were erased at the customer's request. Owner only.
 * Streamed; see ../csv.ts.
 */

import { openCustomersExport } from "@/lib/admin/queries";

import { auditExport, exportFilename, money, ownerOrNotFound, streamCsv, when } from "../csv";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HEADER = [
  "customer_id",
  "name",
  "email",
  "phone",
  "city",
  "account_type",
  "marketing_opt_in",
  "joined",
  "paid_orders",
  "lifetime_net",
  "last_order",
] as const;

export async function GET(): Promise<Response> {
  const refused = await ownerOrNotFound();
  if (refused) return refused;

  const filename = exportFilename("customers");
  await auditExport(filename, "everything");
  const cursor = await openCustomersExport();
  return streamCsv(filename, HEADER, cursor, (row) => [
    row.id,
    row.name,
    row.email,
    row.phone,
    row.city,
    row.accountType,
    row.marketingOptIn,
    when(row.createdAt),
    row.orderCount,
    money(row.lifetimeCents),
    when(row.lastOrderAt),
  ]);
}
