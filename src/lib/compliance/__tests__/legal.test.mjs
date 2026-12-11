/**
 * The legal documents: the Markdown subset they are written in, the loader,
 * the DRAFT marker the boot check refuses on, and the terms version checkout
 * records.
 *
 * Runs against the real files in content/legal as well as throwaway ones, so
 * a skeleton that someone half-finishes is caught here too.
 */

import "../../../test/setup.mjs";

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, describe, test } from "node:test";

import { withEnv } from "../../../test/index.mjs";

const { parseLegalMarkdown, parseInline, safeLegalHref, splitFrontMatter, headingId } = await import(
  "../legal-markdown.ts"
);
const {
  currentTermsVersion,
  isFinal,
  LEGAL_SLUGS,
  legalDocumentProblems,
  legalDocumentVersion,
  LegalDocumentError,
  loadLegalDocument,
  useLegalDirectory,
} = await import("../legal.ts");

const temporary = [];
function directoryWith(files) {
  const directory = mkdtempSync(path.join(tmpdir(), "legal-"));
  temporary.push(directory);
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(directory, name), text);
  return directory;
}

afterEach(() => useLegalDirectory(null));
after(() => {
  for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
});

const FINAL = (title, version = "2026-10-01") =>
  `---\ntitle: ${title}\nversion: ${version}\neffective: 2026-10-01\nstatus: final\n---\n\n## Section\n\nText.\n`;

/* ─────────────────────────────────────────────────────────────── parser ── */

describe("the Markdown subset", () => {
  test("front matter is read, lower-cased keys, quotes stripped, body separated", () => {
    const { meta, body } = splitFrontMatter('---\nTitle: Terms\nversion: "1.2:a"\n---\n# Hello\n');
    assert.deepEqual(meta, { title: "Terms", version: "1.2:a" });
    assert.equal(body, "# Hello\n");
  });

  test("no front matter: everything is body", () => {
    assert.deepEqual(splitFrontMatter("Just text").meta, {});
  });

  test("raw HTML is inert text, never markup", () => {
    const parsed = parseLegalMarkdown('<script>alert(1)</script>\n\n<img src=x onerror="alert(1)">');
    assert.deepEqual(parsed.blocks, [
      { type: "paragraph", lines: [[{ type: "text", text: "<script>alert(1)</script>" }]] },
      { type: "paragraph", lines: [[{ type: "text", text: '<img src=x onerror="alert(1)">' }]] },
    ]);
  });

  test("links: same-site, anchors, mailto, tel and https pass; everything else becomes plain words", () => {
    const allowed = ["/privacy", "/terms#cancellation", "#refunds", "mailto:privacy@shop.example", "tel:+19055550100"];
    for (const href of allowed) assert.ok(safeLegalHref(href), href);
    assert.deepEqual(safeLegalHref("https://www.priv.gc.ca/en/"), { href: "https://www.priv.gc.ca/en/", external: true });

    const refused = [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "java\tscript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "http://example.com",
      "//evil.example",
      "/\\evil.example",
      "https://user:pass@evil.example",
      "vbscript:x",
      "",
    ];
    for (const href of refused) assert.equal(safeLegalHref(href), null, JSON.stringify(href));

    assert.deepEqual(parseInline("see [this](javascript:alert) now"), [
      { type: "text", text: "see this now" },
    ]);
    assert.deepEqual(parseInline("see [the terms](/terms)"), [
      { type: "text", text: "see " },
      { type: "link", text: "the terms", href: "/terms", external: false },
    ]);
  });

  test("bold, mono and placeholders; placeholders are collected", () => {
    const found = [];
    const nodes = parseInline("**Size** `225/65R17 102H` [[LAWYER: refund policy]] end", found);
    assert.deepEqual(nodes, [
      { type: "strong", text: "Size" },
      { type: "text", text: " " },
      { type: "mono", text: "225/65R17 102H" },
      { type: "text", text: " " },
      { type: "placeholder", text: "LAWYER: refund policy" },
      { type: "text", text: " end" },
    ]);
    assert.deepEqual(found, ["LAWYER: refund policy"]);
  });

  test("headings, lists, numbered lists, notes and paragraphs", () => {
    const parsed = parseLegalMarkdown(
      [
        "# 1. Who we are",
        "Line one",
        "line two",
        "",
        "- first",
        "  continued",
        "- second",
        "",
        "1. one",
        "2. two",
        "",
        "> a note",
        "> [[OWNER: x]]",
        "### Sub",
        "## Who we are",
      ].join("\n"),
    );
    assert.deepEqual(
      parsed.blocks.map((block) => block.type),
      ["heading", "paragraph", "list", "list", "note", "heading", "heading"],
    );
    assert.equal(parsed.blocks[0].id, "who-we-are");
    assert.equal(parsed.blocks[0].level, 2);
    assert.equal(parsed.blocks[1].lines.length, 2);
    assert.deepEqual(parsed.blocks[2], {
      type: "list",
      ordered: false,
      items: [[{ type: "text", text: "first continued" }], [{ type: "text", text: "second" }]],
    });
    assert.equal(parsed.blocks[3].ordered, true);
    assert.equal(parsed.blocks[5].level, 3);
    assert.equal(parsed.blocks[6].id, "who-we-are-2", "duplicate headings get distinct anchors");
    assert.deepEqual(parsed.placeholders, ["OWNER: x"]);
  });

  test("heading ids are stable slugs", () => {
    assert.equal(headingId("3. Cancellation and refunds"), "cancellation-and-refunds");
    assert.equal(headingId("Québec"), "quebec");
    assert.equal(headingId("***"), "section");
  });
});

/* ─────────────────────────────────────────────────────────── the shipped files ── */

describe("the documents in content/legal", () => {
  test("all three load, are marked DRAFT, and name what the lawyer must supply", () => {
    for (const slug of LEGAL_SLUGS) {
      const document = loadLegalDocument(slug);
      assert.equal(document.status, "draft", slug);
      assert.equal(isFinal(document), false, slug);
      assert.ok(document.placeholders.length > 3, `${slug} lists what is missing`);
      assert.ok(document.placeholders.some((text) => text.startsWith("LAWYER:")), slug);
      assert.match(document.version, /^draft-/);
      assert.equal(document.strayMarkers, 0, `${slug}: every placeholder in the shipped draft is on one line`);
    }
  });

  test("the privacy skeleton names every processor and the retention facts", () => {
    const text = readFileSync(path.join(process.cwd(), "content", "legal", "privacy.md"), "utf8");
    for (const fact of ["Vercel", "Supabase", "ca-central-1", "email provider", "Kaissa", "Gemini", "90 days", "fh_session", "fh_cart", "Privacy Officer"]) {
      assert.ok(text.includes(fact), `privacy.md mentions ${fact}`);
    }
  });

  test("the privacy draft has the chat-assistant section and the retention periods the website actually runs with", async () => {
    const { retentionPolicy } = await import("@/lib/jobs/retention-policy");
    const policy = retentionPolicy();
    const privacy = loadLegalDocument("privacy");
    const text = readFileSync(path.join(process.cwd(), "content", "legal", "privacy.md"), "utf8");

    const headings = privacy.blocks.filter((block) => block.type === "heading").map((block) => block.id);
    assert.ok(headings.includes("the-chat-assistant"), "a section of its own, before the processors are needed");
    const chat = text.slice(text.indexOf("## The chat assistant"), text.indexOf("## How long we keep it"));
    for (const fact of [`${policy.chatDays} days after its last message`, "Clear", "[redacted]", "/account/data", "close your account", "Google LLC", "outside Canada", "own recent orders"]) {
      assert.ok(chat.includes(fact), `the chat section says: ${fact}`);
    }
    const retention = text.slice(text.indexOf("## How long we keep it"), text.indexOf("## Seeing, correcting"));
    for (const fact of [
      `deleted ${policy.chatDays} days after the last message`,
      `removed ${policy.emailBodyDays} days after`,
      `deleted ${policy.authTokenDays} days after they are used or expire`,
      `set aside after ${policy.cartAbandonAfterDays} days untouched, and deleted ${policy.cartDeleteAfterDays} days after that`,
      "at least 24 months",
    ]) {
      assert.ok(retention.includes(fact), `the retention list says: ${fact}`);
    }
    // Still a draft for the lawyer, and the boxes are one line each.
    assert.equal(privacy.status, "draft");
    assert.ok(privacy.placeholders.some((placeholder) => placeholder.startsWith("LAWYER: confirm this disclosure")));
    assert.equal(privacy.strayMarkers, 0);
  });

  test("the terms skeleton carries the CPA internet-agreement disclosures as sections", () => {
    const headings = loadLegalDocument("terms")
      .blocks.filter((block) => block.type === "heading")
      .map((block) => block.id);
    for (const id of ["cancelling-an-order", "refunds", "returns-and-exchanges", "prices-fees-and-tax", "repairs-inspections-and-estimates"]) {
      assert.ok(headings.includes(id), `terms has #${id}`);
    }
  });

  test("currentTermsVersion() is the terms file's front-matter version", () => {
    const version = currentTermsVersion();
    const { meta } = splitFrontMatter(readFileSync(path.join(process.cwd(), "content", "legal", "terms.md"), "utf8"));
    assert.equal(version, meta.version);
    assert.equal(legalDocumentVersion("privacy"), loadLegalDocument("privacy").version);
  });

  test("drafts are reported in every environment, so production refuses to boot", async () => {
    for (const env of [{ APP_ENV: "production" }, { APP_ENV: "development" }]) {
      const problems = await withEnv(env, () => legalDocumentProblems());
      for (const file of ["privacy.md", "terms.md", "storage-terms.md"]) {
        assert.ok(
          problems.some((problem) => problem.includes(file) && problem.includes("status: draft")),
          `${env.APP_ENV}: ${file} draft reported`,
        );
        assert.ok(problems.some((problem) => problem.includes(file) && problem.includes("placeholder")), file);
      }
    }
  });
});

/* ──────────────────────────────────────────────────────── the DRAFT marker ── */

describe("what counts as final", () => {
  test("final status, a version, an effective date and no placeholders: no problems", () => {
    useLegalDirectory(
      directoryWith({
        "privacy.md": FINAL("Privacy policy"),
        "terms.md": FINAL("Terms of sale", "2026.10-a"),
        "storage-terms.md": FINAL("Storage terms"),
      }),
    );
    assert.deepEqual(legalDocumentProblems(), []);
    assert.equal(currentTermsVersion(), "2026.10-a");
    assert.equal(isFinal(loadLegalDocument("terms")), true);
  });

  test("flipping status to final while a placeholder remains is still refused", () => {
    useLegalDirectory(
      directoryWith({
        "privacy.md": FINAL("Privacy policy").replace("Text.", "Contact [[OWNER: privacy officer]]."),
        "terms.md": FINAL("Terms of sale"),
        "storage-terms.md": FINAL("Storage terms").replace("effective: 2026-10-01\n", "effective:\n"),
      }),
    );
    const problems = legalDocumentProblems();
    assert.equal(problems.length, 2);
    assert.match(problems[0], /privacy\.md still has 1 \[\[\.\.\.\]\] placeholder/);
    assert.match(problems[1], /storage-terms\.md has no `effective/);
  });

  /* The parser reads placeholders one line at a time, so a [[...]] that wraps
     is invisible to it. The gate counts brackets on the raw file instead. */
  test("a placeholder that wraps onto a second line is still refused", () => {
    useLegalDirectory(
      directoryWith({
        "privacy.md": FINAL("Privacy policy"),
        "terms.md": FINAL("Terms of sale").replace("Text.", "[[LAWYER: the refund policy,\nincluding the 15-day rule]]"),
        "storage-terms.md": FINAL("Storage terms").replace("Text.", "Stray ]] left behind."),
      }),
    );
    const terms = loadLegalDocument("terms");
    assert.equal(terms.placeholders.length, 0, "the line parser does not see it");
    assert.equal(terms.strayMarkers, 2);
    assert.equal(isFinal(terms), false);
    const problems = legalDocumentProblems();
    assert.equal(problems.length, 2);
    assert.match(problems[0], /terms\.md still contains 2 `\[\[` or `\]\]` marker/);
    assert.match(problems[1], /storage-terms\.md still contains 1 /);
  });

  test("a one-line placeholder is counted once, not also as a stray marker", () => {
    useLegalDirectory(
      directoryWith({
        "privacy.md": FINAL("Privacy policy").replace("Text.", "A [[OWNER: one]] and [[LAWYER: two]]."),
        "terms.md": FINAL("Terms of sale"),
        "storage-terms.md": FINAL("Storage terms"),
      }),
    );
    assert.equal(loadLegalDocument("privacy").strayMarkers, 0);
    assert.equal(legalDocumentProblems().length, 1);
  });

  test("a missing file or a missing version is a problem, and loading it throws", () => {
    useLegalDirectory(
      directoryWith({
        "privacy.md": FINAL("Privacy policy"),
        "terms.md": "---\ntitle: Terms\nstatus: final\n---\nNo version.\n",
      }),
    );
    const problems = legalDocumentProblems();
    assert.ok(problems.some((problem) => problem.includes("terms.md has no usable `version:`")));
    assert.ok(problems.some((problem) => problem.includes("storage-terms.md could not be read")));
    assert.throws(() => currentTermsVersion(), LegalDocumentError);
    assert.throws(() => loadLegalDocument("storage-terms"), LegalDocumentError);
  });

  test("production reads a file once per process; development re-reads every time", async () => {
    const directory = directoryWith({
      "privacy.md": FINAL("Privacy policy"),
      "terms.md": FINAL("Terms of sale", "v1"),
      "storage-terms.md": FINAL("Storage terms"),
    });
    useLegalDirectory(directory);

    assert.equal(currentTermsVersion(), "v1");
    writeFileSync(path.join(directory, "terms.md"), FINAL("Terms of sale", "v2"));
    assert.equal(currentTermsVersion(), "v2", "development sees the edit");

    await withEnv({ APP_ENV: "production" }, () => {
      assert.equal(currentTermsVersion(), "v2");
      writeFileSync(path.join(directory, "terms.md"), FINAL("Terms of sale", "v3"));
      assert.equal(currentTermsVersion(), "v2", "production keeps what it deployed with");
    });
  });
});
