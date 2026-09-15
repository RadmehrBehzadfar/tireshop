"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { flushSync } from "react-dom";

import { Button } from "@/components/ui";

import { Field, TextInput } from "../Field";
import { explainSize, normaliseSize } from "../size";

import { DisclosureToggle } from "./DisclosureToggle";
import { Announcer, FormError, type Announcement } from "./FormMessage";
import { SidewallDiagram } from "./SidewallDiagram";

const EXAMPLE = "225/65R17";

/** How long typing has to pause before the read-back changes. Stops it flickering, and chattering at a screen reader, mid-word. */
const SETTLE_MS = 350;

type ReadBack = { kind: "size"; code: string; sentence: string } | { kind: "unsure" } | null;

type SizeError = { kind: "empty" } | { kind: "unreadable"; typed: string };

/**
 * What to say about what has been typed so far. Nothing until there is enough
 * to judge — "2256" is not wrong, it is unfinished.
 */
function readBackFor(raw: string): ReadBack {
  const typed = raw.trim();
  if (!typed) return null;

  const code = normaliseSize(typed);
  const explained = explainSize(typed);
  if (code && explained) return { kind: "size", code, sentence: explained.sentence };

  const digits = typed.replace(/\D/g, "").length;
  const judgeable =
    digits >= 7 ||
    typed.length >= 11 ||
    /[^\d\s/\-.a-z]/i.test(typed) ||
    /[a-z]{3,}/i.test(typed);
  return judgeable ? { kind: "unsure" } : null;
}

function errorSentence(error: SizeError): string {
  return error.kind === "empty"
    ? `Type the size from the side of your tire, like ${EXAMPLE}.`
    : `We could not read ${error.typed} as a tire size. It should look like ${EXAMPLE}.`;
}

export type SizeSearchProps = {
  popularSizes: string[];
  compact?: boolean;
  /** False renders the submit as a secondary button. */
  primaryAction?: boolean;
  idPrefix?: string;
};

/**
 * The "By size" tab. One forgiving text field, a plain-English read-back of
 * what it understood, one-tap popular sizes, and a drawing of where the size is
 * on the tire for people who have never looked.
 */
export function SizeSearch({
  popularSizes,
  compact = false,
  primaryAction = true,
  idPrefix,
}: SizeSearchProps) {
  const autoId = useId();
  const base = idPrefix ?? autoId;
  const ids = {
    input: `${base}-size-input`,
    hint: `${base}-size-hint`,
    readBack: `${base}-size-readback`,
    error: `${base}-size-error`,
    popular: `${base}-size-popular`,
    where: `${base}-size-where`,
    arc: `${base}-size-arc`,
  };

  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState("");
  const [settled, setSettled] = useState("");
  const [error, setError] = useState<SizeError | null>(null);
  const [announcement, setAnnouncement] = useState<Announcement>({ id: 0, text: "" });
  const [whereOpen, setWhereOpen] = useState(false);

  useEffect(() => {
    if (settled === value) return;
    const timer = window.setTimeout(() => setSettled(value), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [value, settled]);

  const readBack = readBackFor(settled);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    const code = normaliseSize(value);

    if (code) {
      /* Send the tidy form of whatever was typed, so the result URL reads
         /fitment?size=225%2F65R17. The browser collects the form after this
         handler returns, so the field's DOM value has to change now. */
      if (code !== value) {
        flushSync(() => {
          setValue(code);
          setSettled(code);
        });
      }
      return;
    }

    event.preventDefault();
    const typed = value.trim();
    const next: SizeError = typed === "" ? { kind: "empty" } : { kind: "unreadable", typed };
    const input = inputRef.current;
    const alreadyInField = input !== null && document.activeElement === input;

    // The message has to be attached before focus lands on the field.
    flushSync(() => setError(next));

    if (alreadyInField) {
      // Enter was pressed in the field, so focus is not moving: say it instead.
      setAnnouncement((previous) => ({ id: previous.id + 1, text: errorSentence(next) }));
    } else {
      input?.focus();
    }
  }

  return (
    <div className="@container flex flex-col gap-s-6">
      <form
        method="get"
        action="/fitment"
        noValidate
        onSubmit={handleSubmit}
        className="flex flex-col gap-s-3"
      >
        <Field label="Tire size" htmlFor={ids.input}>
          <p id={ids.hint} className="text-small text-steel">
            Three numbers from the side of the tire, like{" "}
            <span className="font-mono text-chrome">{EXAMPLE}</span>. Spaces and slashes are
            optional.
          </p>
          <div className="flex flex-col gap-s-3 @lg:flex-row @lg:items-start">
            <div className="min-w-0 flex-1">
              <TextInput
                ref={inputRef}
                id={ids.input}
                name="size"
                type="text"
                value={value}
                onChange={(event) => {
                  setValue(event.target.value);
                  if (error) setError(null);
                }}
                inputMode="text"
                autoCapitalize="characters"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="search"
                invalid={error !== null}
                aria-invalid={error !== null || undefined}
                aria-describedby={`${ids.hint} ${error ? ids.error : ids.readBack}`}
                /* h-full: the well is 46px but the bare input is one line tall,
                   so a tap near the well's edge would miss the field. */
                className="h-full font-mono"
              />
            </div>
            <Button
              type="submit"
              variant={primaryAction ? "primary" : "secondary"}
              className="w-full @lg:w-auto"
            >
              Show this size
            </Button>
          </div>
        </Field>

        {error ? (
          <FormError id={ids.error}>
            {error.kind === "empty" ? (
              <>
                Type the size from the side of your tire, like{" "}
                <span className="font-mono">{EXAMPLE}</span>.
              </>
            ) : (
              <>
                We could not read <span className="font-mono">{error.typed}</span> as a tire size.
                It should look like <span className="font-mono">{EXAMPLE}</span>.
              </>
            )}
          </FormError>
        ) : null}

        {/* Always in the DOM so changes to it are announced. */}
        <p id={ids.readBack} aria-live="polite" className="min-h-s-5 text-small text-steel">
          {error || !readBack ? null : readBack.kind === "size" ? (
            <>
              <span className="font-mono text-chrome">{readBack.code}</span> reads as{" "}
              {readBack.sentence}.
            </>
          ) : (
            <>
              That does not look like a tire size yet. Sizes read like{" "}
              <span className="font-mono text-chrome">{EXAMPLE}</span>.
            </>
          )}
        </p>

        <Announcer announcement={announcement} />
      </form>

      {popularSizes.length > 0 ? (
        <div className="flex flex-col gap-s-3">
          <p id={ids.popular} className="font-mono text-mono-label text-steel uppercase">
            Popular sizes
          </p>
          <ul role="list" aria-labelledby={ids.popular} className="flex flex-wrap gap-s-2">
            {popularSizes.map((size) => (
              <li key={size}>
                {/* The link is the unclipped shell that takes the focus ring; the chamfer is on the span. */}
                <Link href={`/fitment?size=${encodeURIComponent(size)}`} className="group flex min-h-s-7">
                  <span className="flex items-center chamfer-8 border border-edge bg-void px-s-3 font-mono text-mono-spec text-chrome motion-safe:transition-colors group-hover:border-steel group-hover:bg-panel">
                    <span className="sr-only">Show tires in </span>
                    {size}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className={compact ? "flex flex-col gap-s-2" : "flex flex-col gap-s-3"}>
        <div>
          <DisclosureToggle
            expanded={whereOpen}
            controls={ids.where}
            onClick={() => setWhereOpen((open) => !open)}
          >
            Where do I find my size?
          </DisclosureToggle>
        </div>
        <div id={ids.where} hidden={!whereOpen}>
          <SidewallDiagram arcId={ids.arc} />
        </div>
      </div>
    </div>
  );
}
