/**
 * The slice of Markdown the shop's legal documents are written in, parsed to a
 * small tree that a React component renders.
 *
 * ── WHY A PARSER OF OUR OWN, AND WHY IT RETURNS DATA ────────────────────────
 * The documents are written by a lawyer and pasted in by whoever maintains the
 * site, so the input is trusted-ish but not code. A general Markdown library
 * passes raw HTML through by default, and one forgotten option would put a
 * `<script>` from a pasted document on the page that asks for consent. This
 * parser has no HTML path at all: it produces plain objects, the renderer
 * builds React elements from them, and anything outside the grammar is shown
 * as the literal characters that were written. An injected `<img onerror>` is
 * text, by construction rather than by escaping.
 *
 * Parsing to data (rather than straight to JSX) also keeps this file free of
 * React, so the tests exercise the exact code the pages run under plain node.
 *
 * Grammar, in full:
 *   front matter    `---` / `key: value` lines / `---`, first thing in the file
 *   headings        `# `, `## ` (both render as section headings), `### `
 *   lists           `- ` bullets, `1. ` numbered
 *   notes           `> ` lines, rendered as a bordered aside
 *   paragraphs      anything else; blank lines separate blocks
 *   inline          `**bold**`, `` `mono` ``, `[text](href)`, `[[PLACEHOLDER]]`
 *
 * Links pass only when they are a same-site path, an in-page anchor, mailto:,
 * tel: or https:. A link that does not pass renders as its words.
 * ────────────────────────────────────────────────────────────────────────────
 */

export type Inline =
  | { type: "text"; text: string }
  | { type: "strong"; text: string }
  | { type: "mono"; text: string }
  | { type: "link"; text: string; href: string; external: boolean }
  /** `[[LAWYER: ...]]` — something the owner or the lawyer still has to supply. */
  | { type: "placeholder"; text: string };

export type Block =
  | { type: "heading"; level: 2 | 3; id: string; content: Inline[] }
  | { type: "paragraph"; lines: Inline[][] }
  | { type: "list"; ordered: boolean; items: Inline[][] }
  | { type: "note"; lines: Inline[][] };

export type ParsedDocument = {
  /** Front-matter keys, lower-cased, values trimmed. */
  meta: Record<string, string>;
  blocks: Block[];
  /** The text of every `[[...]]` placeholder, in order. Non-empty means unfinished. */
  placeholders: string[];
};

/* ───────────────────────────────────────────────────────────── front matter ── */

const FRONT_MATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export function splitFrontMatter(source: string): { meta: Record<string, string>; body: string } {
  const text = source.replace(/^\uFEFF/, "");
  const match = FRONT_MATTER.exec(text);
  if (!match) return { meta: {}, body: text };

  const meta: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0 || line.trimStart().startsWith("#")) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    let value = line.slice(colon + 1).trim();
    // Quoted values are allowed so a version can hold a colon.
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value.slice(1, -1);
    }
    if (key) meta[key] = value;
  }
  return { meta, body: text.slice(match[0].length) };
}

/* ───────────────────────────────────────────────────────────────────── links ── */

/**
 * Whether an href from a legal document may become a real link.
 *
 * Same-site paths ("/privacy", "/terms#cancellation"), in-page anchors,
 * mailto:, tel: and https: only. Everything else — javascript:, data:, http:,
 * protocol-relative "//host", a backslash that some browsers read as a slash —
 * is refused and the words render without a destination.
 */
export function safeLegalHref(href: string): { href: string; external: boolean } | null {
  const value = href.trim();
  if (!value || value.length > 2048) return null;
  // Control characters and whitespace have no business in a link, and some
  // browsers strip them before parsing — which is how "java\tscript:" works.
  if (/[\u0000- \u007f\\]/.test(value)) return null;

  if (value.startsWith("#")) return /^#[A-Za-z0-9_-]+$/.test(value) ? { href: value, external: false } : null;
  if (value.startsWith("/")) {
    if (value.startsWith("//")) return null;
    return /^\/[A-Za-z0-9\-._~/?#=&%]*$/.test(value) ? { href: value, external: false } : null;
  }

  const lower = value.toLowerCase();
  if (lower.startsWith("mailto:")) {
    return /^mailto:[^@\s<>"]+@[^@\s<>"]+$/i.test(value) ? { href: value, external: false } : null;
  }
  if (lower.startsWith("tel:")) {
    return /^tel:\+?[0-9-]{7,20}$/i.test(value) ? { href: value, external: false } : null;
  }
  if (lower.startsWith("https://")) {
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return null;
      return { href: url.href, external: true };
    } catch {
      return null;
    }
  }
  return null;
}

/* ──────────────────────────────────────────────────────────────────── inline ── */

/* Order matters: a placeholder `[[...]]` is tried before a link `[...](...)`. */
const INLINE = /(\[\[[^\]\n]+\]\])|(\*\*[^*\n]+\*\*)|(`[^`\n]+`)|(\[[^\]\n]+\]\([^)\s]+\))/g;

export function parseInline(text: string, placeholders?: string[]): Inline[] {
  const nodes: Inline[] = [];
  let cursor = 0;

  const pushText = (value: string) => {
    if (!value) return;
    const last = nodes.at(-1);
    if (last?.type === "text") last.text += value;
    else nodes.push({ type: "text", text: value });
  };

  for (const match of text.matchAll(INLINE)) {
    const at = match.index ?? 0;
    pushText(text.slice(cursor, at));
    const token = match[0];

    if (match[1]) {
      const inner = token.slice(2, -2).trim();
      nodes.push({ type: "placeholder", text: inner });
      placeholders?.push(inner);
    } else if (match[2]) {
      nodes.push({ type: "strong", text: token.slice(2, -2) });
    } else if (match[3]) {
      nodes.push({ type: "mono", text: token.slice(1, -1) });
    } else {
      const split = token.indexOf("](");
      const label = token.slice(1, split);
      const safe = safeLegalHref(token.slice(split + 2, -1));
      if (safe) nodes.push({ type: "link", text: label, href: safe.href, external: safe.external });
      else pushText(label);
    }
    cursor = at + token.length;
  }
  pushText(text.slice(cursor));
  return nodes;
}

/* ──────────────────────────────────────────────────────────────────── blocks ── */

const HEADING = /^(#{1,3})\s+(.+?)\s*#*\s*$/;
const BULLET = /^\s*[-*]\s+(.*)$/;
const NUMBERED = /^\s*\d{1,3}[.)]\s+(.*)$/;
const NOTE = /^\s*>\s?(.*)$/;

/** "3. Cancellation and refunds" -> "cancellation-and-refunds", stable for deep links. */
export function headingId(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/\[\[[^\]]*\]\]/g, "")
    .replace(/[`*]/g, "")
    .replace(/^\s*\d+(\.\d+)*[.)]?\s+/, "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  return slug || "section";
}

type LineKind = "blank" | "heading" | "bullet" | "numbered" | "note" | "text";

function kindOf(line: string): LineKind {
  if (!line.trim()) return "blank";
  if (HEADING.test(line)) return "heading";
  if (BULLET.test(line)) return "bullet";
  if (NUMBERED.test(line)) return "numbered";
  if (NOTE.test(line)) return "note";
  return "text";
}

/** Parse a whole document: front matter, then the body's blocks. */
export function parseLegalMarkdown(source: string): ParsedDocument {
  const { meta, body } = splitFrontMatter(source);
  const placeholders: string[] = [];
  const blocks: Block[] = [];
  const usedIds = new Map<string, number>();

  const lines = body.split(/\r?\n/);
  let index = 0;

  while (index < lines.length) {
    const line = lines[index]!;
    const kind = kindOf(line);

    if (kind === "blank") {
      index += 1;
      continue;
    }

    if (kind === "heading") {
      const match = HEADING.exec(line)!;
      const level = match[1]!.length === 3 ? 3 : 2;
      const text = match[2]!;
      const base = headingId(text);
      const seen = usedIds.get(base) ?? 0;
      usedIds.set(base, seen + 1);
      blocks.push({
        type: "heading",
        level,
        id: seen === 0 ? base : `${base}-${seen + 1}`,
        content: parseInline(text, placeholders),
      });
      index += 1;
      continue;
    }

    if (kind === "bullet" || kind === "numbered") {
      const pattern = kind === "bullet" ? BULLET : NUMBERED;
      const items: Inline[][] = [];
      let current: string | null = null;
      while (index < lines.length) {
        const next = lines[index]!;
        const nextKind = kindOf(next);
        if (nextKind === kind) {
          if (current !== null) items.push(parseInline(current, placeholders));
          current = pattern.exec(next)![1]!;
        } else if (nextKind === "text" && current !== null && /^\s+/.test(next)) {
          // An indented continuation line belongs to the item above it.
          current += ` ${next.trim()}`;
        } else {
          break;
        }
        index += 1;
      }
      if (current !== null) items.push(parseInline(current, placeholders));
      blocks.push({ type: "list", ordered: kind === "numbered", items });
      continue;
    }

    if (kind === "note") {
      const noteLines: Inline[][] = [];
      while (index < lines.length && kindOf(lines[index]!) === "note") {
        const text = NOTE.exec(lines[index]!)![1]!;
        if (text.trim()) noteLines.push(parseInline(text, placeholders));
        index += 1;
      }
      blocks.push({ type: "note", lines: noteLines });
      continue;
    }

    const paragraph: Inline[][] = [];
    while (index < lines.length && kindOf(lines[index]!) === "text") {
      paragraph.push(parseInline(lines[index]!.trim(), placeholders));
      index += 1;
    }
    blocks.push({ type: "paragraph", lines: paragraph });
  }

  return { meta, blocks, placeholders };
}
