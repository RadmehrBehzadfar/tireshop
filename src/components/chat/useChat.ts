"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { CHAT_ERROR_TEXT, type ChatStreamEvent } from "@/lib/chat/types";

import { deleteThread, startTurn, type TurnHandle } from "./turn";

/**
 * The client half of the assistant: one turn in flight at a time, a parsed SSE
 * stream, and the conversation token kept for the life of the tab.
 *
 * The transcript is deliberately NOT persisted to localStorage. The server
 * already holds it against the conversation token, so a reload picks the
 * thread back up from the source of truth — and a shared or public machine
 * does not leave somebody's questions sitting in browser storage.
 */

export type Turn = {
  id: number;
  role: "user" | "assistant";
  text: string;
  /** Set on an assistant turn that failed, so the UI can style it as a notice. */
  failed?: boolean;
};

/**
 * Session storage, not local: the thread lasts the tab, not the machine. The
 * key carries the viewer tag (see ChatLauncher), so after a sign-in or
 * sign-out the tab starts a new thread instead of offering the server the
 * previous person's token. The server would refuse to continue it anyway.
 */
function tokenKey(viewer: string): string {
  return `fh_chat_token:${viewer}`;
}

/** The pre-scoping key. Removed on sight so it cannot outlive a sign-out. */
const LEGACY_TOKEN_KEY = "fh_chat_token";

function readToken(viewer: string): string | null {
  try {
    window.sessionStorage.removeItem(LEGACY_TOKEN_KEY);
    return window.sessionStorage.getItem(tokenKey(viewer));
  } catch {
    return null;
  }
}

function writeToken(viewer: string, token: string): void {
  try {
    window.sessionStorage.setItem(tokenKey(viewer), token);
  } catch {
    /* Private window or blocked storage. The thread still works for this
       page view; it just will not survive a reload. */
  }
}

function forgetToken(viewer: string): void {
  try {
    window.sessionStorage.removeItem(tokenKey(viewer));
  } catch {
    /* Nothing to clear. */
  }
}

export function useChat(viewer: string) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [activity, setActivity] = useState<string | null>(null);
  /* Whether this tab holds a stored thread, so "Clear" is offered after a
     reload too: the transcript is not kept on screen across a reload, but the
     server copy is, and it should be deletable from here. */
  const [hasThread, setHasThread] = useState(false);

  const tokenRef = useRef<string | null>(null);
  /** The turn in flight, if any. Only the current turn may touch the screen. */
  const turnRef = useRef<TurnHandle | null>(null);
  const nextId = useRef(1);

  useEffect(() => {
    tokenRef.current = readToken(viewer);
  }, [viewer]);

  // A turn left in flight when the widget unmounts would keep a worker open.
  useEffect(() => () => turnRef.current?.stop(), []);

  /** Re-read the stored token. Called when the panel opens, from the click. */
  const syncThread = useCallback(() => {
    const token = readToken(viewer);
    tokenRef.current = token;
    setHasThread(token !== null);
  }, [viewer]);

  const stop = useCallback(() => {
    turnRef.current?.stop();
    turnRef.current = null;
    setStreaming(false);
    setActivity(null);
  }, []);

  /* "Clear" means the conversation is gone, so it goes from the server too,
     not only from this tab. A turn still in flight is DISCARDED rather than
     stopped: if its thread's token has not arrived yet, the turn stays open
     until it does and deletes that thread (see turn.ts). */
  const reset = useCallback(() => {
    turnRef.current?.discard();
    turnRef.current = null;
    setStreaming(false);
    setActivity(null);
    setTurns([]);
    const token = tokenRef.current;
    tokenRef.current = null;
    forgetToken(viewer);
    setHasThread(false);
    if (token) void deleteThread(token);
  }, [viewer]);

  const send = useCallback(
    async (raw: string) => {
      const message = raw.trim();
      if (message.length === 0 || streaming) return;

      turnRef.current?.stop();

      const userTurn: Turn = { id: nextId.current++, role: "user", text: message };
      const assistantId = nextId.current++;

      /* The history sent up is what is on screen BEFORE this turn. The server
         prefers its own stored copy, and for a conversation it has no record
         of it keeps only the user turns from this. */
      const history = turns.map((turn) => ({ role: turn.role, content: turn.text }));

      setTurns((current) => [
        ...current,
        userTurn,
        { id: assistantId, role: "assistant", text: "" },
      ]);
      setStreaming(true);
      setActivity(null);

      const append = (delta: string) =>
        setTurns((current) =>
          current.map((turn) => (turn.id === assistantId ? { ...turn, text: turn.text + delta } : turn)),
        );

      const fail = (text: string) =>
        setTurns((current) =>
          current.map((turn) =>
            turn.id === assistantId
              ? { ...turn, text: turn.text ? `${turn.text}\n\n${text}` : text, failed: true }
              : turn,
          ),
        );

      const onEvent = (event: ChatStreamEvent) => {
        if (event.type === "open") {
          tokenRef.current = event.conversationToken;
          writeToken(viewer, event.conversationToken);
          setHasThread(true);
        } else if (event.type === "text") {
          append(event.delta);
        } else if (event.type === "tool") {
          setActivity(event.phase === "start" ? event.label : null);
        } else if (event.type === "error") {
          fail(event.message);
        } else if (event.type === "done") {
          setActivity(null);
        }
      };

      const turn = startTurn({ message, conversationToken: tokenRef.current, history }, onEvent);
      turnRef.current = turn;
      const outcome = await turn.done;

      /* A stopped, discarded or superseded turn has already handed the screen
         back; only the current one may change it now. */
      if (turnRef.current !== turn) return;
      turnRef.current = null;
      if (outcome === "http_error" || outcome === "network_error") fail(CHAT_ERROR_TEXT.provider_error);
      setStreaming(false);
      setActivity(null);
    },
    [streaming, turns, viewer],
  );

  return { turns, streaming, activity, hasThread, send, stop, reset, syncThread };
}
