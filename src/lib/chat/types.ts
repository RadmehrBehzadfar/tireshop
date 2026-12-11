/**
 * Wire and domain types for the storefront assistant.
 *
 * Nothing in this file imports a provider, a database or React. It is the
 * vocabulary the transport, the providers, the tools and the widget all agree
 * on, so a new backend is a new file in ./providers and nothing else moves.
 */

/* ────────────────────────────────────────────────────────────── messages ── */

/**
 * Only two roles cross the wire. The system prompt is assembled server-side on
 * every turn and is never accepted from, or echoed to, the client — a client
 * that could send a system turn could rewrite the assistant's instructions.
 */
export type ChatRole = "user" | "assistant";

export type ChatMessage = {
  role: ChatRole;
  content: string;
};

/** What the client posts. Deliberately small; the server owns everything else. */
export type ChatRequest = {
  /** The turn being asked. */
  message: string;
  /**
   * Opaque conversation id minted by the server on the first turn. It is not a
   * session and grants nothing: the signed-in user is read from the session
   * cookie, never from here.
   */
  conversationToken: string | null;
  /**
   * Prior turns as the client has them. Treated as a hint for continuity and
   * re-validated server-side against the stored conversation — a client cannot
   * fabricate history the server never wrote.
   */
  history: ChatMessage[];
};

/* ───────────────────────────────────────────────────────────────── tools ── */

/**
 * Who a tool may run for.
 *
 * `public` reads the catalogue and the shop's own published facts. `account`
 * reads one customer's own records and requires a signed-in session; the
 * caller's user id is taken from that session in server code and is not a
 * parameter, so no model output can ever widen the scope of the read.
 */
export type ToolTrust = "public" | "account";

/**
 * Who a turn is for. Deliberately nothing but the id: the customer's name used
 * to ride along "for wording", which put it in every system prompt sent to the
 * model provider for no benefit the customer could see. Anything a tool needs
 * about the customer it reads from the database, scoped by this id.
 */
export type ToolContext = {
  /** The signed-in user's id, or null. The ONLY source of identity for tools. */
  userId: number | null;
};

/** What a tool hands back. `data` is rendered by the provider, never executed. */
export type ToolResult = {
  ok: boolean;
  /** Short line the UI can show while/after the tool ran: "Checked 168 tires". */
  summary: string;
  /** Structured payload the model reads as data. Must be JSON-serialisable. */
  data: unknown;
};

export type ToolDefinition = {
  name: string;
  /** Written for the model. Says what it returns and when to reach for it. */
  description: string;
  trust: ToolTrust;
  /** JSON Schema for the arguments, in the subset Gemini accepts. */
  parameters: JsonSchemaObject;
  run: (args: Record<string, unknown>, context: ToolContext) => Promise<ToolResult>;
};

/**
 * The JSON Schema subset every provider in this project accepts. Kept narrow on
 * purpose: `anyOf`, `$ref` and tuple-typed arrays are supported unevenly across
 * function-calling APIs, and a schema a provider silently drops is a tool the
 * model will call with garbage.
 */
export type JsonSchemaType = "string" | "number" | "integer" | "boolean" | "array";

export type JsonSchemaProperty = {
  type: JsonSchemaType;
  description: string;
  enum?: readonly string[];
  items?: { type: JsonSchemaType; enum?: readonly string[] };
  minimum?: number;
  maximum?: number;
};

export type JsonSchemaObject = {
  type: "object";
  properties: Record<string, JsonSchemaProperty>;
  required?: readonly string[];
};

/** One tool invocation, as it happened. Persisted for the shop to review. */
export type ToolInvocation = {
  name: string;
  ok: boolean;
  summary: string;
  durationMs: number;
};

/* ────────────────────────────────────────────────────────────── provider ── */

export type ProviderInput = {
  system: string;
  history: ChatMessage[];
  message: string;
  tools: ToolDefinition[];
  context: ToolContext;
  /** Aborts on client disconnect so a dropped tab stops costing tokens. */
  signal: AbortSignal;
};

/**
 * What a provider emits as it works. An async generator of these is the whole
 * provider contract: a backend that can stream text and call tools can be
 * plugged in without the route or the widget changing.
 */
export type ProviderEvent =
  | { type: "text"; delta: string }
  | { type: "tool"; name: string; phase: "start" | "done"; summary?: string }
  | { type: "error"; code: ChatErrorCode; message: string };

/* ───────────────────────────────────────────────────────── transport (SSE) ── */

/**
 * The server-sent event envelope. One JSON object per `data:` line.
 *
 * `done` always arrives, including after an error, so the widget has exactly
 * one place to re-enable the composer and never hangs on a half-stream.
 */
export type ChatStreamEvent =
  | { type: "open"; conversationToken: string; provider: string }
  | { type: "text"; delta: string }
  | { type: "tool"; name: string; label: string; phase: "start" | "done" }
  | { type: "error"; code: ChatErrorCode; message: string }
  | { type: "done"; toolsUsed: string[] };

export type ChatErrorCode =
  | "rate_limited"
  | "too_long"
  | "empty"
  | "unavailable"
  | "provider_error"
  | "aborted"
  | "bad_request";

/** Wording shown to a visitor. Never leaks a provider message or a stack. */
export const CHAT_ERROR_TEXT: Record<ChatErrorCode, string> = {
  rate_limited: "That is a lot of questions at once. Give it a minute and try again.",
  too_long: "That message is longer than I can take in. Could you shorten it?",
  empty: "There was nothing in that message.",
  unavailable: "The assistant is switched off right now.",
  // No phone number here: this file is shared with the browser and cannot read
  // the shop's particulars, and a hard-coded number is the one that goes stale.
  provider_error: "Something went wrong at my end. If it is urgent, phone the shop.",
  aborted: "Stopped.",
  bad_request: "I could not read that request.",
};

/* ─────────────────────────────────────────────────────────── disclosure ── */

/*
 * How long a transcript is kept is deliberately NOT a constant here. The
 * retention job deletes by retentionPolicy().chatDays, which an operator can
 * change with CHAT_RETENTION_DAYS, and the widget states that same value
 * (ChatLauncher reads it), so the promise and the deletion cannot drift.
 */

/** Where the widget's notice links. The page is the compliance unit's. */
export const CHAT_PRIVACY_HREF = "/privacy";

/**
 * The conversation token's only acceptable shape: "c_" and 32 lower-case hex
 * characters, exactly what the server mints. Anything else is refused before a
 * query runs, and a well-formed token the server never issued is not adopted.
 */
export const CONVERSATION_TOKEN_PATTERN = /^c_[0-9a-f]{32}$/;
