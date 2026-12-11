import "server-only";

import { log } from "@/lib/platform/log";

import type { ChatConfig } from "../config";
import type {
  JsonSchemaObject,
  JsonSchemaProperty,
  JsonSchemaType,
  ProviderEvent,
  ProviderInput,
  ToolDefinition,
} from "../types";

/**
 * Google Gemini, over the REST streaming endpoint.
 *
 * ── STATUS ──────────────────────────────────────────────────────────────────
 * Written against the v1beta generateContent contract and wired end to end,
 * but NOT yet exercised against a live key — there isn't one on this project
 * yet. Everything downstream of it is proven, because the scripted provider
 * drives the same tools through the same transport. The three things to watch
 * on the first real call are marked WIRE CHECK below (header auth, how a
 * niladic tool is declared, the role function results go back under); each is
 * a place where the REST shape has moved between versions and where being
 * wrong produces a clear 400 — logged as chat.model_failed, with the visitor
 * falling back to the rules — rather than a subtle wrong answer.
 * ────────────────────────────────────────────────────────────────────────────
 *
 * No SDK. The dependency would be a few hundred kilobytes and a release
 * cadence to track, for a POST, an SSE reader and a loop.
 */

const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models";

/**
 * How many times the model may call tools and be given the results before it
 * must answer. Three covers "look up the car, then the tires in that size,
 * then the price of fitting them" and stops a loop billing forever.
 */
const MAX_TOOL_ROUNDS = 3;

/* ─────────────────────────────────────────────────────────── wire types ── */

type GeminiPart =
  | { text: string }
  | { functionCall: { name: string; args?: Record<string, unknown> } }
  | { functionResponse: { name: string; response: Record<string, unknown> } };

type GeminiContent = { role: "user" | "model"; parts: GeminiPart[] };

type GeminiChunk = {
  candidates?: {
    content?: { parts?: GeminiPart[] };
    finishReason?: string;
  }[];
  promptFeedback?: { blockReason?: string };
};

/* ───────────────────────────────────────────────────────── schema mapping ── */

/** Gemini speaks an OpenAPI-flavoured schema with upper-case type names. */
const TYPE_MAP: Record<JsonSchemaType, string> = {
  string: "STRING",
  number: "NUMBER",
  integer: "INTEGER",
  boolean: "BOOLEAN",
  array: "ARRAY",
};

function toGeminiProperty(property: JsonSchemaProperty): Record<string, unknown> {
  const mapped: Record<string, unknown> = {
    type: TYPE_MAP[property.type],
    description: property.description,
  };
  if (property.enum) mapped.enum = [...property.enum];
  if (property.items) {
    mapped.items = {
      type: TYPE_MAP[property.items.type],
      ...(property.items.enum ? { enum: [...property.items.enum] } : {}),
    };
  }
  return mapped;
}

/**
 * The declaration's `parameters`, or null for a tool that takes no arguments.
 *
 * WIRE CHECK 2: a niladic tool is declared with NO `parameters` key at all.
 * The API validates an OBJECT schema's `properties` as non-empty, so sending
 * `{ type: "OBJECT", properties: {} }` would 400 every request that offers
 * tools — and three of ours (service_pricing, shop_details, my_recent_orders)
 * take no arguments. If the first live call 400s on a function declaration,
 * look here first.
 */
function toGeminiSchema(schema: JsonSchemaObject): Record<string, unknown> | null {
  const properties: Record<string, unknown> = {};
  for (const [key, property] of Object.entries(schema.properties)) {
    properties[key] = toGeminiProperty(property);
  }
  if (Object.keys(properties).length === 0) return null;
  return {
    type: "OBJECT",
    properties,
    ...(schema.required?.length ? { required: [...schema.required] } : {}),
  };
}

export function functionDeclarations(tools: ToolDefinition[]): Record<string, unknown>[] {
  return tools.map((tool) => {
    const parameters = toGeminiSchema(tool.parameters);
    return {
      name: tool.name,
      description: tool.description,
      ...(parameters ? { parameters } : {}),
    };
  });
}

/* ──────────────────────────────────────────────────────────── SSE reader ── */

/**
 * Turn the response body into parsed chunks.
 *
 * `alt=sse` frames each chunk as a `data:` line. A chunk can straddle a network
 * read, so the tail of the buffer is carried forward rather than parsed and
 * dropped — getting this wrong shows up as occasional missing words, which is
 * a miserable bug to chase later.
 */
async function* readChunks(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<GeminiChunk> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineAt = buffer.indexOf("\n");
      while (newlineAt !== -1) {
        const line = buffer.slice(0, newlineAt).trim();
        buffer = buffer.slice(newlineAt + 1);
        newlineAt = buffer.indexOf("\n");

        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "" || payload === "[DONE]") continue;
        try {
          yield JSON.parse(payload) as GeminiChunk;
        } catch {
          /* A chunk we cannot parse is one chunk, not a failed turn. Skip it
             rather than tearing down a reply the customer is already reading. */
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/* ───────────────────────────────────────────────────────────── provider ── */

export async function* geminiStream(
  input: ProviderInput,
  config: ChatConfig,
): AsyncGenerator<ProviderEvent> {
  if (!config.apiKey) {
    yield { type: "error", code: "unavailable", message: "No API key configured." };
    return;
  }

  const contents: GeminiContent[] = [
    ...input.history.map<GeminiContent>((message) => ({
      role: message.role === "assistant" ? "model" : "user",
      parts: [{ text: message.content }],
    })),
    { role: "user", parts: [{ text: input.message }] },
  ];

  const declarations = functionDeclarations(input.tools);
  const url = `${ENDPOINT}/${encodeURIComponent(config.model)}:streamGenerateContent?alt=sse`;

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
    /* On the final permitted round the tools are withheld, which forces a
       text answer. Without it a model that keeps choosing to call something
       ends the turn having said nothing at all. */
    const offerTools = round < MAX_TOOL_ROUNDS;

    const body = {
      systemInstruction: { parts: [{ text: input.system }] },
      contents,
      ...(offerTools && declarations.length > 0
        ? { tools: [{ functionDeclarations: declarations }] }
        : {}),
      generationConfig: {
        temperature: config.temperature,
        maxOutputTokens: config.maxOutputTokens,
        candidateCount: 1,
      },
      /* Commerce talk trips the default thresholds surprisingly often — "kill
         the engine", "these are dangerous when worn". Only block what is
         clearly high-risk, so ordinary counter conversation gets through. */
      safetySettings: [
        "HARM_CATEGORY_HARASSMENT",
        "HARM_CATEGORY_HATE_SPEECH",
        "HARM_CATEGORY_SEXUALLY_EXPLICIT",
        "HARM_CATEGORY_DANGEROUS_CONTENT",
      ].map((category) => ({ category, threshold: "BLOCK_ONLY_HIGH" })),
    };

    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          // WIRE CHECK 1: header auth, not ?key=. Keeps the secret out of URLs,
          // and therefore out of proxy logs and error traces.
          "x-goog-api-key": config.apiKey,
        },
        body: JSON.stringify(body),
        signal: input.signal,
      });
    } catch (error) {
      if (input.signal.aborted) {
        yield { type: "error", code: "aborted", message: "Client disconnected." };
        return;
      }
      /* Deliberately does not include the thrown error: a fetch failure can
         carry the request URL, and the URL is one refactor away from carrying
         the key. The status route reports configuration health instead. */
      void error;
      yield { type: "error", code: "provider_error", message: "Could not reach the model." };
      return;
    }

    if (!response.ok || !response.body) {
      /* Status only. A provider error body can echo the request back. */
      yield {
        type: "error",
        code: response.status === 429 ? "rate_limited" : "provider_error",
        message: `Model returned ${response.status}.`,
      };
      return;
    }

    let sawText = false;
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const modelParts: GeminiPart[] = [];

    for await (const chunk of readChunks(response.body, input.signal)) {
      if (chunk.promptFeedback?.blockReason) {
        yield {
          type: "error",
          code: "provider_error",
          message: "That one I can't answer. Try rephrasing, or call the shop.",
        };
        return;
      }
      for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
        if ("text" in part && part.text) {
          sawText = true;
          modelParts.push({ text: part.text });
          yield { type: "text", delta: part.text };
        } else if ("functionCall" in part && part.functionCall?.name) {
          modelParts.push(part);
          calls.push({ name: part.functionCall.name, args: part.functionCall.args ?? {} });
        }
      }
    }

    if (calls.length === 0) {
      if (!sawText) {
        yield {
          type: "error",
          code: "provider_error",
          message: "The model returned nothing.",
        };
      }
      return;
    }

    // The model's own turn has to go back in the transcript before its results.
    contents.push({ role: "model", parts: modelParts });

    const responseParts: GeminiPart[] = [];
    for (const call of calls) {
      const tool = input.tools.find((candidate) => candidate.name === call.name);
      if (!tool) {
        /* A name we do not serve. Answer the model rather than failing the
           turn: it usually recovers by picking a real tool. */
        responseParts.push({
          functionResponse: {
            name: call.name,
            response: { error: "unknown_tool", available: input.tools.map((t) => t.name) },
          },
        });
        continue;
      }

      yield { type: "tool", name: tool.name, phase: "start" };
      try {
        const result = await tool.run(call.args, input.context);
        yield { type: "tool", name: tool.name, phase: "done", summary: result.summary };
        responseParts.push({
          functionResponse: {
            name: tool.name,
            response: { ok: result.ok, summary: result.summary, data: result.data },
          },
        });
      } catch (error) {
        /* The model is told only that it failed; the log gets the sanitised
           error (a failed query's parameters are stripped), never the args. */
        log.error("chat.tool_failed", error, { tool: tool.name, provider: "gemini" });
        yield { type: "tool", name: tool.name, phase: "done", summary: "failed" };
        responseParts.push({
          functionResponse: { name: tool.name, response: { error: "tool_failed" } },
        });
      }
    }

    // WIRE CHECK 3: function results go back as a "user" turn. The REST API has
    // also accepted role "function" in places; if the first live call 400s on
    // the role, this is the line.
    contents.push({ role: "user", parts: responseParts });
  }

  yield {
    type: "error",
    code: "provider_error",
    message: "I went round in circles on that one. Try asking it a different way.",
  };
}
