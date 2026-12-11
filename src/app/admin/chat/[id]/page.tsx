/**
 * /admin/chat/[id] — one conversation with the shop assistant. Owner only,
 * read-only. Every message renders as text, never as markup: the visitor's
 * half is whatever they typed.
 */

import Link from "next/link";
import { notFound } from "next/navigation";

import { DataPoint, PageHeader, Section } from "@/components/admin/Shell";
import { getChatTranscript, isRowId } from "@/lib/admin/queries";
import { formatClock, formatDayTime } from "@/lib/admin/time";
import { requireRole } from "@/lib/auth/session";
import { cn } from "@/lib/cn";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Chat transcript · BandB",
};

export default async function ChatTranscriptPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  await requireRole("owner");

  const { id } = await params;
  const conversationId = Number(id);
  if (!isRowId(conversationId)) notFound();

  const transcript = await getChatTranscript(conversationId);
  if (transcript == null) notFound();

  const { conversation, messages } = transcript;

  return (
    <>
      <PageHeader
        eyebrow="Admin · chat"
        title={`Conversation #${conversation.id}`}
        description={`Started ${formatDayTime(conversation.startedAt)} · last message ${formatDayTime(
          conversation.lastMessageAt,
        )} · answered by ${conversation.provider}`}
      />

      <div className="grid gap-s-5 lg:grid-cols-[minmax(0,2fr)_minmax(260px,1fr)]">
        <Section title="Transcript" className="mt-0">
          {messages.length === 0 ? (
            <p className="text-small text-steel">No messages are stored for this conversation.</p>
          ) : (
            <ol className="flex flex-col gap-s-3">
              {messages.map((message) => (
                <li
                  key={message.id}
                  className={cn(
                    "chamfer-14 border border-edge p-s-4",
                    message.role === "user" ? "bg-panel-2" : "bg-panel",
                  )}
                >
                  <p className="font-mono text-mono-label uppercase text-steel">
                    {message.role === "user" ? "Visitor" : "Assistant"} ·{" "}
                    {formatClock(message.createdAt)}
                    {message.latencyMs != null && ` · ${message.latencyMs} ms`}
                  </p>
                  <p className="mt-s-2 whitespace-pre-wrap break-words text-small text-chrome">
                    {message.content}
                  </p>
                  {message.toolsUsed.length > 0 && (
                    <p className="mt-s-2 font-mono text-[11px] text-steel">
                      looked up: {message.toolsUsed.join(", ")}
                    </p>
                  )}
                </li>
              ))}
            </ol>
          )}
          {transcript.truncated && (
            <p className="mt-s-3 text-small text-steel">
              Only the first {messages.length} messages are shown.
            </p>
          )}
        </Section>

        <section className="chamfer-14 h-fit border border-edge bg-panel p-s-5">
          <h2 className="mb-s-4 font-mono text-mono-label uppercase text-steel">Conversation</h2>
          <div className="flex flex-col gap-s-3">
            <DataPoint
              label="Who"
              value={
                conversation.customerId == null ? (
                  "Signed-out visitor"
                ) : (
                  <Link
                    href={`/admin/customers/${conversation.customerId}`}
                    className="underline-offset-4 hover:text-torch hover:underline"
                  >
                    {conversation.customerName ?? `Account #${conversation.customerId}`}
                  </Link>
                )
              }
            />
            <DataPoint label="Messages" value={String(conversation.messageCount)} mono />
            <DataPoint label="Started" value={formatDayTime(conversation.startedAt)} mono />
            <DataPoint label="Last message" value={formatDayTime(conversation.lastMessageAt)} mono />
          </div>
          <p className="mt-s-4 border-t border-edge pt-s-3 text-small text-steel">
            <Link href="/admin/chat" className="text-chrome underline-offset-4 hover:text-torch hover:underline">
              Every conversation
            </Link>
          </p>
        </section>
      </div>
    </>
  );
}
