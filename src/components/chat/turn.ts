import type { ChatStreamEvent } from "@/lib/chat/types";

/**
 * One turn of the assistant from the browser's side, with no React in it, so
 * the rules below can be tested in node. They are, in
 * src/app/api/chat/__tests__/route.test.mjs ("Clear pressed before the first
 * answer's token arrives…", "the widget's turn completes normally…"), which
 * drives startTurn/discard against the real route handler rather than a mock
 * of it, so the DELETE it sends is proven to delete the thread.
 *
 * ── WHY "DISCARD" IS NOT THE SAME AS "STOP" ─────────────────────────────────
 * The server creates the thread and stores the visitor's message BEFORE it
 * answers, and the browser learns the thread's token only from the stream's
 * first event (`open`). If Clear is pressed in between — easy on the first
 * message, when the server is still opening the thread — aborting the request
 * would throw away the only way this tab could ever name that thread, and it
 * would sit on the server until the retention job deleted it, although the
 * widget promises that Clear deletes it sooner.
 *
 * So Clear DISCARDS the turn instead of stopping it: the screen forgets it at
 * once, nothing more from it is shown, and the request is kept open just long
 * enough for `open` to arrive. The thread that token names is then deleted
 * and the request aborted. `open` is the first thing the server writes, so
 * the model has barely started by then. (If the tab is closed instead, the
 * server does the same on its side: a fresh thread whose request was
 * abandoned before any answer is deleted — see api/chat/route.ts.)
 * ────────────────────────────────────────────────────────────────────────────
 */

export type TurnRequest = {
  message: string;
  conversationToken: string | null;
  history: { role: "user" | "assistant"; content: string }[];
};

export type TurnOutcome =
  /** The stream ran to its end. */
  | "complete"
  /** The server answered with something other than a stream. */
  | "http_error"
  /** The network failed mid-turn. */
  | "network_error"
  /** Stopped or discarded: not a fault. */
  | "aborted";

export type TurnHandle = {
  /** Settles when the turn is over, however it ended. Never rejects. */
  done: Promise<TurnOutcome>;
  /** The visitor pressed stop: end the request now. */
  stop(): void;
  /**
   * The visitor pressed Clear: show nothing more from this turn, and delete
   * the thread the server opened for it as soon as its token is known. If the
   * token was already announced, the caller holds it and deletes it; this only
   * ends the request.
   */
  discard(): void;
};

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/**
 * Ask the server to delete a stored conversation. Best effort — the screen is
 * cleared either way, and the retention job deletes anything a failed request
 * leaves behind. `keepalive` lets it finish while the page is unloading.
 */
export async function deleteThread(token: string, fetchImpl: FetchLike = fetch): Promise<void> {
  try {
    await fetchImpl("/api/chat", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationToken: token }),
      keepalive: true,
    });
  } catch {
    /* Offline or navigating away. */
  }
}

/** Split an SSE buffer into complete `data:` payloads and the partial tail. */
export function takeEvents(buffer: string): { events: ChatStreamEvent[]; rest: string } {
  const events: ChatStreamEvent[] = [];
  let rest = buffer;
  let split = rest.indexOf("\n\n");
  while (split !== -1) {
    const frame = rest.slice(0, split);
    rest = rest.slice(split + 2);
    split = rest.indexOf("\n\n");

    const line = frame.split("\n").find((candidate) => candidate.startsWith("data:"));
    if (!line) continue;
    try {
      events.push(JSON.parse(line.slice(5).trim()) as ChatStreamEvent);
    } catch {
      /* A malformed frame is skipped, not fatal. */
    }
  }
  return { events, rest };
}

/**
 * Start one turn. `onEvent` receives every stream event in order until the
 * turn is discarded, after which it receives nothing.
 */
export function startTurn(
  request: TurnRequest,
  onEvent: (event: ChatStreamEvent) => void,
  fetchImpl: FetchLike = fetch,
): TurnHandle {
  const controller = new AbortController();
  let discarded = false;
  /** Whether `open` has been seen, i.e. whether the caller already holds the token. */
  let opened = false;

  const run = async (): Promise<TurnOutcome> => {
    try {
      const response = await fetchImpl("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) return discarded ? "aborted" : "http_error";

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parsed = takeEvents(buffer);
        buffer = parsed.rest;

        for (const event of parsed.events) {
          if (event.type === "open") {
            opened = true;
            if (discarded) {
              /* Clear was pressed before the token reached us. Delete the
                 thread it names, then stop the answer. */
              await deleteThread(event.conversationToken, fetchImpl);
              controller.abort();
              return "aborted";
            }
          }
          if (!discarded) onEvent(event);
        }
      }
      return discarded ? "aborted" : "complete";
    } catch (error) {
      if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
        return "aborted";
      }
      return discarded ? "aborted" : "network_error";
    }
  };

  return {
    done: run(),
    stop() {
      controller.abort();
    },
    discard() {
      discarded = true;
      /* Once `open` has been seen the caller holds the token and deletes it;
         until then the request must stay open to learn it. */
      if (opened) controller.abort();
    },
  };
}
