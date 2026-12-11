/**
 * POST /api/chat — one turn of the storefront assistant, streamed.
 *
 * Server-sent events, one JSON object per `data:` line, typed as
 * ChatStreamEvent. A `done` event always arrives, including after an error, so
 * the widget has exactly one place to re-enable its composer.
 *
 * ── WHY A ROUTE AND NOT A SERVER ACTION ─────────────────────────────────────
 * Server actions cannot stream. A chat that lands as one block after eight
 * seconds feels broken even when it is fast, and streaming is also what lets
 * the widget say which tool is running while it runs.
 *
 * ── WHAT THIS NEVER DOES ────────────────────────────────────────────────────
 * It does not proxy to the model. There is no path through this route that
 * forwards a client-supplied prompt, model name, key, tool list or system
 * instruction upstream. The system prompt is built here, the tool list is
 * computed here from the session, and the key is read here from the
 * environment. All the client controls is the text of one question.
 *
 * ── WHO MAY CALL IT ─────────────────────────────────────────────────────────
 * Only the shop's own pages: both methods refuse a cross-site or same-site
 * (subdomain) request before anything else runs — see src/lib/chat/origin.ts.
 * Then the caller is rate limited in the shared database limiter, per account
 * when signed in and per IP when not (see callerKey for the caller with no
 * trusted IP, who shares one larger bucket).
 * ────────────────────────────────────────────────────────────────────────────
 *
 * DELETE /api/chat { conversationToken } is the widget's "Clear": it deletes
 * the stored conversation, not just the tab's copy.
 */

import { after } from "next/server";

import { getSession, requestClientIp } from "@/lib/auth/session";
import { chatConfig } from "@/lib/chat/config";
import {
  clearConversation,
  isConversationToken,
  openConversation,
  recordAssistantTurn,
  recordUserTurn,
  storedHistory,
  type ConversationHandle,
} from "@/lib/chat/conversation";
import { logSafe, sanitiseInput, userTurnsOnly } from "@/lib/chat/guardrails";
import { isSameOriginRequest } from "@/lib/chat/origin";
import { buildSystemPrompt } from "@/lib/chat/prompt";
import { respond } from "@/lib/chat/provider";
import { CHAT_RATE_LIMITS, checkChatClearRate, checkChatRate, type ChatRateVerdict } from "@/lib/chat/rate-limit";
import { toolLabel, toolsFor } from "@/lib/chat/tools";
import {
  CHAT_ERROR_TEXT,
  type ChatErrorCode,
  type ChatMessage,
  type ChatStreamEvent,
  type ToolContext,
  type ToolInvocation,
} from "@/lib/chat/types";
import { log } from "@/lib/platform/log";
import { hit } from "@/lib/platform/rate-limit";
import { siteOrigin } from "@/lib/platform/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Hard ceiling on the request body. A chat turn is never megabytes. */
const MAX_BODY_BYTES = 32_000;

/** A clear request is one token. */
const MAX_CLEAR_BODY_BYTES = 1_000;

function sse(event: ChatStreamEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

/**
 * A plain 403 for a request that did not come from the shop's pages. Not an
 * SSE error event: the widget never sees this, and a page elsewhere that
 * tried deserves no more than the status.
 */
function forbidden(): Response {
  return new Response("Forbidden", { status: 403, headers: { "cache-control": "no-store" } });
}

/** A complete, well-formed stream that carries nothing but one error. */
function errorStream(code: ChatErrorCode, retryAfterSeconds?: number): Response {
  const body =
    sse({ type: "error", code, message: CHAT_ERROR_TEXT[code] }) + sse({ type: "done", toolsUsed: [] });

  return new Response(body, {
    // 200, deliberately. The stream itself is well formed and the widget reads
    // the error from the event; a non-200 would make some clients discard the
    // body and show nothing at all.
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      connection: "keep-alive",
      ...(retryAfterSeconds ? { "retry-after": String(retryAfterSeconds) } : {}),
    },
  });
}

/** Read a small JSON object body. "too_long" over `limit`; null if it is not a JSON object. */
async function readJson(request: Request, limit: number): Promise<Record<string, unknown> | "too_long" | null> {
  const declared = Number.parseInt(request.headers.get("content-length") ?? "0", 10);
  if (Number.isFinite(declared) && declared > limit) return "too_long";
  try {
    const raw = await request.text();
    if (raw.length > limit) return "too_long";
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Delete a thread whose request was abandoned before its token could reach
 * the tab. Never throws: this runs for a visitor who has already gone.
 */
async function discardAbandoned(conversation: ConversationHandle, userId: number | null): Promise<void> {
  try {
    await clearConversation(conversation.token, userId);
  } catch (error) {
    log.error("chat.discard_abandoned_failed", error, { conversationId: conversation.id });
  }
}

/** Logged once per process, not once per turn. */
let warnedNoClientIp = false;

/** The one bucket every caller with no trusted IP shares. */
const UNKNOWN_CALLER = "ip:unknown";
/**
 * How many ordinary callers' allowance that shared bucket gets. Enough that a
 * few real visitors behind a proxy that names nobody are not locked out by one
 * another; few enough that a script cannot run up the model bill by simply
 * leaving the IP out.
 */
const UNKNOWN_CALLER_SHARE = 5;

type Caller = { key: string; shared: boolean };

/**
 * Throttle per account when we know who it is, per IP when we do not. An
 * account key stops one signed-in user burning quota from several tabs;
 * falling back to IP is the best available for anonymous visitors, and it is
 * imperfect behind carrier-grade NAT. Documented, not hidden.
 *
 * An anonymous caller whose IP no trusted header names (requestClientIp) is
 * counted in ONE shared bucket with a larger allowance (UNKNOWN_CALLER_SHARE):
 * never in no bucket, which would let anyone switch the limit off by sending
 * no usable header. On Vercel the platform always sets the header, so this is
 * a local or misconfigured deployment; it is logged once so an operator sees
 * it. The provider account's own budget cap is the backstop either way.
 */
async function callerKey(userId: number | null): Promise<Caller> {
  if (userId !== null) return { key: `u:${userId}`, shared: false };
  const ip = await requestClientIp();
  if (ip) return { key: `ip:${ip}`, shared: false };
  if (!warnedNoClientIp) {
    warnedNoClientIp = true;
    log.warn("chat.rate_limit_no_client_ip", {
      action: "No trusted client-IP header: anonymous chat turns share one rate-limit bucket.",
    });
  }
  return { key: UNKNOWN_CALLER, shared: true };
}

/** The same two windows as checkChatRate, both counted either way, at the shared bucket's larger allowance. */
async function checkSharedChatRate(now = Date.now()): Promise<ChatRateVerdict> {
  const limits = CHAT_RATE_LIMITS;
  const burst = await hit(`chat:burst:${UNKNOWN_CALLER}`, limits.BURST_MAX * UNKNOWN_CALLER_SHARE, limits.BURST_WINDOW_MS, now);
  const hourly = await hit(`chat:hour:${UNKNOWN_CALLER}`, limits.HOURLY_MAX * UNKNOWN_CALLER_SHARE, limits.HOURLY_WINDOW_MS, now);
  if (!burst.allowed) return { allowed: false, retryAfterSeconds: burst.retryAfterSeconds };
  if (!hourly.allowed) return { allowed: false, retryAfterSeconds: hourly.retryAfterSeconds };
  return { allowed: true };
}

async function checkSharedClearRate(now = Date.now()): Promise<ChatRateVerdict> {
  const limits = CHAT_RATE_LIMITS;
  const verdict = await hit(`chat:clear:${UNKNOWN_CALLER}`, limits.CLEAR_MAX * UNKNOWN_CALLER_SHARE, limits.CLEAR_WINDOW_MS, now);
  return verdict.allowed ? { allowed: true } : { allowed: false, retryAfterSeconds: verdict.retryAfterSeconds };
}

export async function POST(request: Request): Promise<Response> {
  if (!isSameOriginRequest(request.headers, siteOrigin())) return forbidden();

  const config = chatConfig();
  if (config.provider === "off") return errorStream("unavailable");

  const body = await readJson(request, MAX_BODY_BYTES);
  if (body === "too_long") return errorStream("too_long");
  if (!body) return errorStream("bad_request");

  const input = sanitiseInput(body.message, body.history);
  if (!input.ok) return errorStream(input.code);

  let context: ToolContext;
  let conversation: ConversationHandle;
  let history: ChatMessage[];
  let userId: number | null;

  /* Everything before the stream opens touches the database. A failure here
     is answered as an ordinary error event — and logged by event name only,
     because a failed query's message carries its bound parameters. */
  try {
    const session = await getSession();
    userId = session?.id ?? null;

    const caller = await callerKey(userId);
    const verdict = caller.shared ? await checkSharedChatRate() : await checkChatRate(caller.key);
    if (!verdict.allowed) return errorStream("rate_limited", verdict.retryAfterSeconds);

    context = { userId };

    /* Continued only by the identity that started it, and only under a token
       the server minted — see the note at the top of conversation.ts. */
    const token = typeof body.conversationToken === "string" ? body.conversationToken : null;
    conversation = await openConversation(token, userId, config.provider);

    /* The stored transcript wins wherever one exists. For a conversation the
       server has no record of, the client's copy contributes its USER turns
       only — an "assistant" turn in a request is whatever the client typed.
       A thread restarted because the owner changed carries nothing over at
       all: what is on that tab was said to somebody else. */
    if (!conversation.fresh) history = await storedHistory(conversation.id);
    else if (conversation.reason === "owner_changed") history = [];
    else history = userTurnsOnly(input.history);

    await recordUserTurn(conversation.id, input.message);

    /* The visitor left — or pressed Clear — while the thread was being set
       up. A FRESH thread's token has not been sent anywhere yet, so nobody
       could ever continue it or ask for it to be cleared: delete it now
       rather than leave the question on the server until retention. Nothing
       is sent to the model for a request nobody is waiting on. */
    if (request.signal.aborted) {
      if (conversation.fresh) await discardAbandoned(conversation, userId);
      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    }
  } catch (error) {
    log.error("chat.turn_setup_failed", error);
    return errorStream("provider_error");
  }
  const owner = userId;

  const tools = toolsFor(context);
  const system = buildSystemPrompt(context);

  const startedAt = Date.now();
  const encoder = new TextEncoder();
  const abort = new AbortController();

  /* Two ways a turn ends early: the client navigates away, or it outlives the
     configured budget. Both abort the provider so a dropped tab stops costing
     tokens and a hung upstream cannot pin a worker open. */
  request.signal.addEventListener("abort", () => abort.abort(), { once: true });
  const deadline = setTimeout(() => abort.abort(), config.timeoutMs);

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: ChatStreamEvent) => {
        try {
          controller.enqueue(encoder.encode(sse(event)));
        } catch {
          /* The client is gone and the controller is closed. Nothing to do;
             the abort listener has already stopped the provider. */
        }
      };

      let answer = "";
      const used: ToolInvocation[] = [];
      const pendingSince = new Map<string, number>();

      send({ type: "open", conversationToken: conversation.token, provider: config.provider });

      try {
        for await (const event of respond({
          system,
          history,
          message: input.message,
          tools,
          context,
          signal: abort.signal,
        })) {
          if (abort.signal.aborted) break;

          if (event.type === "text") {
            answer += event.delta;
            send({ type: "text", delta: event.delta });
          } else if (event.type === "tool") {
            if (event.phase === "start") {
              pendingSince.set(event.name, Date.now());
            } else {
              const began = pendingSince.get(event.name) ?? Date.now();
              used.push({
                name: event.name,
                ok: event.summary !== "failed",
                summary: event.summary ?? "",
                durationMs: Date.now() - began,
              });
            }
            send({
              type: "tool",
              name: event.name,
              label: toolLabel(event.name),
              phase: event.phase,
            });
          } else {
            send({ type: "error", code: event.code, message: CHAT_ERROR_TEXT[event.code] });
          }
        }
      } catch {
        send({ type: "error", code: "provider_error", message: CHAT_ERROR_TEXT.provider_error });
      } finally {
        clearTimeout(deadline);
        send({ type: "done", toolsUsed: used.map((tool) => tool.name) });
        controller.close();

        /* Persist after the response has been handed over, so writing the
           transcript never delays the last token reaching the customer. */
        const latency = Date.now() - startedAt;
        const abandoned = request.signal.aborted && conversation.fresh && answer.trim().length === 0;
        after(async () => {
          /* Same rule as before the stream opened: a fresh thread whose
             request was dropped before a word of answer had been produced is
             deleted. If the tab did receive the token, its next turn simply
             starts a new thread and carries the question over itself. */
          if (abandoned) {
            await discardAbandoned(conversation, owner);
            return;
          }
          if (answer.trim().length === 0) return;
          try {
            /* Resolves false, storing nothing, if Clear deleted the thread
               while this answer was streaming. That is the visitor's wish,
               not a fault, so it is not logged. */
            await recordAssistantTurn(conversation.id, answer, used, latency);
          } catch (error) {
            /* Losing a transcript row must never surface as a failed answer
               the customer already read. Log the shape, never the content. */
            log.error("chat.persist_turn_failed", error, {
              conversationId: conversation.id,
              ...logSafe(answer),
              provider: config.provider,
            });
          }
        });
      }
    },
    cancel() {
      clearTimeout(deadline);
      abort.abort();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      connection: "keep-alive",
      // Stops nginx and friends buffering the stream into one lump.
      "x-accel-buffering": "no",
    },
  });
}

/**
 * The widget's "Clear": delete the stored conversation.
 *
 * Answers `{ cleared }` and nothing more. Works while the assistant is
 * switched off: deleting what was said is never gated on the feature being on.
 */
export async function DELETE(request: Request): Promise<Response> {
  if (!isSameOriginRequest(request.headers, siteOrigin())) return forbidden();

  const noStore = { "cache-control": "no-store" };
  const body = await readJson(request, MAX_CLEAR_BODY_BYTES);
  if (body === "too_long" || !body) return Response.json({ cleared: false }, { status: 400, headers: noStore });

  const token = body.conversationToken;
  if (!isConversationToken(token)) return Response.json({ cleared: false }, { headers: noStore });

  try {
    const session = await getSession();
    const userId = session?.id ?? null;

    const caller = await callerKey(userId);
    const verdict = caller.shared ? await checkSharedClearRate() : await checkChatClearRate(caller.key);
    if (!verdict.allowed) {
      return Response.json(
        { cleared: false },
        { status: 429, headers: { ...noStore, "retry-after": String(verdict.retryAfterSeconds) } },
      );
    }

    const cleared = await clearConversation(token, userId);
    return Response.json({ cleared }, { headers: noStore });
  } catch (error) {
    log.error("chat.clear_failed", error);
    return Response.json({ cleared: false }, { status: 500, headers: noStore });
  }
}

/** Next would answer these 405 and so confirm the shape of the route. */
export async function GET(): Promise<Response> {
  return new Response("Not found", { status: 404 });
}
