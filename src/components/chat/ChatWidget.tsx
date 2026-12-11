"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { cn } from "@/lib/cn";

import { Markdown } from "./Markdown";
import { useChat } from "./useChat";

/**
 * The storefront assistant, as a corner panel.
 *
 * Built to the locked design system: chamfers rather than radii, hairline
 * borders rather than shadows, Torch kept to the send control and the
 * launcher's mark, and monospace on every label. It is a non-modal dialog —
 * the page behind it stays usable and scrollable, because a customer reading
 * an answer about a tire usually wants to look at that tire.
 */

type Props = {
  /** Opaque tag for who is viewing ("anon" or an account tag); scopes the stored thread token. */
  viewer: string;
  /** Opening line, written server-side so the assistant's voice lives in one file. */
  greeting: string;
  suggestions: readonly string[];
  /** Shown as a quiet note: a decision tree should not pass itself off as an AI. */
  modelBacked: boolean;
  /** How long transcripts are kept; stated in the notice, enforced by the retention job. */
  retentionDays: number;
  privacyHref: string;
};

const NOTICE_LINK =
  "text-steel underline underline-offset-2 hover:text-chrome focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch";

/**
 * What happens to what the visitor types, said before they type it.
 *
 * Shown in the empty panel, which is what every visitor sees on opening it.
 * When a model answers, it says so by name and says what goes to it —
 * including a signed-in customer's orders — because that leaves Canada and
 * the visitor is entitled to know before the first message, not after.
 */
function DataNotice({
  modelBacked,
  retentionDays,
  privacyHref,
}: {
  modelBacked: boolean;
  retentionDays: number;
  privacyHref: string;
}) {
  return (
    <p className="border-l-2 border-edge pl-s-3 text-[11px] leading-[16px] text-steel">
      {modelBacked
        ? "Answers are written by Google's Gemini AI. What you type here, and the orders it looks up for you when you are signed in, is sent to Google to answer it."
        : "Answers are put together automatically from the shop's catalogue. Nothing you type is sent to an outside AI service."}{" "}
      Chats are kept for {retentionDays} days so the shop can check its answers, and Clear deletes one
      sooner. Never type a card number or a password here.{" "}
      <Link href={privacyHref} className={NOTICE_LINK}>
        Privacy policy
      </Link>
    </p>
  );
}

const MAX_CHARS = 1_500;

function SpeechGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className={className} fill="none">
      <path
        d="M3.5 4.5h17v12h-11l-6 4.5v-4.5h0z"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      <path d="M7.5 9h9M7.5 12.5h6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

export function ChatWidget({
  viewer,
  greeting,
  suggestions,
  modelBacked,
  retentionDays,
  privacyHref,
}: Props) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const { turns, streaming, activity, hasThread, send, stop, reset, syncThread } = useChat(viewer);

  const panelId = useId();
  const launcherRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  // Escape closes, and focus goes back to the control that opened it.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        launcherRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  /* Follow the stream, but never yank the view away from somebody who has
     scrolled up to re-read an earlier answer. */
  useEffect(() => {
    const log = logRef.current;
    if (!log) return;
    const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 120;
    if (nearBottom) endRef.current?.scrollIntoView({ block: "end" });
  }, [turns, activity]);

  const submit = useCallback(
    (text: string) => {
      const value = text.trim();
      if (!value || streaming) return;
      setDraft("");
      void send(value);
    },
    [send, streaming],
  );

  return (
    <>
      {/* ── launcher ────────────────────────────────────────────────────── */}
      <button
        ref={launcherRef}
        type="button"
        onClick={() => {
          if (!open) syncThread();
          setOpen((value) => !value);
        }}
        aria-expanded={open}
        aria-controls={panelId}
        className={cn(
          "fixed bottom-s-5 right-s-5 z-40 inline-flex items-center gap-s-3 border border-edge bg-panel px-s-4 py-s-3 chamfer-10",
          "chat-launch font-mono text-mono-label uppercase text-chrome transition-colors",
          "hover:border-steel hover:bg-panel-2",
          "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch",
          open && "pointer-events-none opacity-0",
        )}
      >
        <SpeechGlyph className="h-[18px] w-[18px] text-torch" />
        Ask the shop
      </button>

      {/* ── panel ───────────────────────────────────────────────────────── */}
      <section
        id={panelId}
        role="dialog"
        aria-label="Ask the shop"
        aria-hidden={!open}
        className={cn(
          "chat-open fixed z-50 flex flex-col border border-edge bg-panel chamfer-14",
          "inset-x-s-3 bottom-s-3 top-s-6 sm:inset-x-auto sm:bottom-s-5 sm:right-s-5 sm:top-auto",
          "sm:h-[min(640px,calc(100vh-7rem))] sm:w-[420px]",
          open ? "flex" : "hidden",
        )}
      >
        <header className="flex items-center justify-between gap-s-3 border-b border-edge px-s-4 py-s-3">
          <div className="flex min-w-0 items-center gap-s-3">
            <SpeechGlyph className="h-[18px] w-[18px] shrink-0 text-torch" />
            <h2 className="truncate font-display text-subhead text-chrome">Ask the shop</h2>
            <span className="shrink-0 border border-edge px-s-2 py-[1px] font-mono text-[10px] uppercase leading-[16px] tracking-[0.12em] text-steel">
              Beta
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-s-1">
            {turns.length > 0 || hasThread ? (
              <button
                type="button"
                onClick={reset}
                className="min-h-[32px] px-s-2 font-mono text-mono-label uppercase text-steel hover:text-chrome focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch"
              >
                Clear
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                launcherRef.current?.focus();
              }}
              className="inline-flex h-[32px] w-[32px] items-center justify-center text-steel hover:text-chrome focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch"
            >
              <span className="sr-only">Close</span>
              <svg viewBox="0 0 16 16" aria-hidden className="h-[14px] w-[14px]">
                <path d="M2 2l12 12M14 2L2 14" stroke="currentColor" strokeWidth="1.6" />
              </svg>
            </button>
          </div>
        </header>

        {/* ── transcript ───────────────────────────────────────────────── */}
        <div ref={logRef} className="flex-1 overflow-y-auto overscroll-contain px-s-4 py-s-4">
          {turns.length === 0 ? (
            <div className="flex flex-col gap-s-4">
              <p className="text-small text-steel">{greeting}</p>
              <DataNotice modelBacked={modelBacked} retentionDays={retentionDays} privacyHref={privacyHref} />
              <div className="flex flex-col gap-s-2">
                {suggestions.map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    onClick={() => submit(suggestion)}
                    className="border border-edge bg-void px-s-3 py-s-2 text-left text-small text-chrome chamfer-8 hover:border-steel hover:bg-panel-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch"
                  >
                    {suggestion}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            /* Polite, not assertive: a screen reader should finish the
               sentence it is on before being handed the next chunk. */
            <div className="flex flex-col gap-s-4" aria-live="polite" aria-atomic="false">
              {turns.map((turn) =>
                turn.role === "user" ? (
                  <div key={turn.id} className="rise flex justify-end">
                    <p className="max-w-[85%] border border-edge bg-panel-2 px-s-3 py-s-2 text-small text-chrome chamfer-8">
                      {turn.text}
                    </p>
                  </div>
                ) : (
                  <div key={turn.id} className="rise flex flex-col gap-s-2">
                    <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-steel">
                      The shop
                    </span>
                    <div
                      className={cn(
                        "text-small",
                        turn.failed ? "text-steel" : "text-chrome",
                        turn.failed && "border-l-2 border-edge pl-s-3",
                      )}
                    >
                      {turn.text ? (
                        <Markdown text={turn.text} />
                      ) : streaming ? (
                        <span className="font-mono text-mono-label text-steel">Thinking…</span>
                      ) : null}
                    </div>
                  </div>
                ),
              )}
              {activity ? (
                <p className="flex items-center gap-s-2 font-mono text-mono-label uppercase text-steel">
                  <span aria-hidden className="h-[6px] w-[6px] animate-pulse bg-torch" />
                  {activity}…
                </p>
              ) : null}
              <div ref={endRef} />
            </div>
          )}
        </div>

        {/* ── composer ─────────────────────────────────────────────────── */}
        <div className="border-t border-edge p-s-3">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              submit(draft);
            }}
            className="flex items-end gap-s-2"
          >
            <label htmlFor={`${panelId}-input`} className="sr-only">
              Your question
            </label>
            <textarea
              id={`${panelId}-input`}
              ref={inputRef}
              rows={1}
              value={draft}
              maxLength={MAX_CHARS}
              onChange={(event) => setDraft(event.target.value.slice(0, MAX_CHARS))}
              onKeyDown={(event) => {
                // Enter sends; Shift+Enter is a newline. Standard, and expected.
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  submit(draft);
                }
              }}
              placeholder="Size, vehicle, or what you need doing"
              className="max-h-[120px] min-h-[44px] flex-1 resize-none border border-edge bg-void px-s-3 py-s-2 text-small text-chrome placeholder:text-steel chamfer-8 focus:border-steel focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch"
            />
            {streaming ? (
              <button
                type="button"
                onClick={stop}
                className="inline-flex min-h-[44px] items-center border border-edge bg-panel px-s-4 font-mono text-mono-label uppercase text-steel chamfer-9 hover:text-chrome focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch"
              >
                Stop
              </button>
            ) : (
              <button
                type="submit"
                disabled={draft.trim().length === 0}
                className="inline-flex min-h-[44px] items-center bg-torch px-s-4 font-mono text-mono-label uppercase text-void chamfer-9 hover:bg-torch-dark disabled:bg-edge disabled:text-steel focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch"
              >
                Send
              </button>
            )}
          </form>
          <p className="mt-s-2 text-[11px] leading-[16px] text-steel">
            {modelBacked
              ? "Answered by Google's Gemini AI from live stock and prices; check anything that matters."
              : "Answers come straight from the shop's live catalogue."}{" "}
            Saved {retentionDays} days. Never type a card number here.{" "}
            <Link href={privacyHref} className={NOTICE_LINK}>
              Privacy
            </Link>
          </p>
        </div>
      </section>
    </>
  );
}
