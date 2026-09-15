"use client";

import { useState, type FormEvent } from "react";
import { flushSync } from "react-dom";

import { cn } from "@/lib/cn";

import { Field, Select } from "../Field";
import type { FitmentEntry, VehicleSelection } from "../fitment";

import { listWords } from "./copy";
import { Announcer, FormError } from "./FormMessage";
import {
  useVehicleCascade,
  type RequiredVehicleField,
  type VehicleCascade,
} from "./useVehicleCascade";

export type VehicleForm = {
  cascade: VehicleCascade;
  /** A submit was stopped for an empty required select, and no select has changed since. */
  showError: boolean;
  /** Put on the <form>. Lets a complete GET through; otherwise explains and focuses. */
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
};

/**
 * The cascade plus the submit rule the finder and /fitment share: the button
 * is never disabled. Submitting with year, make or model still empty stops the
 * navigation, shows one plain sentence naming what is missing, and moves focus
 * to the first select that needs it — with the message already attached, so a
 * screen reader reads it as focus lands. Changing any select clears the
 * message; it comes back only if the next submit is still short.
 *
 * The selects are found through the form's own named controls (name="year",
 * "make", "model"), so no refs have to be threaded through props.
 */
export function useVehicleForm(
  tree: FitmentEntry[],
  selection?: VehicleSelection | null,
): VehicleForm {
  const cascade = useVehicleCascade(tree, selection);
  const [attempted, setAttempted] = useState(false);

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    // Complete: an ordinary GET to /fitment, with a URL the shop can send a customer.
    if (cascade.ready) return;

    event.preventDefault();
    const form = event.currentTarget;
    /* aria-invalid and aria-describedby have to be in the DOM before focus
       arrives, or the field is announced without its message. */
    flushSync(() => setAttempted(true));
    const first = form.elements.namedItem(cascade.missing[0]);
    if (first instanceof HTMLSelectElement) first.focus();
  };

  /* The error belongs to the submit that raised it. Without this, choosing a
     year — which rightly empties Make and Model — would mark both invalid
     again before anyone had tried to send them. */
  const clearingAttempt =
    (set: (value: string) => void) =>
    (value: string): void => {
      setAttempted(false);
      set(value);
    };

  return {
    cascade: {
      ...cascade,
      setYear: clearingAttempt(cascade.setYear),
      setMake: clearingAttempt(cascade.setMake),
      setModel: clearingAttempt(cascade.setModel),
      setTrim: clearingAttempt(cascade.setTrim),
    },
    showError: attempted && cascade.missing.length > 0,
    onSubmit,
  };
}

/** Placeholder text that says what has to happen first, instead of a disabled select. */
function waitingOn(cascade: VehicleCascade, field: "make" | "model" | "trim"): string | null {
  if (!cascade.year) return "Choose a year first";
  if (field === "make") return null;
  if (!cascade.make) return "Choose a make first";
  if (field === "model") return null;
  if (!cascade.model) return "Choose a model first";
  return null;
}

/**
 * The error line, the four labelled native selects and the status region.
 * Native selects on purpose: on a phone they open the platform picker, which is
 * the most usable and most accessible control there is.
 *
 * Must sit inside a <form> whose onSubmit is `form.onSubmit`.
 */
export function VehicleFields({
  form,
  idBase,
  gridClassName,
}: {
  form: VehicleForm;
  idBase: string;
  gridClassName?: string;
}) {
  const { cascade, showError } = form;
  const errorId = `${idBase}-vehicle-error`;
  const trimHintId = `${idBase}-trim-hint`;
  const ids = {
    year: `${idBase}-year`,
    make: `${idBase}-make`,
    model: `${idBase}-model`,
    trim: `${idBase}-trim`,
  };

  const invalid = (field: RequiredVehicleField) => showError && cascade.missing.includes(field);
  const errorProps = (field: RequiredVehicleField) =>
    invalid(field)
      ? { invalid: true, "aria-invalid": true as const, "aria-describedby": errorId }
      : { invalid: false };

  const makeWaiting = waitingOn(cascade, "make");
  const modelWaiting = waitingOn(cascade, "model");
  const trimWaiting = waitingOn(cascade, "trim");
  const trimHint = cascade.trims.length > 1;

  return (
    <>
      {showError ? (
        <FormError id={errorId}>
          Choose a {listWords(cascade.missing)} to see the tires that fit.
        </FormError>
      ) : null}

      <div className={cn("grid gap-s-4", gridClassName)}>
        <Field label="Year" htmlFor={ids.year}>
          <Select
            id={ids.year}
            name="year"
            value={cascade.year}
            onChange={(event) => cascade.setYear(event.target.value)}
            aria-required="true"
            {...errorProps("year")}
          >
            <option value="">Choose a year</option>
            {cascade.years.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </Select>
        </Field>

        <Field label="Make" htmlFor={ids.make}>
          <Select
            id={ids.make}
            name="make"
            value={cascade.make}
            onChange={(event) => cascade.setMake(event.target.value)}
            aria-required="true"
            {...errorProps("make")}
          >
            <option value="">{makeWaiting ?? "Choose a make"}</option>
            {cascade.makes.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </Select>
        </Field>

        <Field label="Model" htmlFor={ids.model}>
          <Select
            id={ids.model}
            name="model"
            value={cascade.model}
            onChange={(event) => cascade.setModel(event.target.value)}
            aria-required="true"
            {...errorProps("model")}
          >
            <option value="">{modelWaiting ?? "Choose a model"}</option>
            {cascade.models.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </Select>
        </Field>

        <Field
          label="Trim (optional)"
          htmlFor={ids.trim}
          hint={
            trimHint ? (
              <span id={trimHintId}>
                Trims can run different wheel sizes. Leave it on All trims if you are not sure.
              </span>
            ) : undefined
          }
        >
          <Select
            id={ids.trim}
            /* An empty trim is left out of the URL rather than sent as trim=. */
            name={cascade.trim ? "trim" : undefined}
            value={cascade.trim}
            onChange={(event) => cascade.setTrim(event.target.value)}
            aria-describedby={trimHint ? trimHintId : undefined}
          >
            <option value="">{trimWaiting ?? "All trims"}</option>
            {cascade.trims.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </Select>
        </Field>
      </div>

      <Announcer announcement={cascade.announcement} />
    </>
  );
}
