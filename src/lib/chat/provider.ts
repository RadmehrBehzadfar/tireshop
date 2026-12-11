import "server-only";

import { log } from "@/lib/platform/log";

import { chatConfig } from "./config";
import { geminiStream } from "./providers/gemini";
import { scriptedStream } from "./providers/scripted";
import type { ProviderEvent, ProviderInput } from "./types";

/**
 * Picks the backend for a turn and guarantees it produces something.
 *
 * ── THE FALLBACK IS THE POINT ───────────────────────────────────────────────
 * A model can be down, over quota, rate-limited by Google, or misconfigured by
 * whoever last edited the environment. None of those are the customer's
 * problem. When Gemini fails before it has said a word, the turn is replayed
 * through the scripted provider, which answers from the same tools — so the
 * visitor gets a real answer and never learns anything broke.
 *
 * Once text has started streaming the fallback is off. Splicing a second,
 * differently-worded answer onto a half-finished sentence reads as a fault in
 * a way that a short apology does not.
 * ────────────────────────────────────────────────────────────────────────────
 */
export async function* respond(input: ProviderInput): AsyncGenerator<ProviderEvent> {
  const config = chatConfig();

  if (config.provider === "off") {
    yield { type: "error", code: "unavailable", message: "The assistant is switched off." };
    return;
  }

  if (config.provider === "scripted") {
    yield* scriptedStream(input);
    return;
  }

  let spoke = false;
  let failure: ProviderEvent | null = null;

  try {
    for await (const event of geminiStream(input, config)) {
      if (event.type === "text" && event.delta.length > 0) spoke = true;
      if (event.type === "error") {
        failure = event;
        break;
      }
      yield event;
    }
  } catch {
    failure = { type: "error", code: "provider_error", message: "The model threw." };
  }

  if (!failure) return;

  // A deliberate stop, not a fault. Say nothing and let the stream close.
  if (failure.type === "error" && failure.code === "aborted") return;

  /* The visitor never sees this fallback, so without a log line a revoked
     key or a spent quota would run the shop on the rules indefinitely and
     nobody would know. The message is this project's own wording (a status
     code at most), never the provider's body or anything the visitor typed. */
  if (failure.type === "error") {
    log.warn("chat.model_failed", { provider: "gemini", code: failure.code, detail: failure.message, spoke });
  }

  if (spoke) {
    yield failure;
    return;
  }

  /* Nothing was said yet, so the scripted provider can take the whole turn.
     Its tool events replace the ones the model never got to emit. */
  yield* scriptedStream(input);
}
