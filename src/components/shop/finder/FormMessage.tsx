import type { ReactNode } from "react";

import { cn } from "@/lib/cn";

/**
 * A message for a polite live region. The id changes on every announcement, so
 * the same words can be read out twice in a row — a screen reader ignores a
 * live region whose text did not change.
 */
export type Announcement = { id: number; text: string };

/**
 * What is wrong with what was entered, in a plain sentence. Rendered next to
 * the fields and referenced from them with aria-describedby, so it is read out
 * when focus lands on the field that needs attention. The Torch hairline is
 * not the message: the words are, so nothing here is carried by colour alone.
 */
export function FormError({
  id,
  children,
  className,
}: {
  id: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      id={id}
      className={cn(
        "flex items-start gap-s-3 border-l-2 border-torch bg-panel-2 px-s-4 py-s-3",
        className,
      )}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true" className="mt-s-1 size-s-4 shrink-0 text-chrome">
        <path d="M1 1h14v14H1z" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <path d="M8 3.5v6" stroke="currentColor" strokeWidth="1.8" />
        <path d="M8 10.8v1.9" stroke="currentColor" strokeWidth="1.8" />
      </svg>
      <p className="text-body text-chrome">{children}</p>
    </div>
  );
}

/**
 * A visually hidden status line. Always in the DOM — a live region that is
 * inserted together with its text is not announced by most screen readers.
 */
export function Announcer({ announcement }: { announcement: Announcement }) {
  return (
    <p role="status" className="sr-only">
      {announcement.text ? <span key={announcement.id}>{announcement.text}</span> : null}
    </p>
  );
}
