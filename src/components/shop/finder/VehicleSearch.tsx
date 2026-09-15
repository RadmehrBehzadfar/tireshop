"use client";

import { useId } from "react";

import { Button } from "@/components/ui";

import type { FitmentEntry, VehicleSelection } from "../fitment";

import { useVehicleForm, VehicleFields } from "./VehicleFields";

export type VehicleSearchProps = {
  tree: FitmentEntry[];
  selection?: VehicleSelection | null;
  /** Two columns of selects at most, and no intro line. */
  compact?: boolean;
  /** False renders the submit as a secondary button. */
  primaryAction?: boolean;
  idPrefix?: string;
};

/** The "By vehicle" tab: a GET form to /fitment that never disables its button. */
export function VehicleSearch({
  tree,
  selection,
  compact = false,
  primaryAction = true,
  idPrefix,
}: VehicleSearchProps) {
  const autoId = useId();
  const idBase = idPrefix ?? autoId;
  const form = useVehicleForm(tree, selection);

  return (
    <form
      method="get"
      action="/fitment"
      noValidate
      onSubmit={form.onSubmit}
      className="@container flex flex-col gap-s-4"
    >
      {compact ? null : (
        <p className="max-w-[60ch] text-body text-steel">
          Pick the car. We show only the sizes it left the factory on, and the tires we have in
          those sizes.
        </p>
      )}

      <VehicleFields
        form={form}
        idBase={idBase}
        gridClassName={compact ? "@lg:grid-cols-2" : "@lg:grid-cols-2 @4xl:grid-cols-4"}
      />

      <div>
        <Button
          type="submit"
          variant={primaryAction ? "primary" : "secondary"}
          className="w-full @lg:w-auto"
        >
          Show tires that fit
        </Button>
      </div>
    </form>
  );
}
