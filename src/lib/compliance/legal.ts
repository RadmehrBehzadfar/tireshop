import "server-only";

import { readFileSync } from "node:fs";
import path from "node:path";

import { isProduction } from "@/lib/platform/settings";

import { parseLegalMarkdown, type Block } from "./legal-markdown";

/**
 * The shop's legal documents: privacy policy, terms of sale, storage terms.
 *
 * ── WHERE THE WORDS LIVE ────────────────────────────────────────────────────
 * content/legal/*.md, written by the shop's lawyer and rendered by the pages
 * under src/app/(legal). They are files rather than database rows on purpose:
 * a change to the terms a customer agrees to should go through review and a
 * deploy, leave a history in git, and never be editable by a staff login.
 *
 * ── THE DRAFT MARKER ────────────────────────────────────────────────────────
 * Every file ships as a skeleton with `status: draft` in its front matter and
 * `[[...]]` placeholders where the lawyer or the owner must supply something.
 * A document is FINAL only when its status says so, it carries a version and
 * an effective date, and not one placeholder is left. legalDocumentProblems()
 * reports anything short of that, and the boot check refuses to start
 * production on it: a live shop taking orders under a skeleton that says
 * "lawyer to write the refund policy here" is worse than no shop.
 *
 * ── DEPLOYMENT ──────────────────────────────────────────────────────────────
 * The files are read at runtime, so the deployment must carry them: next.config
 * `outputFileTracingIncludes` lists ./content/legal/**. If they are missing the
 * problem list says so at boot rather than a page failing later.
 * ────────────────────────────────────────────────────────────────────────────
 */

export const LEGAL_DOCUMENTS = {
  privacy: { file: "privacy.md", path: "/privacy", title: "Privacy policy" },
  terms: { file: "terms.md", path: "/terms", title: "Terms of sale" },
  "storage-terms": { file: "storage-terms.md", path: "/storage-terms", title: "Storage terms" },
} as const;

export type LegalSlug = keyof typeof LEGAL_DOCUMENTS;

export const LEGAL_SLUGS = Object.keys(LEGAL_DOCUMENTS) as LegalSlug[];

export type LegalDocument = {
  slug: LegalSlug;
  /** The public path, e.g. "/terms". */
  path: string;
  title: string;
  /** From the front matter. What an order records as the terms it was placed under. */
  version: string;
  /** "2026-10-01", or null while a draft has none. */
  effective: string | null;
  status: "draft" | "final";
  blocks: Block[];
  /** Every `[[...]]` still in the text. */
  placeholders: string[];
  /**
   * `[[` / `]]` markers in the raw file that are NOT part of a one-line
   * placeholder: most often a placeholder that wraps onto a second line,
   * which the line-by-line parser cannot see. Any of these means unfinished.
   */
  strayMarkers: number;
};

export class LegalDocumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LegalDocumentError";
  }
}

/** Overridable for tests; production reads <cwd>/content/legal. */
let directoryOverride: string | null = null;

/** For tests only: read the documents from another directory, or null to reset. */
export function useLegalDirectory(directory: string | null): void {
  directoryOverride = directory;
  cache.clear();
}

function legalDirectory(): string {
  /* turbopackIgnore: the folder is read at runtime and shipped by
     outputFileTracingIncludes in next.config.ts, not traced from here. */
  return directoryOverride ?? path.join(/* turbopackIgnore: true */ process.cwd(), "content", "legal");
}

/* A deployed document cannot change without a deploy, so production parses
   each file once per process. Everywhere else it is re-read on every call, so
   an edit shows on the next refresh. */
const cache = new Map<LegalSlug, LegalDocument>();

const VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * One document, parsed. Throws LegalDocumentError when the file is missing or
 * has no usable version: a page cannot show, and checkout cannot record,
 * terms that do not exist.
 */
export function loadLegalDocument(slug: LegalSlug): LegalDocument {
  const production = isProduction();
  const cached = production ? cache.get(slug) : undefined;
  if (cached) return cached;

  const spec = LEGAL_DOCUMENTS[slug];
  let source: string;
  try {
    source = readFileSync(path.join(/* turbopackIgnore: true */ legalDirectory(), spec.file), "utf8");
  } catch {
    throw new LegalDocumentError(`content/legal/${spec.file} could not be read.`);
  }

  const parsed = parseLegalMarkdown(source);
  const version = (parsed.meta.version ?? "").trim();
  if (!VERSION.test(version)) {
    throw new LegalDocumentError(
      `content/legal/${spec.file} has no usable \`version:\` in its front matter (letters, digits, dot, dash, underscore; at most 64).`,
    );
  }
  const effective = (parsed.meta.effective ?? "").trim();
  const document: LegalDocument = {
    slug,
    path: spec.path,
    title: (parsed.meta.title ?? "").trim() || spec.title,
    version,
    effective: DATE.test(effective) ? effective : null,
    status: (parsed.meta.status ?? "").trim().toLowerCase() === "final" ? "final" : "draft",
    blocks: parsed.blocks,
    placeholders: parsed.placeholders,
    /* Counted on the raw source, independent of the parser, so the boot gate
       does not depend on how a placeholder happens to be laid out. Each
       parsed placeholder accounts for exactly one `[[` and one `]]`. */
    strayMarkers: Math.max(0, (source.match(/\[\[|\]\]/g) ?? []).length - 2 * parsed.placeholders.length),
  };
  if (production) cache.set(slug, document);
  return document;
}

/** The version string of one document, e.g. for a privacy_policy consent row. */
export function legalDocumentVersion(slug: LegalSlug): string {
  return loadLegalDocument(slug).version;
}

/**
 * The terms-of-sale version checkout records on the order
 * (`orders.termsVersion`), so the shop can later show exactly which terms a
 * customer accepted. Throws LegalDocumentError when the file is unusable;
 * checkout should refuse the order rather than record terms it cannot name.
 */
export function currentTermsVersion(): string {
  return legalDocumentVersion("terms");
}

/**
 * Why a document is not ready to publish, as sentences an operator can act on.
 * Empty when it is final.
 */
function documentProblems(document: LegalDocument): string[] {
  const file = `content/legal/${LEGAL_DOCUMENTS[document.slug].file}`;
  const problems: string[] = [];
  if (document.status !== "final") {
    problems.push(
      `${file} is still marked \`status: draft\`. It is a skeleton for the shop's lawyer; publish it only once the lawyer has written it, then set \`status: final\`.`,
    );
  }
  if (document.placeholders.length > 0) {
    const shown = document.placeholders.slice(0, 3).map((text) => `"${text.slice(0, 60)}"`).join(", ");
    const more = document.placeholders.length > 3 ? ` and ${document.placeholders.length - 3} more` : "";
    problems.push(
      `${file} still has ${document.placeholders.length} [[...]] placeholder(s) to fill: ${shown}${more}.`,
    );
  }
  if (document.strayMarkers > 0) {
    problems.push(
      `${file} still contains ${document.strayMarkers} \`[[\` or \`]]\` marker(s) outside a complete one-line placeholder (a placeholder that wraps onto a second line?). Fill it, or remove the brackets.`,
    );
  }
  if (!document.effective) {
    problems.push(`${file} has no \`effective: YYYY-MM-DD\` date in its front matter.`);
  }
  return problems;
}

/**
 * Everything wrong with the legal documents, for the boot check
 * (src/lib/platform/boot.ts, under "legal documents").
 *
 * Reported in EVERY environment, drafts included: the boot check decides
 * enforcement (production refuses to start; development and preview log what
 * production would refuse), and a developer should see "the terms are still a
 * draft" long before the deploy that fails on it.
 */
export function legalDocumentProblems(): string[] {
  const problems: string[] = [];
  for (const slug of LEGAL_SLUGS) {
    let document: LegalDocument;
    try {
      document = loadLegalDocument(slug);
    } catch (error) {
      problems.push(error instanceof LegalDocumentError ? error.message : `content/legal/${slug} could not be loaded.`);
      continue;
    }
    problems.push(...documentProblems(document));
  }
  return problems;
}

/** Whether a document is published, final text (the pages show a draft banner otherwise). */
export function isFinal(document: LegalDocument): boolean {
  return documentProblems(document).length === 0;
}
