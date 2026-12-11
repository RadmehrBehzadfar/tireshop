import "server-only";

import { hit } from "@/lib/platform/rate-limit";

/**
 * Per-caller throttle for the assistant.
 *
 * Two windows, because they stop different things. A short burst window keeps
 * one impatient visitor from holding a worker open; an hourly window is the one
 * that actually caps the bill when somebody points a script at the endpoint.
 *
 * ── SHARED, NOT PER INSTANCE ────────────────────────────────────────────────
 * This used to count in one process's memory, so on a serverless deployment
 * the real ceiling was the limit times the number of warm instances. Both
 * windows now live in the rate_limits table through the shared limiter
 * (src/lib/platform/rate-limit.ts): one atomic upsert per window per turn, so
 * the counts hold across every copy of the app. The provider account should
 * still carry its own hard budget cap regardless, because an application
 * limit is never the thing that protects a credit card.
 * ────────────────────────────────────────────────────────────────────────────
 *
 * `caller` is "u:<account id>" or "ip:<address>" — never an email or a name.
 */

const BURST_WINDOW_MS = 60_000;
const BURST_MAX = 8;

const HOURLY_WINDOW_MS = 60 * 60_000;
const HOURLY_MAX = 60;

/** The "Clear" control: cheap, but a loop of deletes is still not a feature. */
const CLEAR_WINDOW_MS = 60 * 60_000;
const CLEAR_MAX = 30;

export type ChatRateVerdict =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number };

/**
 * Record one turn and say whether it may proceed.
 *
 * Counts the turn against BOTH windows either way. A caller already over the
 * line does not get a free retry every time they hit send, which is exactly
 * what a script does; and counting the hourly window even while the burst
 * window refuses means a burst-limited script is still spending its hour.
 */
export async function checkChatRate(caller: string, now = Date.now()): Promise<ChatRateVerdict> {
  const burst = await hit(`chat:burst:${caller}`, BURST_MAX, BURST_WINDOW_MS, now);
  const hourly = await hit(`chat:hour:${caller}`, HOURLY_MAX, HOURLY_WINDOW_MS, now);

  if (!burst.allowed) return { allowed: false, retryAfterSeconds: burst.retryAfterSeconds };
  if (!hourly.allowed) return { allowed: false, retryAfterSeconds: hourly.retryAfterSeconds };
  return { allowed: true };
}

/** One "Clear" press. Its own bucket, so clearing never eats the chat allowance. */
export async function checkChatClearRate(caller: string, now = Date.now()): Promise<ChatRateVerdict> {
  const verdict = await hit(`chat:clear:${caller}`, CLEAR_MAX, CLEAR_WINDOW_MS, now);
  return verdict.allowed ? { allowed: true } : { allowed: false, retryAfterSeconds: verdict.retryAfterSeconds };
}

export const CHAT_RATE_LIMITS = {
  BURST_MAX,
  BURST_WINDOW_MS,
  HOURLY_MAX,
  HOURLY_WINDOW_MS,
  CLEAR_MAX,
  CLEAR_WINDOW_MS,
};
