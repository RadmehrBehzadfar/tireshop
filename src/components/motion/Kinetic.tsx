import type { CSSProperties, ElementType, HTMLAttributes } from "react";

import { cn } from "@/lib/cn";

/**
 * Text that moves, written so it is still just text.
 *
 * - `lines`  One masked block per line, pressed into place on Archivo's width
 *            axis. Display headlines. Kerning survives, because each line stays
 *            one run of text rather than being cut into letters.
 * - `words`  Each word rises out of its own mask, in reading order. Headings.
 * - `chars`  A mono readout prints one character at a time. Labels, sizes,
 *            references: monospace has no kerning to lose.
 *
 * A server component with no hooks: it renders once, the animation is pure CSS
 * (src/app/motion.css), and the text is in the HTML whether or not any of that
 * ever runs. Lines and words read normally to a screen reader as they are.
 * Single characters do not, so `chars` keeps one clean copy for assistive tech
 * and hides the printed one from it.
 */

type Base = {
  as?: ElementType;
  /** Waits this long before starting, in milliseconds. */
  delay?: number;
  className?: string;
  style?: CSSProperties;
} & Omit<HTMLAttributes<HTMLElement>, "children" | "className" | "style">;

export type KineticProps = Base &
  (
    | { mode: "lines"; lines: readonly string[]; text?: never }
    | { mode: "words" | "chars"; text: string; lines?: never }
  );

/** A long heading should not leave its last word waiting. */
const MAX_WORD_INDEX = 14;

export function Kinetic({ as, mode, text, lines, delay = 0, className, style, ...rest }: KineticProps) {
  const Tag = (as ?? "span") as "span";
  const merged = { ...style, "--k-delay": `${delay}ms` } as CSSProperties;

  if (mode === "lines") {
    return (
      <Tag {...rest} className={cn("k k-lines", className)} style={merged}>
        {lines.map((line, index) => (
          <span key={line} className="k-line">
            <span style={{ "--i": index } as CSSProperties}>{line}</span>
          </span>
        ))}
      </Tag>
    );
  }

  if (mode === "words") {
    const words = text.split(/\s+/).filter(Boolean);
    return (
      <Tag {...rest} className={cn("k", className)} style={merged}>
        {words.map((word, index) => (
          /* Keyed by position: a heading can repeat a word. */
          <span key={index}>
            <span className="k-word">
              <span style={{ "--i": Math.min(index, MAX_WORD_INDEX) } as CSSProperties}>{word}</span>
            </span>
            {index < words.length - 1 ? " " : null}
          </span>
        ))}
      </Tag>
    );
  }

  return (
    <Tag {...rest} className={cn("k", className)} style={merged}>
      <span className="sr-only">{text}</span>
      <span aria-hidden="true">
        {Array.from(text).map((character, index) => (
          <span key={index} className="k-char" style={{ "--i": index } as CSSProperties}>
            {character}
          </span>
        ))}
      </span>
    </Tag>
  );
}

/**
 * A paragraph whose words light up as it is read down to, driven by the scroll
 * position with no JavaScript. Browsers without scroll-linked animation show it
 * at its resting colour, which is the same text with nothing missing.
 */
export function ScrubText({
  text,
  as,
  className,
}: {
  text: string;
  as?: ElementType;
  className?: string;
}) {
  const Tag = (as ?? "p") as "p";
  const words = text.split(/\s+/).filter(Boolean);
  return (
    <Tag className={className}>
      {words.map((word, index) => (
        <span key={index}>
          <span className="scrub-word">{word}</span>
          {index < words.length - 1 ? " " : null}
        </span>
      ))}
    </Tag>
  );
}
