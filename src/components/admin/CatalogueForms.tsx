"use client";

import { useActionState, useState } from "react";

import { Button } from "@/components/ui";
import { IDLE_ACTION_STATE, type ActionState } from "@/lib/admin/types";

import { AdminNotice } from "./AdminNotice";
import { CheckboxRow, FieldRow, MoneyInput, SelectInput, TextAreaInput, TextInput } from "./Field";

/**
 * The product page's editors: the listing (price, compare-at, listed,
 * featured), the enrichment (description and specification) and stock
 * movements.
 *
 * The server actions are handed in by the page (lib/admin/catalogue-actions.ts)
 * and each re-checks who may call it: the owner for the first two, owner or
 * staff for stock. In Kaissa mode the page does not render the price or stock
 * controls at all, and the actions refuse them anyway.
 */

type Action = (state: ActionState, formData: FormData) => Promise<ActionState>;

/** Integer cents to "189.99", by integer arithmetic: no float ever touches a price. */
function centsToDollars(cents: number | null): string {
  if (cents == null) return "";
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

export function CatalogueListingForm({
  productId,
  priceCents,
  compareAtCents,
  active,
  featured,
  priceEditable,
  action,
}: {
  productId: number;
  priceCents: number;
  compareAtCents: number | null;
  active: boolean;
  featured: boolean;
  /** False in Kaissa mode: the price is Kaissa's and the field is not rendered. */
  priceEditable: boolean;
  action: Action;
}) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);
  const [listed, setListed] = useState(active);
  const [shown, setShown] = useState(featured);

  return (
    <form action={formAction} className="flex flex-col gap-s-4">
      <input type="hidden" name="productId" value={productId} />
      {priceEditable && (
        <FieldRow label="Price" htmlFor={`price-${productId}`} hint="Before HST, per unit.">
          <MoneyInput id={`price-${productId}`} name="price" required defaultValue={centsToDollars(priceCents)} />
        </FieldRow>
      )}
      <FieldRow
        label="Compare at"
        htmlFor={`compare-${productId}`}
        hint="The struck-through “was” price. Higher than the price, or blank."
      >
        <MoneyInput id={`compare-${productId}`} name="compareAt" defaultValue={centsToDollars(compareAtCents)} />
      </FieldRow>
      <div className="flex flex-col gap-s-3">
        <CheckboxRow
          name="active"
          checked={listed}
          onChange={setListed}
          label="Listed on the storefront"
          hint="Off hides it from the shop and stops it being added to a cart."
        />
        <CheckboxRow name="featured" checked={shown} onChange={setShown} label="Featured" />
      </div>
      <div>
        <Button type="submit" variant="secondary" size="sm" loading={pending}>
          Save listing
        </Button>
      </div>
      <AdminNotice state={state} />
    </form>
  );
}

const TREAD_LABELS: Record<string, string> = {
  winter: "Winter",
  touring: "Touring",
  allterrain: "All-terrain",
};

export function CatalogueEnrichmentForm({
  productId,
  isTire,
  blurb,
  features,
  treadPattern,
  severeSnow,
  mudSnow,
  runFlat,
  utqgTreadwear,
  utqgTraction,
  utqgTemperature,
  warrantyKm,
  treadPatterns,
  action,
}: {
  productId: number;
  isTire: boolean;
  blurb: string | null;
  features: string[];
  treadPattern: string | null;
  severeSnow: boolean;
  mudSnow: boolean;
  runFlat: boolean;
  utqgTreadwear: number | null;
  utqgTraction: string | null;
  utqgTemperature: string | null;
  warrantyKm: number | null;
  treadPatterns: readonly string[];
  action: Action;
}) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);
  const [snow, setSnow] = useState(severeSnow);
  const [mud, setMud] = useState(mudSnow);
  const [flat, setFlat] = useState(runFlat);

  return (
    <form action={formAction} className="flex flex-col gap-s-4">
      <input type="hidden" name="productId" value={productId} />
      <FieldRow label="Description" htmlFor={`blurb-${productId}`} hint="One or two plain sentences. Up to 600 characters.">
        <TextAreaInput id={`blurb-${productId}`} name="blurb" rows={3} maxLength={600} defaultValue={blurb ?? ""} />
      </FieldRow>
      <FieldRow label="Features" htmlFor={`features-${productId}`} hint="One per line, up to eight.">
        <TextAreaInput
          id={`features-${productId}`}
          name="features"
          rows={4}
          defaultValue={features.join("\n")}
          placeholder={"Siped blocks for packed snow\nQuiet on dry highway"}
        />
      </FieldRow>

      {isTire && (
        <>
          <div className="grid gap-s-4 sm:grid-cols-2">
            <FieldRow label="Tread programme" htmlFor={`tread-${productId}`} hint="Drives the 3D tire on the product page.">
              <SelectInput id={`tread-${productId}`} name="treadPattern" defaultValue={treadPattern ?? ""}>
                <option value="">Not set</option>
                {treadPatterns.map((pattern) => (
                  <option key={pattern} value={pattern}>
                    {TREAD_LABELS[pattern] ?? pattern}
                  </option>
                ))}
              </SelectInput>
            </FieldRow>
            <FieldRow label="Treadwear warranty (km)" htmlFor={`warranty-${productId}`}>
              <TextInput
                id={`warranty-${productId}`}
                name="warrantyKm"
                inputMode="numeric"
                mono
                defaultValue={warrantyKm == null ? "" : String(warrantyKm)}
                placeholder="80000"
              />
            </FieldRow>
          </div>
          <div className="grid gap-s-4 sm:grid-cols-3">
            <FieldRow label="UTQG treadwear" htmlFor={`utqg-tw-${productId}`}>
              <TextInput
                id={`utqg-tw-${productId}`}
                name="utqgTreadwear"
                inputMode="numeric"
                mono
                defaultValue={utqgTreadwear == null ? "" : String(utqgTreadwear)}
                placeholder="600"
              />
            </FieldRow>
            <FieldRow label="Traction" htmlFor={`utqg-tr-${productId}`}>
              <SelectInput id={`utqg-tr-${productId}`} name="utqgTraction" defaultValue={utqgTraction ?? ""}>
                <option value="">—</option>
                {["AA", "A", "B", "C"].map((grade) => (
                  <option key={grade} value={grade}>
                    {grade}
                  </option>
                ))}
              </SelectInput>
            </FieldRow>
            <FieldRow label="Temperature" htmlFor={`utqg-te-${productId}`}>
              <SelectInput id={`utqg-te-${productId}`} name="utqgTemperature" defaultValue={utqgTemperature ?? ""}>
                <option value="">—</option>
                {["A", "B", "C"].map((grade) => (
                  <option key={grade} value={grade}>
                    {grade}
                  </option>
                ))}
              </SelectInput>
            </FieldRow>
          </div>
          <div className="flex flex-col gap-s-3">
            <CheckboxRow
              name="severeSnow"
              checked={snow}
              onChange={setSnow}
              label="3PMSF severe-snow rated"
              hint="Only if the sidewall carries the mountain-snowflake mark. Winter shoppers filter on it."
            />
            <CheckboxRow name="mudSnow" checked={mud} onChange={setMud} label="M+S marked" />
            <CheckboxRow name="runFlat" checked={flat} onChange={setFlat} label="Run-flat construction" />
          </div>
        </>
      )}

      <div>
        <Button type="submit" variant="secondary" size="sm" loading={pending}>
          Save description
        </Button>
      </div>
      <AdminNotice state={state} />
    </form>
  );
}

const MOVEMENT_CHOICES = [
  { value: "receive", label: "Received tires" },
  { value: "damage", label: "Damaged / written off" },
  { value: "count", label: "Counted the shelf" },
] as const;

/**
 * Record a stock movement. A count is of every tire in the building, reserved
 * ones included, and carries the in-the-building figure this page was
 * rendered with (`seen` = stock + reserved): the server takes the reserved
 * tires off before the count becomes sellable stock, and refuses the count if
 * anything moved in the meantime instead of silently undoing it.
 */
export function CatalogueStockForm({
  productId,
  stock,
  reserved,
  action,
}: {
  productId: number;
  /** Available to sell (products.stock). */
  stock: number;
  /** Off stock but still in the building for open orders. */
  reserved: number;
  action: Action;
}) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);
  const [reason, setReason] = useState<(typeof MOVEMENT_CHOICES)[number]["value"]>("receive");
  const inBuilding = stock + reserved;

  return (
    <form action={formAction} className="flex flex-col gap-s-4">
      <input type="hidden" name="productId" value={productId} />
      <input type="hidden" name="seen" value={inBuilding} />
      <FieldRow label="What happened" htmlFor={`reason-${productId}`}>
        <SelectInput
          id={`reason-${productId}`}
          name="reason"
          value={reason}
          onChange={(event) => setReason(event.currentTarget.value as typeof reason)}
        >
          {MOVEMENT_CHOICES.map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.label}
            </option>
          ))}
        </SelectInput>
      </FieldRow>
      {reason === "count" ? (
        <FieldRow
          label="Tires in the building"
          htmlFor={`counted-${productId}`}
          hint={
            reserved > 0
              ? `Count every one that has not left with a customer: the rack, sets set aside for orders, a set in a bay. The system expects ${inBuilding}: ${stock} to sell and ${reserved} set aside for open orders. The website sells what you count minus the ${reserved}.`
              : `Count every one that has not left with a customer: the rack and any set in a bay. The system expects ${inBuilding}; the difference is recorded.`
          }
        >
          <TextInput
            id={`counted-${productId}`}
            name="counted"
            inputMode="numeric"
            mono
            required
            placeholder={String(inBuilding)}
          />
        </FieldRow>
      ) : (
        <FieldRow label="How many tires" htmlFor={`qty-${productId}`} hint="Single tires: a set of four is 4.">
          <TextInput id={`qty-${productId}`} name="qty" inputMode="numeric" mono required placeholder="4" />
        </FieldRow>
      )}
      <FieldRow label="Reference" htmlFor={`ref-${productId}`} hint="Packing slip or PO number, if there is one.">
        <TextInput id={`ref-${productId}`} name="reference" mono maxLength={80} autoComplete="off" />
      </FieldRow>
      <FieldRow label="Note" htmlFor={`note-${productId}`}>
        <TextInput
          id={`note-${productId}`}
          name="note"
          maxLength={300}
          autoComplete="off"
          placeholder={reason === "damage" ? "Sidewall cut in the delivery" : ""}
        />
      </FieldRow>
      <div>
        <Button type="submit" variant="secondary" size="sm" loading={pending}>
          Record movement
        </Button>
      </div>
      <AdminNotice state={state} />
    </form>
  );
}
