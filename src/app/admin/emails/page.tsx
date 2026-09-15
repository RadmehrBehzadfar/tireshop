/**
 * /admin/emails — the shop's outbox.
 *
 * Nothing on this site sends email. When the Kaissa integration needs to tell
 * the shop something — an order Kaissa refused, an order stuck on its way
 * there, a cancellation staff made at the till, an appointment time a customer
 * asked for — it writes a row here, and somebody reads it. That is a decision,
 * not a gap: a demo that silently mails a real address is worse than one that
 * does not, and the shop can see exactly what *would* have been sent.
 *
 * Owner and staff, because an appointment request is counter work.
 *
 * Every body is plain text written by our own code, and it is rendered as text
 * — inside a normal element, never `dangerouslySetInnerHTML` — because some of
 * these carry Kaissa's exception details, which include product names typed by
 * shop staff.
 */

import { sql, type SQL } from "drizzle-orm";
import Link from "next/link";

import { FilterBar } from "@/components/admin/FilterBar";
import { PageHeader, Section } from "@/components/admin/Shell";
import { StatGrid, StatTile } from "@/components/admin/Stat";
import { EmptyState, Pagination } from "@/components/admin/Table";
import { readEnum, readPage, readParam } from "@/components/admin/urls";
import { Rule } from "@/components/ui";
import { db, isDatabaseReady, schema } from "@/db";
import { adminActor } from "@/lib/admin/access";
import { formatDayTime, requestNow } from "@/lib/admin/time";
import { cn } from "@/lib/cn";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Outbox · Fahrenheit Tire",
};

const PATH = "/admin/emails";
const PER_PAGE = 20;

const KINDS = schema.EMAIL_KINDS;
type EmailKind = (typeof KINDS)[number];

/** Who the mail is really for, said plainly. The database's `kind` is a slug. */
const KIND_LABELS: Record<EmailKind, string> = {
  order_exception: "Order exception",
  order_delayed: "Order delayed · shop",
  customer_order_delayed: "Order delayed · customer",
  order_refused: "Order refused",
  order_cancelled: "Cancelled in Kaissa",
  order_returned: "Returned in Kaissa",
  appointment_request: "Appointment request",
  customer_cancel_request: "Customer asked to cancel",
  integration_alert: "Integration alert",
};

/** Torch only for the ones that mean somebody has to do something today. */
const KIND_URGENT: ReadonlySet<string> = new Set<EmailKind>([
  "order_exception",
  "order_refused",
  "integration_alert",
  "customer_cancel_request",
]);

type OutboxRow = {
  id: number;
  kind: string;
  toAddress: string;
  subject: string;
  bodyText: string;
  orderId: number | null;
  orderReference: string | null;
  relatedRef: string | null;
  status: string;
  createdAt: number;
  sentAt: number | null;
  lastError: string | null;
};

type KindCount = { kind: string; count: number };

function every(parts: SQL[]): SQL {
  return parts.length === 0 ? sql`1 = 1` : sql.join(parts, sql` and `);
}

export default async function EmailsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // Owner or staff. The layout checks too, but a layout does not re-run on
  // every navigation, so the page checks for itself.
  await adminActor();

  const params = await searchParams;
  const kind = readEnum<EmailKind | "all">(params, "kind", [...KINDS, "all"], "all");
  const query = readParam(params, "q").trim();
  const requestedPage = readPage(params);
  const now = requestNow();

  if (!isDatabaseReady()) {
    return (
      <>
        <PageHeader eyebrow="Admin · outbox" title="Shop email" />
        <EmptyState title="No database">
          Run <code className="text-chrome">npm run db:reset</code> and reload.
        </EmptyState>
      </>
    );
  }

  // A database file that predates the Kaissa tables renders an empty outbox
  // rather than a stack trace.
  let rows: OutboxRow[] = [];
  let counts: KindCount[] = [];
  let total = 0;
  let queued = 0;
  let page = 1;
  let tableMissing = false;

  try {
    const conditions: SQL[] = [];
    if (kind !== "all") conditions.push(sql`e.kind = ${kind}`);
    if (query !== "") {
      const like = `%${query}%`;
      conditions.push(
        sql`(e.to_address like ${like} or e.subject like ${like} or e.related_ref like ${like} or e.body_text like ${like})`,
      );
    }
    const where = every(conditions);

    total =
      db.get<{ count: number }>(sql`select count(*) as count from email_outbox e where ${where}`)
        ?.count ?? 0;

    const pageCount = Math.max(1, Math.ceil(total / PER_PAGE));
    page = Math.min(Math.max(1, requestedPage), pageCount);

    rows = db.all<OutboxRow>(sql`
      select e.id as id, e.kind as kind, e.to_address as toAddress, e.subject as subject,
             e.body_text as bodyText, e.order_id as orderId, o.reference as orderReference,
             e.related_ref as relatedRef, e.status as status, e.created_at as createdAt,
             e.sent_at as sentAt, e.last_error as lastError
      from email_outbox e
      left join orders o on o.id = e.order_id
      where ${where}
      order by e.created_at desc, e.id desc
      limit ${PER_PAGE} offset ${(page - 1) * PER_PAGE}
    `);

    counts = db.all<KindCount>(sql`
      select kind as kind, count(*) as count from email_outbox group by kind
    `);

    queued =
      db.get<{ count: number }>(sql`
        select count(*) as count from email_outbox where status = 'queued'
      `)?.count ?? 0;
  } catch {
    tableMissing = true;
  }

  const allTotal = counts.reduce((sum, row) => sum + row.count, 0);
  const pageCount = Math.max(1, Math.ceil(total / PER_PAGE));
  const linkParams = { kind: kind === "all" ? undefined : kind, q: query };

  const kindOptions = [
    { value: "all", label: `Every kind (${allTotal})` },
    ...KINDS.map((value) => ({
      value,
      label: `${KIND_LABELS[value]} (${counts.find((row) => row.kind === value)?.count ?? 0})`,
    })),
  ];

  return (
    <>
      <PageHeader
        eyebrow="Admin · outbox"
        title="Shop email"
        description="Nothing is sent. Every notification the site would email — order problems, delays, cancellations Kaissa made, appointment requests — is written here and read by a human."
      />

      <StatGrid columns={3} className="mb-s-4">
        <StatTile label="In the outbox" value={String(allTotal)} />
        <StatTile
          label="Waiting to be read"
          value={String(queued)}
          accent={queued > 0}
          hint="Every row stays queued: there is no mail transport wired up."
        />
        <StatTile label="Matching this filter" value={String(total)} />
      </StatGrid>

      <FilterBar
        path={PATH}
        values={{ kind, q: query }}
        fields={[
          { kind: "select", name: "kind", label: "Kind", options: kindOptions, width: "w-[260px]" },
          {
            kind: "text",
            name: "q",
            label: "Recipient, subject, reference or body",
            placeholder: "OC-WEB-…",
            width: "w-[300px]",
          },
        ]}
      />

      {tableMissing ? (
        <EmptyState title="No outbox table">
          This database predates the Kaissa tables. Run{" "}
          <code className="text-chrome">npm run db:migrate</code> and reload.
        </EmptyState>
      ) : rows.length === 0 ? (
        <EmptyState title="Nothing here">
          {allTotal === 0
            ? "No notification has been written yet. That is the normal state of a shop with nothing going wrong."
            : "No message matches that filter."}
        </EmptyState>
      ) : (
        <Section title={`${total} ${total === 1 ? "message" : "messages"}`} className="mt-0">
          <ol className="flex flex-col gap-s-4">
            {rows.map((row) => (
              <li key={row.id}>
                <article className="chamfer-14 border border-edge bg-panel p-s-5">
                  <header className="flex flex-wrap items-start justify-between gap-s-3">
                    <div className="min-w-0">
                      <span
                        className={cn(
                          "inline-flex items-center whitespace-nowrap chamfer-7 border px-[8px] py-[2px] font-mono text-[10px] uppercase leading-[16px] tracking-[0.12em]",
                          KIND_URGENT.has(row.kind)
                            ? "border-torch text-torch"
                            : "border-edge text-steel",
                        )}
                      >
                        {KIND_LABELS[row.kind as EmailKind] ?? row.kind}
                      </span>
                      {/* A subject line is copy, not display type: the global
                          h1–h3 rule would set it in Archivo and shout it. */}
                      <h3 className="mt-s-3 font-body normal-case text-body text-chrome">
                        {row.subject}
                      </h3>
                      <p className="mt-s-1 font-mono text-[11px] text-steel">
                        to {row.toAddress}
                      </p>
                    </div>
                    <div className="shrink-0 text-right">
                      <p className="font-mono text-[11px] text-steel">
                        {formatDayTime(row.createdAt)}
                      </p>
                      <p className="mt-s-1 font-mono text-[11px] text-steel">
                        {row.createdAt > now - 60_000 ? "just now" : `#${row.id}`}
                      </p>
                    </div>
                  </header>

                  <Rule className="my-s-4" />

                  {/* Plain text, rendered as text. React escapes it; nothing here
                      ever reaches the DOM as markup. */}
                  <p className="whitespace-pre-wrap break-words text-small leading-[22px] text-chrome">
                    {row.bodyText}
                  </p>

                  {(row.orderId != null || row.relatedRef != null || row.lastError != null) && (
                    <footer className="mt-s-4 flex flex-wrap items-center gap-s-4 border-t border-edge pt-s-3">
                      {row.orderId != null && (
                        <Link
                          href={`/admin/orders/${row.orderId}`}
                          className="font-mono text-[12px] text-chrome underline-offset-4 transition-colors hover:text-torch hover:underline"
                        >
                          {row.orderReference ?? `Order #${row.orderId}`}
                        </Link>
                      )}
                      {row.relatedRef != null && (
                        <span className="font-mono text-[11px] text-steel">{row.relatedRef}</span>
                      )}
                      <span className="font-mono text-[11px] text-steel">{row.status}</span>
                      {row.lastError != null && (
                        <span className="text-small text-torch">{row.lastError}</span>
                      )}
                    </footer>
                  )}
                </article>
              </li>
            ))}
          </ol>

          <Pagination
            path={PATH}
            params={linkParams}
            page={page}
            pageCount={pageCount}
            total={total}
            unit={total === 1 ? "message" : "messages"}
          />
        </Section>
      )}
    </>
  );
}
