/**
 * /admin/emails — the shop's email log.
 *
 * Every email the site sends is recorded here: order confirmations and delay
 * notices to customers, and the operational alerts to the shop — an order
 * Kaissa refused, one stuck on its way there, a cancellation staff made at the
 * till, an appointment time a customer asked for. The provider delivers them;
 * this page is where the shop sees what went, what is waiting and what failed.
 *
 * Owner and staff, because an appointment request is counter work.
 *
 * Sign-in and account emails (password resets, verification links, invites)
 * are logged but never shown with a body: the body is not stored, and the
 * query does not even select it for an old row that has one. Staff see those
 * rows as "[withheld]" throughout — which account asked for a reset is the
 * owner's business. See `listOutbox` in lib/admin/queries.
 *
 * The one exception is the hosted demo, whose outbox keeps auth bodies on
 * purpose (the data is fake, and /demo/inbox is how a visitor follows a link):
 * there the OWNER sees them here too, under a notice saying why. Outside a
 * demo the query never selects an auth body at all.
 *
 * Viewing the log is recorded (P-089) by listOutbox itself: the rows name
 * customers and quote their orders, so who on staff read it is part of the
 * breach record.
 *
 * Every body is plain text written by our own code, and it is rendered as text
 * — inside a normal element, never `dangerouslySetInnerHTML` — because some of
 * these carry Kaissa's exception details, which include product names typed by
 * shop staff.
 */

import Link from "next/link";

import { FilterBar } from "@/components/admin/FilterBar";
import { PageHeader, Section } from "@/components/admin/Shell";
import { StatGrid, StatTile } from "@/components/admin/Stat";
import { EmptyState, Pagination } from "@/components/admin/Table";
import { readEnum, readPage, readParam } from "@/components/admin/urls";
import { Card, Rule } from "@/components/ui";
import { EMAIL_KINDS, type EmailKind } from "@/db/enums";
import { listOutbox } from "@/lib/admin/queries";
import { formatDayTime, requestNow } from "@/lib/admin/time";
import { requireRole } from "@/lib/auth/session";
import { cn } from "@/lib/cn";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Outbox · BandB",
};

const PATH = "/admin/emails";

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
  order_confirmation: "Order confirmation",
  customer_order_not_placed: "Order not placed · customer",
  storage_reminder: "Storage swap reminder",
  password_reset: "Password reset link",
  password_changed: "Password changed",
  verify_email: "Email verification",
  staff_invite: "Staff invitation",
  email_change: "Email change link",
  email_changed_notice: "Email changed notice",
  account_closed: "Account closed",
};

/** Torch only for the ones that mean somebody has to do something today. */
const KIND_URGENT: ReadonlySet<string> = new Set<EmailKind>([
  "order_exception",
  "order_refused",
  "integration_alert",
  "customer_cancel_request",
]);

const STATUS_LABELS: Record<string, string> = {
  queued: "waiting to send",
  sending: "sending",
  sent: "sent",
  failed: "failed · will retry",
  dead: "gave up",
};

export default async function EmailsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // Owner or staff. The layout checks too, but a layout does not re-run on
  // every navigation, so the page checks for itself — and listOutbox again.
  await requireRole("owner", "staff");

  const params = await searchParams;
  const kind = readEnum<EmailKind | "all">(params, "kind", [...EMAIL_KINDS, "all"], "all");
  const query = readParam(params, "q").trim();
  const now = requestNow();

  const result = await listOutbox({ kind, query, page: readPage(params) });
  const { rows, counts, total, page, pageCount, backlog } = result;

  const allTotal = counts.reduce((sum, row) => sum + row.count, 0);
  const linkParams = { kind: kind === "all" ? undefined : kind, q: query };

  const kindOptions = [
    { value: "all", label: `Every kind (${allTotal})` },
    ...EMAIL_KINDS.map((value) => ({
      value,
      label: `${KIND_LABELS[value]} (${counts.find((row) => row.kind === value)?.count ?? 0})`,
    })),
  ];

  return (
    <>
      <PageHeader
        eyebrow="Admin · outbox"
        title="Shop email"
        description="Every email the site sends — order confirmations and delays to customers, and the alerts to the shop about order problems, Kaissa cancellations and appointment requests. Sign-in and account emails are listed without their contents."
      />

      {result.demoAuthBodies && (
        <Card className="mb-s-4">
          <p className="font-mono text-mono-label uppercase text-steel">Demo</p>
          <p className="mt-s-2 text-small text-steel">
            Sign-in and account emails are shown in full here because this is the demo, which keeps them so
            their links can be followed. A live shop never stores those bodies, and this page never shows them.
          </p>
        </Card>
      )}

      {backlog.setupRejectedAt != null && (
        <Card className="mb-s-4 border-torch">
          <p className="font-mono text-mono-label uppercase text-torch">Email is held</p>
          <p className="mt-s-2 text-body text-chrome">
            The email provider refused the shop&rsquo;s sender setup, last at{" "}
            <span className="font-mono">{formatDayTime(backlog.setupRejectedAt)}</span>. Nothing
            waiting has been lost: it is held and will go once the setup is fixed.
          </p>
          <p className="mt-s-2 text-small text-steel">
            Check that the sending address or domain is verified with the provider, that the
            account is out of its sandbox and in the right region, that the API key or server
            token set on the server is current, and that the provider has not paused the
            account.
          </p>
        </Card>
      )}

      <StatGrid columns={3} className="mb-s-4">
        <StatTile label="In the log" value={String(allTotal)} />
        <StatTile
          label="Waiting to go out"
          value={String(backlog.waiting)}
          accent={backlog.waiting > 0}
          hint={
            backlog.oldestWaitingSince == null
              ? "Nothing queued or retrying."
              : `Oldest since ${formatDayTime(backlog.oldestWaitingSince)}`
          }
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

      {rows.length === 0 ? (
        <EmptyState title="Nothing here">
          {allTotal === 0
            ? "No email has been written yet."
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
                      ever reaches the DOM as markup. An auth row carries a fixed
                      notice instead of its body — see listOutbox. */}
                  <p
                    className={cn(
                      "whitespace-pre-wrap break-words text-small leading-[22px]",
                      row.auth ? "text-steel" : "text-chrome",
                    )}
                  >
                    {row.bodyText}
                  </p>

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
                    <span className="font-mono text-[11px] text-steel">
                      {STATUS_LABELS[row.status] ?? row.status}
                      {row.sentAt != null && ` · ${formatDayTime(row.sentAt)}`}
                      {row.attempts > 1 && ` · ${row.attempts} attempts`}
                    </span>
                    {row.heldForSetup ? (
                      <span className="text-small text-torch">
                        Held: the provider refused the sender setup.
                      </span>
                    ) : (
                      row.lastError != null && (
                        <span className="text-small text-torch">{row.lastError}</span>
                      )
                    )}
                  </footer>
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
