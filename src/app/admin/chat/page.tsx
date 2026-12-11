/**
 * /admin/chat — what the shop assistant told customers (P-091). Owner only.
 *
 * Read-only on purpose: a transcript is a record, and the only thing anyone
 * should do with it is read it — for quality, or when a customer says "your
 * website told me". Conversations older than the chat retention period are
 * not shown even if the retention job has not reached them yet.
 *
 * Messages are stored with card-like numbers redacted (chat/guardrails.ts)
 * and are rendered as plain text.
 */

import { Footnote, PageHeader } from "@/components/admin/Shell";
import {
  EmptyRow,
  Pagination,
  RowLink,
  TBody,
  TD,
  TH,
  THead,
  TR,
  Table,
  TableFrame,
  Tick,
  TickHead,
} from "@/components/admin/Table";
import { readPage } from "@/components/admin/urls";
import { CHATS_PER_PAGE, listChatConversations } from "@/lib/admin/queries";
import { formatDayGap, formatDayTime, requestNow } from "@/lib/admin/time";
import { requireRole } from "@/lib/auth/session";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Chat transcripts · BandB",
};

const PATH = "/admin/chat";

export default async function ChatListPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // Owner only, here and again in the query.
  await requireRole("owner");

  const params = await searchParams;
  const result = await listChatConversations({ page: readPage(params) });
  const now = requestNow();

  return (
    <>
      <PageHeader
        eyebrow="Admin · chat"
        title="Chat transcripts"
        description={`Conversations with the shop assistant from the last ${result.retentionDays} days, newest first. Read-only.`}
      />

      <TableFrame>
        <Table minWidth={860}>
          <THead>
            <tr>
              <TickHead />
              <TH>Last message</TH>
              <TH>Who</TH>
              <TH>Opened with</TH>
              <TH align="right">Messages</TH>
              <TH>Answered by</TH>
            </tr>
          </THead>
          <TBody>
            {result.rows.length === 0 ? (
              <EmptyRow colSpan={6}>
                No conversations in the last {result.retentionDays} days.
              </EmptyRow>
            ) : (
              result.rows.map((row) => (
                <TR key={row.id}>
                  <Tick />
                  <TD mono muted>
                    <RowLink href={`${PATH}/${row.id}`} mono>
                      {formatDayTime(row.lastMessageAt)}
                    </RowLink>
                    <span className="mt-s-1 block">{formatDayGap(now, row.lastMessageAt)}</span>
                  </TD>
                  <TD>
                    {row.customerId == null ? (
                      <span className="text-steel">Signed-out visitor</span>
                    ) : (
                      <RowLink href={`/admin/customers/${row.customerId}`}>
                        {row.customerName ?? `Account #${row.customerId}`}
                      </RowLink>
                    )}
                  </TD>
                  <TD muted>
                    <span className="block max-w-[48ch] truncate">{row.opening ?? "—"}</span>
                  </TD>
                  <TD align="right" mono>
                    {row.messageCount}
                  </TD>
                  <TD mono muted>
                    {row.provider}
                  </TD>
                </TR>
              ))
            )}
          </TBody>
        </Table>
      </TableFrame>

      <Pagination
        path={PATH}
        params={{}}
        page={result.page}
        pageCount={result.pageCount}
        total={result.total}
        unit={result.total === 1 ? "conversation" : "conversations"}
      />

      <Footnote>
        {CHATS_PER_PAGE} to a page. Anything shaped like a card number is redacted before a message
        is stored; everything else is as the visitor typed it. Conversations are deleted after{" "}
        {result.retentionDays} days.
      </Footnote>
    </>
  );
}
