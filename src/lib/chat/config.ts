import "server-only";

import { log } from "@/lib/platform/log";

/**
 * Which assistant backend is running, and on what terms.
 *
 * ── THE KEY RULE, same as Kaissa's ──────────────────────────────────────────
 * GEMINI_API_KEY is read at RUNTIME and nowhere else. It must never be given a
 * NEXT_PUBLIC_ prefix, never be interpolated into a page, a prop, a log line or
 * an error message, and never be placed in a BUILD environment: Turbopack
 * records the build's environment into .next/cache in cleartext, which would
 * leave the key at rest in any CI cache or image that keeps that folder.
 *
 * `next build` needs neither variable. The running server needs both.
 * ────────────────────────────────────────────────────────────────────────────
 */

/** The backends this project knows how to run. */
export type ChatProviderId = "gemini" | "scripted" | "off";

export type ChatConfig = {
  provider: ChatProviderId;
  /** Present only for `gemini`. Never logged, never serialised, never returned to a client. */
  apiKey: string | null;
  model: string;
  /** Hard ceiling on a single reply, so one turn cannot run away with the bill. */
  maxOutputTokens: number;
  /** Nudges the model towards the shop's register: factual, short, no flourish. */
  temperature: number;
  /** Wall-clock budget for one turn, including tool round-trips. */
  timeoutMs: number;
};

/** Gemini's current general-purpose model. Override per deployment if needed. */
const DEFAULT_MODEL = "gemini-2.5-flash";

const DEFAULT_MAX_OUTPUT_TOKENS = 800;
const DEFAULT_TEMPERATURE = 0.3;
const DEFAULT_TIMEOUT_MS = 30_000;

function readInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < min || value > max) return fallback;
  return value;
}

function readFloat(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number.parseFloat(raw);
  if (!Number.isFinite(value) || value < min || value > max) return fallback;
  return value;
}

/**
 * Whether the operator has confirmed the privacy notice covers Google.
 *
 * ── WHY A SECOND SWITCH ─────────────────────────────────────────────────────
 * Turning Gemini on sends what visitors type — and, for a signed-in customer,
 * their recent orders — to Google, outside Canada. That is a disclosure the
 * shop's privacy policy has to make BEFORE the first message goes, and on
 * Google's unpaid tiers prompts may be used for training. A key on its own
 * says only that somebody created a Google project; it says nothing about the
 * policy, the billing tier or the lawyer. So the key alone never switches the
 * model on: CHAT_PROVIDER=gemini says "use it", and CHAT_PRIVACY_NOTICE=1 is
 * the operator's statement that the published policy names Google and the
 * project is on a paid tier that excludes training. Without both, the shop
 * keeps answering from the built-in rules, which send nothing anywhere.
 * ────────────────────────────────────────────────────────────────────────────
 */
function privacyNoticeConfirmed(): boolean {
  return (process.env.CHAT_PRIVACY_NOTICE ?? "").trim() === "1";
}

/**
 * Resolve the configuration from the environment on every call.
 *
 * Not memoised deliberately: a serverless instance that cached this at module
 * load would keep serving a stale provider after an environment change until
 * it recycled, and the cost of reading five environment variables is nil.
 */
export function chatConfig(): ChatConfig {
  const requested = (process.env.CHAT_PROVIDER ?? "").trim().toLowerCase();
  const apiKey = (process.env.GEMINI_API_KEY ?? "").trim() || null;

  /* Selection is explicit and fails towards the rules. "off" is always
     honoured, because that is a decision. Gemini needs all three of the
     request, the key and the privacy confirmation (see above); anything short
     of that — including an unset or misspelt CHAT_PROVIDER with a key lying
     around — runs the scripted provider, which never leaves the building.
     chatConfigProblems() reports the gap so it cannot go unnoticed. */
  let provider: ChatProviderId;
  if (requested === "off") {
    provider = "off";
  } else if (requested === "gemini" && apiKey && privacyNoticeConfirmed()) {
    provider = "gemini";
  } else {
    provider = "scripted";
  }

  if (apiKey && requested !== "gemini") warnKeyIgnoredOnce(requested);

  return {
    provider,
    apiKey: provider === "gemini" ? apiKey : null,
    model: (process.env.GEMINI_MODEL ?? "").trim() || DEFAULT_MODEL,
    maxOutputTokens: readInt("CHAT_MAX_OUTPUT_TOKENS", DEFAULT_MAX_OUTPUT_TOKENS, 128, 4096),
    temperature: readFloat("CHAT_TEMPERATURE", DEFAULT_TEMPERATURE, 0, 1),
    timeoutMs: readInt("CHAT_TIMEOUT_MS", DEFAULT_TIMEOUT_MS, 5_000, 120_000),
  };
}

/**
 * The one case the old code switched Gemini on for — a key with CHAT_PROVIDER
 * unset — now runs the rules, and is not a boot fault (nothing the operator
 * asked for is missing). It must still not pass in silence, or whoever set the
 * key will wonder why the model never answers: the first turn that resolves
 * the configuration says so in the log, once per process. The same sentence
 * is in chatConfigNotes() for an admin page or a soft boot warning.
 */
let keyIgnoredWarned = false;

function warnKeyIgnoredOnce(requested: string): void {
  if (keyIgnoredWarned) return;
  keyIgnoredWarned = true;
  log.warn("chat.gemini_key_ignored", {
    chatProvider: requested || "(unset)",
    detail: KEY_IGNORED_NOTE,
  });
}

const KEY_IGNORED_NOTE =
  "GEMINI_API_KEY is set but CHAT_PROVIDER is not gemini, so the key is ignored and the assistant runs on the built-in rules. A key alone never switches the model on.";

export function isChatEnabled(): boolean {
  return chatConfig().provider !== "off";
}

/**
 * Whether the assistant is answering from a language model or from the
 * built-in rules. The widget shows this, because a visitor being helped by a
 * decision tree should not be told they are talking to an AI.
 */
export function isModelBacked(): boolean {
  return chatConfig().provider === "gemini";
}

/**
 * Misconfigurations, as sentences an operator can act on. The boot check
 * (src/lib/platform/boot.ts) refuses to start production on any of these, so
 * each one is a case where what the operator ASKED for is not what is
 * running — never merely a note. Returns plain sentences and never the key
 * itself, not even a prefix of it: "set" or "not set" is the entire useful
 * signal.
 */
export function chatConfigProblems(): string[] {
  const requested = (process.env.CHAT_PROVIDER ?? "").trim().toLowerCase();
  const hasKey = Boolean((process.env.GEMINI_API_KEY ?? "").trim());
  const problems: string[] = [];

  if (requested && !["gemini", "scripted", "off"].includes(requested)) {
    problems.push(
      `CHAT_PROVIDER is "${requested}", which is not one of gemini, scripted or off. The assistant is running on the built-in rules.`,
    );
  }
  if (requested === "gemini" && !hasKey) {
    problems.push(
      "CHAT_PROVIDER is gemini but GEMINI_API_KEY is not set. The assistant is running on the built-in rules instead.",
    );
  }
  if (requested === "gemini" && !privacyNoticeConfirmed()) {
    problems.push(
      "CHAT_PROVIDER is gemini but CHAT_PRIVACY_NOTICE is not 1. Gemini stays off until the published privacy policy names Google as a processor and the Google project is on a paid tier that excludes training; then set CHAT_PRIVACY_NOTICE=1.",
    );
  }
  for (const leaked of ["NEXT_PUBLIC_GEMINI_API_KEY", "NEXT_PUBLIC_CHAT_API_KEY"]) {
    if (process.env[leaked]) {
      problems.push(
        `${leaked} is set. Anything prefixed NEXT_PUBLIC_ is compiled into the browser bundle: treat that key as public, revoke it, and set GEMINI_API_KEY instead.`,
      );
    }
  }
  return problems;
}

/**
 * Things worth an operator's attention that are not faults, never a reason to
 * refuse to boot. Meant for boot.ts's soft warnings and the admin integrations
 * page (neither in this unit; requested). Until those read it, the key-only
 * case is also logged once per process as `chat.gemini_key_ignored`.
 */
export function chatConfigNotes(): string[] {
  const requested = (process.env.CHAT_PROVIDER ?? "").trim().toLowerCase();
  const hasKey = Boolean((process.env.GEMINI_API_KEY ?? "").trim());
  const notes: string[] = [];
  if (hasKey && requested !== "gemini") notes.push(KEY_IGNORED_NOTE);
  return notes;
}
