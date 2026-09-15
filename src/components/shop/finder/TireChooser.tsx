"use client";

import { useId, useRef, useState } from "react";

import { Button } from "@/components/ui";
import { cn } from "@/lib/cn";
import { formatCents } from "@/lib/money";

import {
  CHOOSER_QUESTIONS,
  categoryHref,
  categoryInfo,
  recommendCategory,
  type CategoryInfo,
  type CategorySlug,
  type ChooserAnswers,
} from "../categories";
import type { CategorySummary } from "../category-summaries";

import { categoryNoun, plural } from "./copy";
import { FinderLink } from "./FinderLink";

type QuestionKey = keyof ChooserAnswers;

const QUESTION_ORDER: readonly QuestionKey[] = ["vehicle", "swap", "driving"];

type Pick = CategoryInfo & { href: string; total: number | null; fromCents: number | null };

function isComplete(answers: Partial<ChooserAnswers>): answers is ChooserAnswers {
  return answers.vehicle !== undefined && answers.swap !== undefined && answers.driving !== undefined;
}

/** The loaded summary when there is one; the plain copy and URL when there is not. */
function pickCategory(categories: readonly CategorySummary[], slug: CategorySlug): Pick | null {
  const summary = categories.find((category) => category.slug === slug);
  if (summary) return summary;
  const info = categoryInfo(slug);
  return info ? { ...info, href: categoryHref(info.slug), total: null, fromCents: null } : null;
}

/** "See the 42 winter tires, from $119.95 each" — counts and prices in mono. */
function SeeTires({ pick }: { pick: Pick }) {
  const noun = categoryNoun(pick.label);
  return (
    <>
      {pick.total ? (
        <>
          See the <span className="font-mono">{pick.total}</span> {noun}{" "}
          {plural(pick.total, "tire")}
        </>
      ) : (
        <>See {noun} tires</>
      )}
      {pick.fromCents != null ? (
        <>
          , from <span className="font-mono">{formatCents(pick.fromCents)}</span> each
        </>
      ) : null}
    </>
  );
}

export type TireChooserProps = {
  categories: CategorySummary[];
  headingLevel?: 2 | 3 | 4;
  className?: string;
  /**
   * Render the "See the tires" link as the view's primary action. Off by
   * default, because a page embedding the chooser usually has its own primary.
   */
  primaryAction?: boolean;
};

/**
 * "Which one do I need?" in three questions, answered the way people talk.
 *
 * Native radios in fieldsets, so arrow keys, Space and screen-reader grouping
 * all behave the way a browser already knows how to make them behave. Each
 * whole row is the label and at least 48px tall. The answer is rendered into a
 * polite live region the moment the third question is answered, and changes if
 * any answer does.
 */
export function TireChooser({
  categories,
  headingLevel = 3,
  className,
  primaryAction = false,
}: TireChooserProps) {
  const baseId = useId();
  const [answers, setAnswers] = useState<Partial<ChooserAnswers>>({});
  const firstOptionRef = useRef<HTMLInputElement>(null);

  const recommendation = isComplete(answers) ? recommendCategory(answers) : null;
  const primary = recommendation ? pickCategory(categories, recommendation.primary) : null;
  const paired = recommendation?.pairedWith
    ? pickCategory(categories, recommendation.pairedWith)
    : null;
  const answeredAny = QUESTION_ORDER.some((key) => answers[key] !== undefined);

  const Heading = `h${headingLevel}` as "h2" | "h3" | "h4";
  const ResultHeading = `h${headingLevel + 1}` as "h3" | "h4" | "h5";

  function choose(key: QuestionKey, value: string) {
    setAnswers((previous) => ({ ...previous, [key]: value }) as Partial<ChooserAnswers>);
  }

  function startAgain() {
    setAnswers({});
    // The button that was pressed is about to disappear; put focus somewhere useful.
    firstOptionRef.current?.focus();
  }

  return (
    <div className={cn("@container flex flex-col gap-s-6", className)}>
      <div className="flex flex-col gap-s-2">
        <Heading className="font-display text-heading text-chrome uppercase">
          Which tire do I need?
        </Heading>
        <p className="max-w-[60ch] text-body text-steel">
          Three quick questions. We point you to a type of tire and tell you why, the same way we
          would at the counter.
        </p>
      </div>

      {QUESTION_ORDER.map((key, questionIndex) => {
        const { question, options } = CHOOSER_QUESTIONS[key] as {
          question: string;
          options: readonly { value: string; label: string }[];
        };
        const name = `${baseId}-${key}`;

        return (
          <fieldset key={key} className="min-w-0">
            <legend className="mb-s-3 text-subhead text-chrome">
              <span aria-hidden="true" className="mr-s-2 font-mono text-mono-label text-steel">
                {questionIndex + 1}/{QUESTION_ORDER.length}
              </span>
              {question}
            </legend>
            <div
              className={cn(
                "grid gap-s-2",
                key === "swap" ? "@lg:grid-cols-2" : "@lg:grid-cols-2 @4xl:grid-cols-3",
              )}
            >
              {options.map((option, optionIndex) => {
                const inputId = `${name}-${option.value}`;
                const checked = answers[key] === option.value;
                return (
                  <label
                    key={option.value}
                    htmlFor={inputId}
                    className={cn(
                      "flex min-h-s-7 cursor-pointer items-center gap-s-3 border px-s-4 py-s-2 motion-safe:transition-colors",
                      /* Rows are square and unclipped, so the ring can sit on the whole row. */
                      "has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-torch",
                      checked ? "border-steel bg-panel-2" : "border-edge bg-void hover:border-steel",
                    )}
                  >
                    {/* Square, not round — the brand has no radii. The filled
                        inner square is the checked mark, so it is a shape, not
                        just a colour. */}
                    <input
                      ref={questionIndex === 0 && optionIndex === 0 ? firstOptionRef : undefined}
                      id={inputId}
                      type="radio"
                      name={name}
                      value={option.value}
                      checked={checked}
                      onChange={() => choose(key, option.value)}
                      className="size-s-5 shrink-0 cursor-pointer appearance-none border border-steel bg-clip-content p-s-1 checked:border-chrome checked:bg-torch focus-visible:outline-hidden"
                    />
                    <span className="text-body text-chrome">{option.label}</span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        );
      })}

      <div aria-live="polite" aria-atomic="true">
        {recommendation && primary ? (
          <div className="flex flex-col gap-s-5 border border-edge bg-panel-2 p-s-5 chamfer-14">
            <div className="flex flex-col gap-s-2">
              <p className="font-mono text-mono-label text-steel uppercase">Our suggestion</p>
              <ResultHeading className="font-display text-heading text-chrome uppercase">
                {primary.label}
              </ResultHeading>
              <p className="text-body text-chrome">{primary.tagline}</p>
              <p className="text-small text-steel">On the car: {primary.season}</p>
            </div>

            <p className="max-w-[64ch] text-body text-steel">{recommendation.reason}</p>

            <FinderLink
              href={primary.href}
              variant={primaryAction ? "primary" : "secondary"}
              className="@xl:self-start"
            >
              <SeeTires pick={primary} />
            </FinderLink>

            {paired ? (
              <div className="flex flex-col gap-s-3 border-t border-edge pt-s-5">
                <p className="font-mono text-mono-label text-steel uppercase">The other set</p>
                <p className="text-body text-chrome">
                  <span className="font-semibold">{paired.label}</span>: {paired.tagline}.{" "}
                  <span className="text-steel">On the car: {paired.season}.</span>
                </p>
                <p className="max-w-[64ch] text-small text-steel">
                  Two sets means one is always off the car. We can keep it here for you, washed,
                  bagged and racked, and swap them over each season.
                </p>
                <div className="flex flex-col @xl:flex-row @xl:flex-wrap @xl:gap-x-s-6">
                  <FinderLink href={paired.href} variant="quiet">
                    <SeeTires pick={paired} />
                  </FinderLink>
                  <FinderLink href="/storage" variant="quiet">
                    How seasonal storage works
                  </FinderLink>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {answeredAny ? (
        <div>
          <Button variant="ghost" onClick={startAgain}>
            Start again
          </Button>
        </div>
      ) : null}
    </div>
  );
}
