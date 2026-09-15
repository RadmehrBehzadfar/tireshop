"use client";

import { useRouter } from "next/navigation";
import { useId, useRef, useState, type FormEvent } from "react";

import { explainSize, normaliseSize } from "@/components/shop/size";
import { Button } from "@/components/ui";
import { cn } from "@/lib/cn";

/**
 * A real size search: type what is on the sidewall, land on everything we
 * stock in that size.
 *
 * normaliseSize is forgiving ("2256517", "225 65 17", "P225/65ZR17" all read
 * as 225/65R17), so a size is only refused when it genuinely cannot be one.
 * A refusal is never silent: focus stays in the field, the field is marked
 * invalid, and a short message tied to it with aria-describedby says what a
 * size looks like. The submit button is never disabled.
 *
 * It is still a real GET form to /fitment, so before JavaScript loads the
 * fitment page does the same normalising and explains a bad size itself.
 */

const EXAMPLE = "225/65R17";

type Problem = "empty" | "unreadable";

export type HeaderSizeSearchProps = {
  /** "inline": the compact header control. "stacked": the drawer form, with a visible label and hint. */
  variant?: "inline" | "stacked";
  className?: string;
  /** Called just before navigating, so a drawer closes even when the URL does not change. */
  onNavigate?: () => void;
};

function ProblemMessage({ problem }: { problem: Problem }) {
  return problem === "empty" ? (
    <>
      Type the size from the tire sidewall first, like{" "}
      <span className="font-mono text-chrome">{EXAMPLE}</span>.
    </>
  ) : (
    <>
      That is not a tire size we recognise. It reads like{" "}
      <span className="font-mono text-chrome">{EXAMPLE}</span>.
    </>
  );
}

function MagnifierIcon() {
  return (
    <svg viewBox="0 0 14 14" aria-hidden="true" className="h-[14px] w-[14px]">
      <circle cx="6" cy="6" r="4.2" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M9.2 9.2 13 13" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

/* Same shell-and-inner split Field.tsx uses: the chamfer is a clip-path and
   would slice the focus ring off, so the unclipped outer span carries the ring
   on focus-within and the inner span carries the chamfer and the hairline. */
const FIELD_SHELL =
  "block focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-torch";

const INPUT =
  "h-full min-w-0 bg-transparent font-mono text-mono-spec text-chrome outline-none placeholder:text-steel";

export function HeaderSizeSearch({ variant = "inline", className, onNavigate }: HeaderSizeSearchProps) {
  const router = useRouter();
  const id = useId();
  const inputId = `${id}-size`;
  const hintId = `${id}-hint`;
  const problemId = `${id}-problem`;
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState("");
  const [problem, setProblem] = useState<Problem | null>(null);
  /* Counts refused submits and keys the message inside the live region. A
     second refusal for the same reason sets the problem it already has, which
     changes nothing and so says nothing; a new key swaps in a fresh node, so
     every refusal is announced. The live element itself stays mounted. */
  const [refusals, setRefusals] = useState(0);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const typed = value.trim();
    const size = typed ? normaliseSize(typed) : null;
    if (!size) {
      setProblem(typed ? "unreadable" : "empty");
      setRefusals((count) => count + 1);
      inputRef.current?.focus();
      return;
    }
    setProblem(null);
    // Show it back the way the shop writes it, so "2256517" visibly became 225/65R17.
    setValue(size);
    onNavigate?.();
    router.push(`/fitment?size=${encodeURIComponent(size)}`);
  }

  const inputProps = {
    ref: inputRef,
    id: inputId,
    name: "size",
    type: "text",
    value,
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
      setValue(event.target.value);
      setProblem(null);
    },
    autoComplete: "off",
    autoCapitalize: "characters",
    spellCheck: false,
    enterKeyHint: "search",
    // "e.g." makes it a hint. A bare 225/65R17 beside the SIZE label read as a size already typed in.
    placeholder: `e.g. ${EXAMPLE}`,
    "aria-invalid": problem ? true : undefined,
  } as const;

  /* Always in the DOM and never display:none, so it is a working live region:
     when a message appears it is announced even if focus was already in the
     field and so nothing else would be read. */
  const problemClass = problem ? undefined : "sr-only";

  if (variant === "inline") {
    return (
      <form
        role="search"
        aria-label="Search by tire size"
        method="get"
        action="/fitment"
        noValidate
        onSubmit={submit}
        onBlur={(event) => {
          // The message floats over the page, so it goes when focus leaves the form.
          const next = event.relatedTarget;
          if (!(next instanceof Node) || !event.currentTarget.contains(next)) setProblem(null);
        }}
        className={cn("relative", className)}
      >
        <div className="flex items-center gap-s-1">
          <span className={FIELD_SHELL}>
            <span
              className={cn(
                "flex h-[46px] items-center border chamfer-8 bg-void motion-safe:transition-colors",
                problem ? "border-torch" : "border-edge focus-within:border-steel hover:border-steel",
              )}
            >
              <label
                htmlFor={inputId}
                className="shrink-0 cursor-text pl-s-3 font-mono text-mono-label text-steel uppercase"
              >
                <span className="sr-only">Tire </span>size
              </label>
              <input
                {...inputProps}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && problem) setProblem(null);
                }}
                aria-describedby={problem ? problemId : undefined}
                // Wide enough to show the whole hint, e.g. 225/65R17, at mono-spec.
                className={cn(INPUT, "w-[156px] px-s-2")}
              />
            </span>
          </span>
          <button type="submit" className="group inline-flex cursor-pointer">
            <span className="inline-flex h-[46px] w-[46px] items-center justify-center border chamfer-8 border-edge bg-void text-steel group-hover:border-steel group-hover:text-chrome motion-safe:transition-colors">
              <MagnifierIcon />
              <span className="sr-only">Show tires in this size</span>
            </span>
          </button>
        </div>

        <p
          id={problemId}
          aria-live="polite"
          className={
            problemClass ??
            "absolute top-[calc(100%+12px)] right-0 z-10 w-[288px] border border-l-2 border-edge border-l-torch bg-panel px-s-3 py-s-2 text-small text-chrome"
          }
        >
          {problem ? <span key={refusals}><ProblemMessage problem={problem} /></span> : null}
        </p>
      </form>
    );
  }

  const reading = explainSize(value);
  const readingCode = reading ? normaliseSize(value) : null;

  return (
    <form
      role="search"
      aria-label="Search by tire size"
      method="get"
      action="/fitment"
      noValidate
      onSubmit={submit}
      className={cn("flex flex-col gap-s-2", className)}
    >
      <label htmlFor={inputId} className="text-body font-semibold text-chrome">
        Search by tire size
      </label>
      {/* Reads the size back in plain words as it is typed, so someone copying
          it off the sidewall can check they got it right before they search. */}
      <p id={hintId} className="text-small text-steel">
        {reading && readingCode ? (
          <>
            <span className="font-mono text-chrome">{readingCode}</span>: {reading.sentence}.
          </>
        ) : (
          <>
            It is printed on the tire sidewall, like{" "}
            <span className="font-mono text-chrome">{EXAMPLE}</span>.
          </>
        )}
      </p>

      {/* Above the field, not below it: focusing the field scrolls it into
          view, and on a phone that can leave anything under it off screen. */}
      <p
        id={problemId}
        aria-live="polite"
        className={problemClass ?? "border-l-2 border-torch pl-s-3 text-small text-chrome"}
      >
        {problem ? <span key={refusals}><ProblemMessage problem={problem} /></span> : null}
      </p>

      <div className="flex items-stretch gap-s-2">
        <span className={cn(FIELD_SHELL, "min-w-0 flex-1")}>
          <span
            className={cn(
              "flex h-[48px] items-center border chamfer-8 bg-void motion-safe:transition-colors",
              problem ? "border-torch" : "border-edge focus-within:border-steel",
            )}
          >
            <input
              {...inputProps}
              aria-describedby={cn(problem && problemId, hintId)}
              className={cn(INPUT, "w-full px-s-3")}
            />
          </span>
        </span>
        <Button type="submit" variant="secondary">
          Show tires
        </Button>
      </div>
    </form>
  );
}

export default HeaderSizeSearch;
