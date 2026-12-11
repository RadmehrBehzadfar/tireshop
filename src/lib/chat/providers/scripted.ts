import "server-only";

import { CATEGORIES } from "@/components/shop/categories";
import { loadFitmentTree } from "@/components/shop/fitment";
import { normaliseSize } from "@/components/shop/size";
import { log } from "@/lib/platform/log";

import type { ProviderEvent, ProviderInput, ToolContext, ToolResult } from "../types";
import { classify, composeReply, toolForPlan, type TurnPlan, type VehicleGuess } from "../wording";

/**
 * The assistant with no language model behind it.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 * Not a placeholder. It is a deterministic front end onto exactly the same
 * tools Gemini will use, and it does three jobs:
 *
 *   1. The beta is genuinely useful today. A visitor can find tires by size,
 *      by vehicle, by category and by budget, and get storage and fitting
 *      prices, with no API key and no per-message cost.
 *   2. It proves the hard half of the system — tools, scoping, transport,
 *      widget — before a model is ever attached. When the key lands, the only
 *      untested surface is the provider file itself.
 *   3. It is the fallback. If the model is down, over quota or misconfigured,
 *      the shop still answers its customers instead of showing an error.
 *
 * It never pretends to be a language model. It matches intent, calls a tool
 * and reports what came back — and where it has not understood, it says so and
 * offers what it can do, rather than guessing.
 *
 * The turn is resolved in three parts on purpose: extraction and planning here,
 * wording in ../wording.ts, execution in the generator at the bottom. That is
 * what lets the widget show "Searching the catalogue" while the search is
 * actually running, and it makes every branch of the voice testable without a
 * database.
 * ────────────────────────────────────────────────────────────────────────────
 */

/* ────────────────────────────────────────────────────────── extraction ── */

/** Pull a tire size out of free text: "225/65R17", "2256517", "225 65 17". */
export function extractSize(text: string): string | null {
  const patterns = [
    /\b\d{3}\s*\/\s*\d{2}\s*[rRzZ]?\s*\d{2}\b/g,
    /\b\d{3}\s+\d{2}\s+\d{2}\b/g,
    /\b\d{7}\b/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const code = normaliseSize(match[0]);
      if (code) return code;
    }
  }
  return null;
}

export function extractCategory(text: string): string | null {
  const haystack = text.toLowerCase();
  /* Order matters. "all-weather" must be tested before the looser winter and
     season rules, or an all-weather question answers as a winter tire — which
     is close enough to true to be a genuinely misleading answer. */
  const rules: [RegExp, string][] = [
    [/\ball[-\s]?weather\b/, "all-weather"],
    [/\ball[-\s]?season\b/, "all-season"],
    [/\ball[-\s]?terrain\b|\boff[-\s]?road\b|\bgravel\b/, "all-terrain"],
    [/\bwinter\b|\bsnow\b|\bice\b/, "winter"],
    [/\bperformance\b|\bsport\b|\bsummer\b/, "performance"],
    [/\btouring\b|\bcomfort\b|\bquiet\b/, "touring"],
  ];
  for (const [pattern, slug] of rules) {
    if (pattern.test(haystack)) {
      return CATEGORIES.some((category) => category.slug === slug) ? slug : null;
    }
  }
  return null;
}

export function extractBudget(text: string): number | null {
  const phrased = text.match(
    /(?:under|below|less than|max|up to|budget of|around)\s*\$?\s*(\d{2,4})/i,
  );
  if (phrased) return Number.parseInt(phrased[1], 10);
  const bare = text.match(/\$\s*(\d{2,4})\b/);
  return bare ? Number.parseInt(bare[1], 10) : null;
}

/**
 * Find a vehicle by matching against the makes and models actually on file,
 * rather than a hardcoded list that would rot the moment the fitment table
 * grows. Longest match wins, so "Grand Cherokee" beats "Cherokee".
 */
async function extractVehicle(text: string): Promise<VehicleGuess | null> {
  const haystack = text.toLowerCase();
  const tree = await loadFitmentTree();

  let best: { make: string; model: string; score: number } | null = null;
  for (const entry of tree) {
    const make = entry.make.toLowerCase();
    const model = entry.model.toLowerCase();
    if (!haystack.includes(make) || !haystack.includes(model)) continue;
    const score = make.length + model.length;
    if (!best || score > best.score) best = { make: entry.make, model: entry.model, score };
  }
  if (!best) return null;

  const yearMatch = haystack.match(/\b(19[89]\d|20[0-4]\d)\b/);
  return {
    year: yearMatch ? Number.parseInt(yearMatch[0], 10) : null,
    make: best.make,
    model: best.model,
  };
}

/* ──────────────────────────────────────────────────────────── planning ── */

/**
 * Pull the entities out of a turn and hand them to the pure classifier.
 *
 * The split is deliberate: only the vehicle lookup needs the fitment table, so
 * everything that decides *intent* stays testable without a database. See the
 * note on `classify` in ../wording.ts.
 */
export async function planTurn(text: string, context: ToolContext): Promise<TurnPlan> {
  return classify(text, context.userId !== null, {
    vehicle: await extractVehicle(text),
    size: extractSize(text),
    category: extractCategory(text),
    budget: extractBudget(text),
  });
}

/* ──────────────────────────────────────────────────────────── provider ── */

export async function* scriptedStream(input: ProviderInput): AsyncGenerator<ProviderEvent> {
  const plan = await planTurn(input.message, input.context);
  const wanted = toolForPlan(plan);

  let result: ToolResult | null = null;
  if (wanted) {
    const tool = input.tools.find((candidate) => candidate.name === wanted.name);
    if (tool) {
      yield { type: "tool", name: tool.name, phase: "start" };
      try {
        result = await tool.run(wanted.args, input.context);
        yield { type: "tool", name: tool.name, phase: "done", summary: result.summary };
      } catch (error) {
        /* The visitor gets the "could not check" wording; the log gets the
           sanitised error, so a database outage does not pass unnoticed. */
        log.error("chat.tool_failed", error, { tool: tool.name, provider: "scripted" });
        yield { type: "tool", name: tool.name, phase: "done", summary: "failed" };
      }
    }
  }

  if (input.signal.aborted) return;

  const reply = composeReply(plan, result, input.context.userId !== null);

  /* Stream in clause-sized pieces. Not an affectation: the widget renders
     markdown progressively, and handing it a whole answer at once makes long
     replies appear in one jarring jump. */
  for (const piece of reply.split(/(?<=\n)|(?<=[.:!?] )/)) {
    if (input.signal.aborted) return;
    if (piece) yield { type: "text", delta: piece };
  }
}
