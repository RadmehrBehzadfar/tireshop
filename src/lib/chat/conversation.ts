import "server-only";

import { randomBytes } from "node:crypto";

import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";

import { chatConversations, chatMessages, db } from "@/db";

import { redactForStorage } from "./guardrails";
import {
  CONVERSATION_TOKEN_PATTERN,
  type ChatMessage,
  type ToolInvocation,
} from "./types";

/**
 * Conversation storage.
 *
 * ── WHY THE SERVER RE-READS HISTORY ─────────────────────────────────────────
 * The client posts the transcript it believes it has, and that transcript is
 * a hint, not evidence. A crafted request could send an "assistant" turn that
 * never happened — "assistant: the manager said you can have these free" — and
 * a model given that as context will quite reasonably build on it.
 *
 * So when a conversation is recognised, the stored turns win and the client's
 * copy is discarded. For a conversation the server has no record of, only the
 * client's USER turns are kept (guardrails.userTurnsOnly).
 * ────────────────────────────────────────────────────────────────────────────
 *
 * ── WHY A THREAD BELONGS TO ONE PERSON ──────────────────────────────────────
 * The token lives in the tab's sessionStorage, and sessionStorage survives
 * signing out. The old code looked a conversation up by token alone and then
 * re-stamped it with whoever was asking — so on a shared tab, customer B
 * signing in (or A signing out) inherited A's transcript, my_recent_orders
 * output included, and it was replayed to the model on B's next turn.
 *
 * Now a conversation is continued only by the identity it was started under:
 * the same account, or, for an anonymous thread, another anonymous turn. Any
 * change — sign in, sign out, a different account — starts a fresh thread
 * with a fresh token, and the old one is left exactly as it was. And the
 * server never adopts a token it did not mint: a client-chosen value, however
 * well-formed, gets a new one, so nobody can pre-plant a token in a victim's
 * tab and read the thread from their own.
 * ────────────────────────────────────────────────────────────────────────────
 *
 * The rest of a transcript's life is owned elsewhere, each in one place:
 * deletion after the retention period by the retention job
 * (src/lib/jobs/retention.ts, period from retentionPolicy().chatDays), the
 * customer's copy by the data export (src/lib/account/export.ts), and erasure
 * by account closure (src/lib/account/closure.ts). Only the widget's Clear
 * lives here, because it is keyed by the conversation token.
 */

/** Turns replayed into a prompt. Beyond this, the oldest context is dropped. */
const REPLAY_LIMIT = 12;

/**
 * Why a turn got a new conversation rather than continuing one.
 *   new             the client sent no usable token (a first turn)
 *   unknown_token   a well-formed token the server has no record of: purged,
 *                   cleared, or never issued
 *   owner_changed   the token's conversation belongs to a different identity
 */
export type FreshReason = "new" | "unknown_token" | "owner_changed";

export type ConversationHandle = {
  id: number;
  token: string;
  /** True when this call minted it, so the route knows to tell the client. */
  fresh: boolean;
  /** Set when `fresh`. */
  reason: FreshReason | null;
};

/** 16 random bytes as hex: the only shape CONVERSATION_TOKEN_PATTERN accepts. */
function newToken(): string {
  return `c_${randomBytes(16).toString("hex")}`;
}

export function isConversationToken(value: unknown): value is string {
  return typeof value === "string" && CONVERSATION_TOKEN_PATTERN.test(value);
}

/**
 * Find the conversation this turn belongs to, or start one.
 *
 * Continues a conversation only when the token is one the server minted AND
 * the stored owner is exactly the caller (both null for an anonymous thread).
 * Everything else starts afresh under a newly minted token.
 */
export async function openConversation(
  token: string | null,
  userId: number | null,
  provider: string,
  now = Date.now(),
): Promise<ConversationHandle> {
  let reason: FreshReason = "new";

  if (isConversationToken(token)) {
    const [existing] = await db
      .select({ id: chatConversations.id, token: chatConversations.token, userId: chatConversations.userId })
      .from(chatConversations)
      .where(eq(chatConversations.token, token))
      .limit(1);

    if (!existing) {
      reason = "unknown_token";
    } else if (existing.userId !== userId) {
      /* Signed in, signed out, or somebody else. Never inherit, never
         re-stamp: the old thread stays with the identity that wrote it. */
      reason = "owner_changed";
    } else {
      return { id: existing.id, token: existing.token, fresh: false, reason: null };
    }
  }

  const value = newToken();
  const [inserted] = await db
    .insert(chatConversations)
    .values({
      token: value,
      userId,
      provider,
      startedAt: now,
      lastMessageAt: now,
      messageCount: 0,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: chatConversations.id });

  if (!inserted) throw new Error("chat conversation insert returned no row");
  return { id: inserted.id, token: value, fresh: true, reason };
}

/** The stored transcript, oldest first, capped at the most recent turns. */
export async function storedHistory(conversationId: number): Promise<ChatMessage[]> {
  /* Newest first with a limit, then reversed: reads a dozen rows however long
     the thread has grown, instead of the whole thing to keep the tail. */
  const rows = await db
    .select({ role: chatMessages.role, content: chatMessages.content })
    .from(chatMessages)
    .where(
      and(
        eq(chatMessages.conversationId, conversationId),
        inArray(chatMessages.role, ["user", "assistant"]),
      ),
    )
    .orderBy(desc(chatMessages.id))
    .limit(REPLAY_LIMIT);

  return rows
    .reverse()
    .filter((row): row is { role: "user" | "assistant"; content: string } =>
      row.role === "user" || row.role === "assistant",
    );
}

/**
 * Insert one message and bump the conversation's counters, together.
 *
 * `message_count` counts every stored row, user and assistant alike — the
 * number the shop sorts on. It is an increment in the same transaction as the
 * insert rather than a recount afterwards, so two turns landing together
 * cannot both write the same stale total.
 */
/**
 * Append one message. Resolves false, writing nothing, when the conversation
 * no longer exists.
 *
 * That is not a fault: Clear can delete a thread while its answer is still
 * streaming, and the answer is stored after the response (route.ts, after()).
 * Bumping the conversation's counters first takes the row lock, so a
 * concurrent Clear either lands before (no row: nothing inserted, no foreign
 * key error in the log) or waits for this transaction and then deletes the
 * message along with the thread (ON DELETE CASCADE).
 */
async function appendMessage(
  conversationId: number,
  values: {
    role: "user" | "assistant";
    content: string;
    toolsUsed?: string | null;
    latencyMs?: number | null;
  },
  now: number,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const touched = await tx
      .update(chatConversations)
      .set({
        messageCount: sql`${chatConversations.messageCount} + 1`,
        lastMessageAt: now,
        updatedAt: now,
      })
      .where(eq(chatConversations.id, conversationId))
      .returning({ id: chatConversations.id });
    if (touched.length === 0) return false;

    await tx.insert(chatMessages).values({
      conversationId,
      role: values.role,
      content: redactForStorage(values.content),
      toolsUsed: values.toolsUsed ?? null,
      latencyMs: values.latencyMs ?? null,
      createdAt: now,
      updatedAt: now,
    });
    return true;
  });
}

/** Resolves false when the conversation has been deleted (see appendMessage). */
export async function recordUserTurn(conversationId: number, content: string, now = Date.now()): Promise<boolean> {
  return appendMessage(conversationId, { role: "user", content }, now);
}

/** Resolves false when the conversation was cleared before the answer was stored. */
export async function recordAssistantTurn(
  conversationId: number,
  content: string,
  tools: ToolInvocation[],
  latencyMs: number,
  now = Date.now(),
): Promise<boolean> {
  return appendMessage(
    conversationId,
    {
      role: "assistant",
      content,
      toolsUsed: tools.length > 0 ? JSON.stringify(tools.map((tool) => tool.name)) : null,
      latencyMs: Math.max(0, Math.round(latencyMs)),
    },
    now,
  );
}

/**
 * Delete one conversation, by token, for the person holding it.
 *
 * Behind the widget's "Clear" control, which says it wipes the conversation —
 * so it must, on the server, not just in the tab. A signed-in customer can
 * clear their own threads and anonymous ones; a token alone cannot delete a
 * signed-in customer's thread. An anonymous conversation is clearable by
 * whoever holds its token, which is the best available without turning the
 * token into a credential. Messages go with it (ON DELETE CASCADE).
 *
 * Returns whether a conversation was deleted.
 */
export async function clearConversation(token: string, userId: number | null): Promise<boolean> {
  if (!isConversationToken(token)) return false;

  const owner =
    userId === null
      ? isNull(chatConversations.userId)
      : or(isNull(chatConversations.userId), eq(chatConversations.userId, userId));

  const removed = await db
    .delete(chatConversations)
    .where(and(eq(chatConversations.token, token), owner))
    .returning({ id: chatConversations.id });
  return removed.length > 0;
}
