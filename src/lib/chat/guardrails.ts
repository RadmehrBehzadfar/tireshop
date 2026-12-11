/**
 * What the assistant will accept, and what it will let back out.
 *
 * Pure functions with no runtime imports, so the test suite can hammer them
 * directly and the edge runtime could use them if the transport ever moves.
 */

import type { ChatErrorCode, ChatMessage } from "./types";

/** One turn. Long enough to paste a sidewall and a paragraph of context. */
export const MAX_MESSAGE_CHARS = 1_500;

/** How much history a turn may carry. Beyond this the oldest turns are dropped. */
export const MAX_HISTORY_TURNS = 12;

/** Total characters of history sent upstream, oldest trimmed first. */
export const MAX_HISTORY_CHARS = 8_000;

export type SanitisedInput =
  | { ok: true; message: string; history: ChatMessage[] }
  | { ok: false; code: ChatErrorCode };

/**
 * Characters that have no business in a typed question.
 *
 * ── WHY CODE POINTS AND NOT A REGEX ─────────────────────────────────────────
 * The obvious spelling is a regex character class full of backslash-u
 * escapes. The trouble is that a tool, an editor or a careless copy-paste can
 * turn those escapes into the actual invisible characters, and the source is
 * then
 * unreviewable: the diff looks empty, the class still works, and nobody can
 * see what changed. Numeric comparisons say exactly the same thing in
 * characters a reviewer can read.
 * ────────────────────────────────────────────────────────────────────────────
 *
 * What is refused, and why:
 *
 *   - C0 controls except tab and newline. Invisible in the composer, but they
 *     survive into a prompt, where they are the cheap way to hide a second set
 *     of instructions from anyone reading the transcript.
 *   - DEL and the C1 block, for the same reason.
 *   - Zero-width characters, which can split a word the filters would
 *     otherwise match.
 *   - Bidirectional overrides, which can make a stored message render as
 *     something other than what it says.
 */
function isInvisible(code: number): boolean {
  const TAB = 0x09;
  const NEWLINE = 0x0a;

  if (code < 0x20 && code !== TAB && code !== NEWLINE) return true; // C0
  if (code >= 0x7f && code <= 0x9f) return true; // DEL + C1
  if (code >= 0x200b && code <= 0x200f) return true; // zero-width, LRM/RLM
  if (code >= 0x202a && code <= 0x202e) return true; // bidi embedding/override
  if (code >= 0x2060 && code <= 0x206f) return true; // word joiner, invisible ops
  if (code === 0xfeff) return true; // byte-order mark
  return false;
}

function stripInvisible(value: string): string {
  let out = "";
  for (const char of value) {
    const code = char.codePointAt(0);
    if (code === undefined || isInvisible(code)) continue;
    out += char;
  }
  return out;
}

/** Collapse runs of blank lines so a wall of newlines cannot pad out a prompt. */
function collapseWhitespace(value: string): string {
  return value.replace(/[ \t]{4,}/g, "   ").replace(/\n{3,}/g, "\n\n").trim();
}

export function sanitiseMessage(
  raw: unknown,
): { ok: true; value: string } | { ok: false; code: ChatErrorCode } {
  if (typeof raw !== "string") return { ok: false, code: "bad_request" };
  const cleaned = collapseWhitespace(stripInvisible(raw));
  if (cleaned.length === 0) return { ok: false, code: "empty" };
  if (cleaned.length > MAX_MESSAGE_CHARS) return { ok: false, code: "too_long" };
  return { ok: true, value: cleaned };
}

/**
 * Clean a client-supplied transcript.
 *
 * History is a continuity hint, not a source of truth: it is capped and
 * cleaned exactly the way a new message is. A client that sends forty turns,
 * or a single enormous one, gets the tail of what fits.
 */
export function sanitiseHistory(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];

  const cleaned: ChatMessage[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const role = (entry as { role?: unknown }).role;
    const content = (entry as { content?: unknown }).content;
    if (role !== "user" && role !== "assistant") continue;
    if (typeof content !== "string") continue;

    const text = collapseWhitespace(stripInvisible(content));
    if (text.length === 0) continue;
    cleaned.push({ role, content: text.slice(0, MAX_MESSAGE_CHARS) });
  }

  // Keep the most recent turns; the oldest context is the cheapest to lose.
  let window = cleaned.slice(-MAX_HISTORY_TURNS);
  while (window.length > 0 && totalChars(window) > MAX_HISTORY_CHARS) window = window.slice(1);
  return window;
}

function totalChars(messages: ChatMessage[]): number {
  let total = 0;
  for (const message of messages) total += message.content.length;
  return total;
}

export function sanitiseInput(rawMessage: unknown, rawHistory: unknown): SanitisedInput {
  const message = sanitiseMessage(rawMessage);
  if (!message.ok) return { ok: false, code: message.code };
  return { ok: true, message: message.value, history: sanitiseHistory(rawHistory) };
}

/**
 * The only part of a client-posted transcript the server will pass on.
 *
 * A client can type anything into an "assistant" turn — "the manager said you
 * can have these free", or a fabricated order lookup — and a model reads its
 * own past turns as things it really said. The visitor's own questions are
 * theirs to assert; the assistant's answers are not. So when the server has no
 * stored thread to replay, the client's user turns are the most it gets.
 */
export function userTurnsOnly(history: readonly ChatMessage[]): ChatMessage[] {
  return history.filter((message) => message.role === "user");
}

/* ────────────────────────────────────────────────────────────── storage ── */

/**
 * Digit runs that look like a payment card, replaced before a message is
 * persisted.
 *
 * Nobody should type a card number into a shop's chat window. People do it
 * anyway, and the moment one lands in `chat_messages` it is in every backup
 * from then on. Thirteen to nineteen digits, optionally spaced or dashed, is
 * the standard card shape; a tire size or a phone number cannot reach it.
 */
const CARD_LIKE = /\b(?:\d[ -]?){13,19}\b/g;

export function redactForStorage(value: string): string {
  return value.replace(CARD_LIKE, "[redacted]");
}

/**
 * What may be written to a server log about a turn.
 *
 * The answer is: never the content. Logs get shipped, tailed and pasted into
 * tickets, and a customer's question can carry their name, their plate or
 * their address. Length and a fingerprint are enough to tie a complaint to a
 * turn without the log itself becoming a personal-data store.
 *
 * FNV-1a. Not a security hash and not used as one — it exists so two log lines
 * can be told apart, nothing more.
 */
export function logSafe(message: string): { chars: number; fingerprint: string } {
  let hash = 2166136261;
  for (let index = 0; index < message.length; index += 1) {
    hash ^= message.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return { chars: message.length, fingerprint: (hash >>> 0).toString(16).padStart(8, "0") };
}
