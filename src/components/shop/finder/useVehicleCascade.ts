"use client";

/**
 * Year → make → model → trim, resolved entirely in the browser.
 *
 * Every vehicle form in the tire finder runs on this hook, so they all follow
 * one set of rules:
 *
 * - Each select offers only what exists under the choices above it, so nobody
 *   can build a car that is not in the fitment table.
 * - Changing a select clears the ones after it. It never moves focus: the
 *   shopper stays where they are and hears how many options the next select now
 *   has ("7 makes for 2019") through a polite status message.
 * - Nothing is disabled. A select whose parent is still empty says so in its
 *   own placeholder ("Choose a year first"), which a screen reader reads on
 *   focus. A disabled control is skipped by Tab and explains nothing.
 *
 * The whole table is under a hundred vehicles, so it ships with the page and
 * every step is instant. Only the final submit is a navigation.
 *
 * Marked "use client" because it is a hook: a server component importing the
 * finder barrel then gets a client reference instead of React state APIs it
 * cannot run.
 */

import { useMemo, useState } from "react";

import type { FitmentEntry, VehicleSelection } from "../fitment";

import { plural } from "./copy";
import type { Announcement } from "./FormMessage";

export type RequiredVehicleField = "year" | "make" | "model";
export type VehicleField = RequiredVehicleField | "trim";
export type VehicleValues = Record<VehicleField, string>;

export type VehicleCascade = VehicleValues & {
  years: number[];
  makes: string[];
  models: string[];
  /** Named trims only; a vehicle without one is covered by "All trims". */
  trims: string[];
  setYear: (value: string) => void;
  setMake: (value: string) => void;
  setModel: (value: string) => void;
  setTrim: (value: string) => void;
  /** Required selects still empty, in form order. */
  missing: RequiredVehicleField[];
  ready: boolean;
  /** The latest polite message. Render it with <Announcer />. */
  announcement: Announcement;
  announce: (text: string) => void;
};

const EMPTY: VehicleValues = { year: "", make: "", model: "", trim: "" };

const byName = (a: string, b: string) => a.localeCompare(b, "en-CA");

function distinct<T>(values: T[]): T[] {
  return [...new Set(values)];
}

export function yearsIn(tree: readonly FitmentEntry[]): number[] {
  return distinct(tree.map((entry) => entry.year)).sort((a, b) => b - a);
}

export function makesIn(tree: readonly FitmentEntry[], year: string): string[] {
  if (!year) return [];
  return distinct(
    tree.filter((entry) => String(entry.year) === year).map((entry) => entry.make),
  ).sort(byName);
}

export function modelsIn(tree: readonly FitmentEntry[], year: string, make: string): string[] {
  if (!year || !make) return [];
  return distinct(
    tree
      .filter((entry) => String(entry.year) === year && entry.make === make)
      .map((entry) => entry.model),
  ).sort(byName);
}

export function trimsIn(
  tree: readonly FitmentEntry[],
  year: string,
  make: string,
  model: string,
): string[] {
  if (!year || !make || !model) return [];
  return distinct(
    tree
      .filter(
        (entry) => String(entry.year) === year && entry.make === make && entry.model === model,
      )
      .map((entry) => entry.trim ?? ""),
  )
    .filter((trim) => trim !== "")
    .sort(byName);
}

/**
 * Keeps as much of a URL selection as really exists in the table, top down. A
 * select given a value it has no option for would show one thing and submit
 * another.
 */
function valuesFrom(
  tree: readonly FitmentEntry[],
  selection: VehicleSelection | null | undefined,
): VehicleValues {
  if (!selection || selection.year == null) return EMPTY;
  if (!tree.some((entry) => entry.year === selection.year)) return EMPTY;
  const year = String(selection.year);

  const make =
    selection.make && makesIn(tree, year).includes(selection.make) ? selection.make : "";
  if (!make) return { ...EMPTY, year };

  const model =
    selection.model && modelsIn(tree, year, make).includes(selection.model) ? selection.model : "";
  if (!model) return { ...EMPTY, year, make };

  const trim =
    selection.trim && trimsIn(tree, year, make, model).includes(selection.trim)
      ? selection.trim
      : "";
  return { year, make, model, trim };
}

function signature(selection: VehicleSelection | null | undefined): string {
  if (!selection) return "";
  return [selection.year ?? "", selection.make ?? "", selection.model ?? "", selection.trim ?? ""].join(
    "\n",
  );
}

export function useVehicleCascade(
  tree: FitmentEntry[],
  selection?: VehicleSelection | null,
): VehicleCascade {
  const [values, setValues] = useState<VehicleValues>(() => valuesFrom(tree, selection));
  const [announcement, setAnnouncement] = useState<Announcement>({ id: 0, text: "" });

  /* A soft navigation to another /fitment URL hands down a different vehicle
     without remounting. Adjusted during render rather than in an effect, so
     the previous car is never painted against the new URL. */
  const incoming = signature(selection);
  const [syncedWith, setSyncedWith] = useState(incoming);
  if (syncedWith !== incoming) {
    setSyncedWith(incoming);
    setValues(valuesFrom(tree, selection));
  }

  const years = useMemo(() => yearsIn(tree), [tree]);
  const makes = useMemo(() => makesIn(tree, values.year), [tree, values.year]);
  const models = useMemo(
    () => modelsIn(tree, values.year, values.make),
    [tree, values.year, values.make],
  );
  const trims = useMemo(
    () => trimsIn(tree, values.year, values.make, values.model),
    [tree, values.year, values.make, values.model],
  );

  const announce = (text: string) => {
    setAnnouncement((previous) => ({ id: previous.id + 1, text }));
  };

  const setYear = (year: string) => {
    setValues({ ...EMPTY, year });
    if (!year) {
      announce("Year cleared. Choose a year to see the makes.");
      return;
    }
    const count = makesIn(tree, year).length;
    announce(`${count} ${plural(count, "make")} for ${year}.`);
  };

  const setMake = (make: string) => {
    const { year } = values;
    setValues({ ...EMPTY, year, make });
    if (!make) {
      announce("Make cleared. Choose a make to see the models.");
      return;
    }
    const count = modelsIn(tree, year, make).length;
    announce(`${count} ${make} ${plural(count, "model")} for ${year}.`);
  };

  const setModel = (model: string) => {
    const { year, make } = values;
    setValues({ ...EMPTY, year, make, model });
    if (!model) {
      announce("Model cleared. Choose a model to see the trims.");
      return;
    }
    const count = trimsIn(tree, year, make, model).length;
    const vehicle = `${year} ${make} ${model}`;
    announce(
      count === 0
        ? `No trims to choose for the ${vehicle}. You can search now.`
        : `${count} ${plural(count, "trim")} for the ${vehicle}. Trim is optional.`,
    );
  };

  const setTrim = (trim: string) => {
    setValues({ ...values, trim });
  };

  const missing: RequiredVehicleField[] = [];
  if (!values.year) missing.push("year");
  if (!values.make) missing.push("make");
  if (!values.model) missing.push("model");

  return {
    ...values,
    years,
    makes,
    models,
    trims,
    setYear,
    setMake,
    setModel,
    setTrim,
    missing,
    ready: missing.length === 0,
    announcement,
    announce,
  };
}
