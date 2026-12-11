import Link from "next/link";
import type { ReactNode } from "react";

import { Container, PageHeader } from "@/components/shop/PageHeader";
import { isFinal, type LegalDocument as Doc } from "@/lib/compliance/legal";
import type { Block, Inline } from "@/lib/compliance/legal-markdown";

/**
 * Renders a parsed legal document (src/lib/compliance/legal-markdown.ts).
 *
 * Every node becomes a React element built here; there is no
 * dangerouslySetInnerHTML anywhere on the path, so nothing in a document can
 * become markup. Hrefs were vetted by the parser, which drops any link that is
 * not a same-site path, anchor, mailto:, tel: or https:.
 */

const LINK =
  "text-chrome underline decoration-edge underline-offset-4 hover:decoration-torch motion-safe:transition-colors";

function renderInline(nodes: Inline[], keyPrefix: string): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (node.type) {
      case "text":
        return node.text;
      case "strong":
        return (
          <strong key={key} className="font-semibold text-chrome">
            {node.text}
          </strong>
        );
      case "mono":
        return (
          <code key={key} className="font-mono text-chrome">
            {node.text}
          </code>
        );
      case "placeholder":
        /* Inline and allowed to wrap across lines: these run to a sentence or
           two. No chamfer here, because a clip-path on a wrapped inline box
           cuts every line after the first. */
        return (
          <span
            key={key}
            className="bg-panel-2 px-s-1 font-mono text-small text-steel [box-decoration-break:clone]"
          >
            {node.text}
          </span>
        );
      case "link":
        if (node.external) {
          return (
            <a key={key} href={node.href} className={LINK} rel="noopener noreferrer" target="_blank">
              {node.text}
            </a>
          );
        }
        if (node.href.startsWith("/")) {
          return (
            <Link key={key} href={node.href} className={LINK}>
              {node.text}
            </Link>
          );
        }
        return (
          <a key={key} href={node.href} className={LINK}>
            {node.text}
          </a>
        );
    }
  });
}

function renderLines(lines: Inline[][], keyPrefix: string): ReactNode[] {
  return lines.map((line, index) => (
    <span key={`${keyPrefix}-${index}`}>
      {index > 0 ? <br /> : null}
      {renderInline(line, `${keyPrefix}-${index}`)}
    </span>
  ));
}

function renderBlock(block: Block, index: number): ReactNode {
  const key = `b${index}`;
  switch (block.type) {
    case "heading":
      return block.level === 2 ? (
        <h2 key={key} id={block.id} className="mt-s-7 scroll-mt-s-9 font-display text-heading text-chrome first:mt-0">
          {renderInline(block.content, key)}
        </h2>
      ) : (
        <h3 key={key} id={block.id} className="mt-s-5 scroll-mt-s-9 font-display text-subhead text-chrome">
          {renderInline(block.content, key)}
        </h3>
      );
    case "paragraph":
      return (
        <p key={key} className="mt-s-4 text-body text-steel">
          {renderLines(block.lines, key)}
        </p>
      );
    case "list": {
      const Tag = block.ordered ? "ol" : "ul";
      return (
        <Tag key={key} className="mt-s-4 flex flex-col gap-s-2">
          {block.items.map((item, itemIndex) => (
            <li key={itemIndex} className="grid grid-cols-[24px_minmax(0,1fr)] gap-s-3 text-body text-steel">
              {block.ordered ? (
                <span className="font-mono text-mono-spec text-steel">{itemIndex + 1}.</span>
              ) : (
                <span aria-hidden className="mt-[11px] h-px w-[12px] bg-steel" />
              )}
              <span>{renderInline(item, `${key}-${itemIndex}`)}</span>
            </li>
          ))}
        </Tag>
      );
    }
    case "note":
      return (
        <aside key={key} className="mt-s-5 border border-edge bg-panel p-s-4 text-small text-chrome chamfer-8">
          {renderLines(block.lines, key)}
        </aside>
      );
  }
}

function DocumentMeta({ document }: { document: Doc }) {
  return (
    <span className="font-mono text-mono-label text-steel uppercase">
      Version <span className="text-chrome">{document.version}</span>
      {document.effective ? (
        <>
          {" · "}Effective <span className="text-chrome">{document.effective}</span>
        </>
      ) : null}
    </span>
  );
}

export function LegalDocumentPage({ document, lede }: { document: Doc; lede: string }) {
  const final = isFinal(document);
  return (
    <>
      <Container>
        <PageHeader eyebrow="Legal" title={document.title} lede={lede} detail={<DocumentMeta document={document} />} />
      </Container>
      <Container className="py-s-7">
        <article className="max-w-[64ch]">
          {final ? null : (
            <div role="note" className="mb-s-6 flex flex-col gap-s-1 border border-edge bg-panel p-s-4 chamfer-8">
              <span className="font-mono text-mono-label text-steel uppercase">Draft</span>
              <p className="text-small text-chrome">
                This document has not been written yet. What follows is the outline the shop&apos;s lawyer is
                completing; it is not the shop&apos;s policy and does not bind anyone.
              </p>
            </div>
          )}
          {document.blocks.map(renderBlock)}
        </article>
      </Container>
    </>
  );
}
