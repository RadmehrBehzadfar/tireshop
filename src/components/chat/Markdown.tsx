import Link from "next/link";
import type { ReactNode } from "react";

import { isSafeInternalHref } from "@/lib/chat/safe-link";

/**
 * The small slice of markdown the assistant is allowed to produce.
 *
 * ── WHY THIS EXISTS RATHER THAN A LIBRARY ───────────────────────────────────
 * This renders text that a language model wrote, and a model's output is
 * attacker-influenced whenever a customer can type into it. So it builds React
 * elements and never touches `dangerouslySetInnerHTML` — there is no code path
 * here that can produce raw HTML, which makes an injected `<img onerror=...>`
 * inert by construction rather than by escaping.
 *
 * Links are the other half, and that predicate lives in @/lib/chat/safe-link
 * with tests of its own, because it is the one piece of assistant output the
 * browser will act on. A link that does not pass renders as plain words.
 *
 * Grammar, in full: blank-line-separated blocks; `- ` bullet lists;
 * `**bold**`; `[text](/path)`. Anything else renders as the literal text the
 * model wrote, which is the safe failure.
 * ────────────────────────────────────────────────────────────────────────────
 */

const INLINE = /(\*\*[^*\n]+\*\*)|(\[[^\]\n]+\]\([^)\s]+\))/g;

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let index = 0;

  for (const match of text.matchAll(INLINE)) {
    const at = match.index ?? 0;
    if (at > cursor) nodes.push(text.slice(cursor, at));

    const token = match[0];
    if (token.startsWith("**")) {
      nodes.push(
        <strong key={`${keyPrefix}-b${index}`} className="font-semibold text-chrome">
          {token.slice(2, -2)}
        </strong>,
      );
    } else {
      const split = token.indexOf("](");
      const label = token.slice(1, split);
      const href = token.slice(split + 2, -1);

      if (isSafeInternalHref(href)) {
        nodes.push(
          <Link
            key={`${keyPrefix}-a${index}`}
            href={href}
            className="text-torch underline decoration-torch/40 underline-offset-2 hover:decoration-torch"
          >
            {label}
          </Link>,
        );
      } else {
        // Not a same-site path. Show the words, drop the destination.
        nodes.push(label);
      }
    }

    cursor = at + token.length;
    index += 1;
  }

  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

const BULLET = /^\s*-\s+/;

type Run = { bullets: boolean; lines: string[] };

/**
 * Split a block into alternating runs of bullet and non-bullet lines.
 *
 * A whole block is rarely all one or the other. "**215/55R16** — 3 in stock:"
 * followed by a list of tires is the assistant's commonest shape, and treating
 * the block as a single kind renders every `- ` as literal text.
 */
function runsOf(lines: string[]): Run[] {
  const runs: Run[] = [];
  for (const line of lines) {
    const bullets = BULLET.test(line);
    const last = runs.at(-1);
    if (last && last.bullets === bullets) last.lines.push(line);
    else runs.push({ bullets, lines: [line] });
  }
  return runs;
}

export function Markdown({ text }: { text: string }) {
  const blocks = text.split(/\n{2,}/);

  return (
    <div className="flex flex-col gap-s-3">
      {blocks.map((block, blockIndex) => {
        const lines = block.split("\n").filter((line) => line.trim().length > 0);
        if (lines.length === 0) return null;

        return runsOf(lines).map((run, runIndex) => {
          const key = `${blockIndex}-${runIndex}`;

          if (run.bullets) {
            return (
              <ul key={key} className="flex flex-col gap-s-2">
                {run.lines.map((line, lineIndex) => (
                  <li key={lineIndex} className="grid grid-cols-[10px_minmax(0,1fr)] gap-s-3">
                    <span aria-hidden className="mt-[9px] h-px w-[10px] bg-torch" />
                    <span>{renderInline(line.replace(BULLET, ""), `${key}-${lineIndex}`)}</span>
                  </li>
                ))}
              </ul>
            );
          }

          return (
            <p key={key} className="whitespace-pre-wrap">
              {run.lines.map((line, lineIndex) => (
                <span key={lineIndex}>
                  {lineIndex > 0 ? <br /> : null}
                  {renderInline(line, `${key}-${lineIndex}`)}
                </span>
              ))}
            </p>
          );
        });
      })}
    </div>
  );
}
