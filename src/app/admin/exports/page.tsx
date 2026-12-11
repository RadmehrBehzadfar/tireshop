/**
 * /admin/exports — the owner's CSV downloads (P-066).
 *
 * Plain GET forms rather than links: a link can be prefetched, and a
 * prefetch of an export route would run the export. Each file is streamed by
 * a route handler beside this page and is owner-only there too.
 */

import { FieldRow, TextInput } from "@/components/admin/Field";
import { Footnote, PageHeader, Section } from "@/components/admin/Shell";
import { Button } from "@/components/ui";
import { requireRole } from "@/lib/auth/session";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Exports · BandB",
};

type ExportForm = {
  action: string;
  title: string;
  description: string;
  range: "day" | "month" | null;
};

const EXPORTS: ExportForm[] = [
  {
    action: "/admin/exports/hst",
    title: "HST and eco fees by month",
    description:
      "Net sales, tire recycling fees, HST collected and the total charged, by the month orders were paid; refunds by the month they were recorded. Leave the months empty for the last twelve.",
    range: "month",
  },
  {
    action: "/admin/exports/orders",
    title: "Orders",
    description:
      "One row per order placed in the range, every status, with the money broken down and what was refunded. Leave the dates empty for every order.",
    range: "day",
  },
  {
    action: "/admin/exports/order-lines",
    title: "Order lines",
    description:
      "One row per line of every order placed in the range, with the landed cost recorded at the time of sale.",
    range: "day",
  },
  {
    action: "/admin/exports/customers",
    title: "Customers",
    description:
      "Every open customer account with contact details, paid order count and lifetime value. Closed accounts are left out.",
    range: null,
  },
  {
    action: "/admin/exports/storage",
    title: "Storage contracts",
    description: "Every contract, every status, with the rack, the dates and the customer to call.",
    range: null,
  },
];

export default async function ExportsPage() {
  await requireRole("owner");

  return (
    <>
      <PageHeader
        eyebrow="Admin · exports"
        title="Exports"
        description="Spreadsheets for the bookkeeper and for the shop's own records. Every file holds customer data: keep it off shared drives and delete it when it has served its purpose."
      />

      <div className="flex flex-col gap-s-4">
        {EXPORTS.map((entry) => (
          <Section key={entry.action} title={entry.title} description={entry.description} className="mt-0">
            <form
              method="get"
              action={entry.action}
              className="chamfer-14 flex flex-wrap items-end gap-s-4 border border-edge bg-panel p-s-5"
            >
              {entry.range === "day" && (
                <>
                  <FieldRow label="Placed from" htmlFor={`${entry.action}-from`}>
                    <TextInput id={`${entry.action}-from`} type="date" name="from" mono />
                  </FieldRow>
                  <FieldRow label="Placed to" htmlFor={`${entry.action}-to`}>
                    <TextInput id={`${entry.action}-to`} type="date" name="to" mono />
                  </FieldRow>
                </>
              )}
              {entry.range === "month" && (
                <>
                  <FieldRow label="From month" htmlFor={`${entry.action}-from`}>
                    <TextInput id={`${entry.action}-from`} type="month" name="from" mono />
                  </FieldRow>
                  <FieldRow label="To month" htmlFor={`${entry.action}-to`}>
                    <TextInput id={`${entry.action}-to`} type="month" name="to" mono />
                  </FieldRow>
                </>
              )}
              <Button type="submit" variant="secondary" size="sm">
                Download CSV
              </Button>
            </form>
          </Section>
        ))}
      </div>

      <Footnote>
        Dates and times are Toronto time. Money is in dollars with two decimals. Text a customer
        typed that a spreadsheet would read as a formula is prefixed with an apostrophe. Every
        download is written to the audit log with your account, the file and the range.
      </Footnote>
    </>
  );
}
