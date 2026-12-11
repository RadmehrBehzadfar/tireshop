"use client";

import { startTransition, useActionState, useEffect, useRef, useState, type FormEvent } from "react";

import { Button } from "@/components/ui";
import type { IntakeCustomer } from "@/lib/admin/order-reads";
import { EMPTY_PROMOTION_FORM_STATE, type PromotionFormState } from "@/lib/admin/types";
import { cn } from "@/lib/cn";
import { formatCents, formatCentsPlain } from "@/lib/money";

import { CheckboxRow, FieldRow, MoneyInput, SelectInput, TextAreaInput, TextInput } from "./Field";

type IntakeAction = (state: PromotionFormState, formData: FormData) => Promise<PromotionFormState>;
type FindCustomers = (query: string) => Promise<IntakeCustomer[]>;

export type IntakeSeason = { key: string; label: string; detail: string };

const FOCUS =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch";

/** Two choices as a pair of chamfered toggles; the chosen one carries the Torch hairline. */
function Choice<T extends string>({
  name,
  value,
  options,
  onChange,
}: {
  name: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (next: T) => void;
}) {
  return (
    <div className="flex flex-wrap gap-s-2" role="radiogroup">
      {options.map((option) => (
        <label
          key={option.value}
          className={cn(
            "chamfer-8 cursor-pointer border px-s-3 py-s-2 text-small focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-torch",
            value === option.value ? "border-torch bg-panel-2 text-chrome" : "border-edge bg-panel text-steel hover:border-steel",
          )}
        >
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={value === option.value}
            onChange={() => onChange(option.value)}
            className="sr-only"
          />
          {option.label}
        </label>
      ))}
    </div>
  );
}

function Block({ title, description, children }: { title: string; description?: string; children: React.ReactNode }) {
  return (
    <section className="chamfer-14 border border-edge bg-panel p-s-5">
      <h2 className="font-display text-subhead uppercase text-chrome">{title}</h2>
      {description != null && <p className="mt-s-1 text-small text-steel">{description}</p>}
      <div className="mt-s-4">{children}</div>
    </section>
  );
}

/**
 * Counter intake: a walk-in or phone customer leaves a set (P-029).
 *
 * Find the customer or add them, the car, what the set is and how worn, the
 * season, the shelf and the fee. Nothing is written until "Take it in"; the
 * server re-checks every field, and the shelf is the database's to refuse if
 * another counter took it a moment ago. On success the page moves to the new
 * contract, with the bay tag details on it.
 */
export function StorageIntakeForm({
  action,
  findCustomers,
  seasons,
  freeBays,
  reminderWording,
  standardFeeCents,
  canEditPrice,
}: {
  action: IntakeAction;
  findCustomers: FindCustomers;
  seasons: IntakeSeason[];
  freeBays: string[];
  /** The catalogue's standard season fee; the default, and the only fee staff can write. */
  standardFeeCents: number | null;
  /** The owner may write another fee. */
  canEditPrice: boolean;
  /** The swap-reminder wording, read to the customer and recorded as the evidence of what they chose. */
  reminderWording: string;
}) {
  const [state, formAction, pending] = useActionState(action, EMPTY_PROMOTION_FORM_STATE);
  const error = (key: string) => state.errors[key];

  const [customerMode, setCustomerMode] = useState<"existing" | "new">("existing");
  const [customer, setCustomer] = useState<IntakeCustomer | null>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<IntakeCustomer[]>([]);
  const [searching, setSearching] = useState(false);
  const [vehicleMode, setVehicleMode] = useState<"existing" | "new" | "none">("none");
  const [vehicleId, setVehicleId] = useState<string>("");
  const [tireCount, setTireCount] = useState("4");
  const [bay, setBay] = useState(freeBays[0] ?? "");
  const [reminders, setReminders] = useState(true);
  const [autoRenew, setAutoRenew] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ticket = useRef(0);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  function search(next: string) {
    setQuery(next);
    if (timer.current) clearTimeout(timer.current);
    const text = next.trim();
    if (text.length < 2) {
      ticket.current += 1;
      setResults([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    const mine = ++ticket.current;
    timer.current = setTimeout(() => {
      void (async () => {
        let found: IntakeCustomer[] = [];
        try {
          found = await findCustomers(text);
        } catch {
          found = [];
        }
        if (mine !== ticket.current) return;
        setResults(found);
        setSearching(false);
      })();
    }, 250);
  }

  function pick(next: IntakeCustomer | null) {
    setCustomer(next);
    setResults([]);
    setQuery("");
    const first = next?.vehicles[0];
    setVehicleMode(first ? "existing" : "none");
    setVehicleId(first ? String(first.id) : "");
  }

  function switchCustomerMode(next: "existing" | "new") {
    setCustomerMode(next);
    if (next === "new") {
      setCustomer(null);
      setVehicleMode("new");
    } else {
      setVehicleMode(customer?.vehicles.length ? "existing" : "none");
    }
  }

  const vehicles = customerMode === "existing" ? (customer?.vehicles ?? []) : [];

  /* Submitted by hand rather than through `action`, so a refused form keeps
     everything the counter typed: React resets an action form's fields when
     the action returns, errors or not. */
  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    startTransition(() => formAction(formData));
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-s-5">
      <input type="hidden" name="customerMode" value={customerMode} />
      <input type="hidden" name="vehicleMode" value={vehicleMode} />
      {customer != null && customerMode === "existing" && <input type="hidden" name="customerId" value={customer.id} />}

      <Block title="Who" description="Find them by name, email or phone, or add them as a new customer.">
        <Choice
          name="customerModeChoice"
          value={customerMode}
          onChange={switchCustomerMode}
          options={[
            { value: "existing", label: "Existing customer" },
            { value: "new", label: "New customer" },
          ]}
        />

        {customerMode === "existing" ? (
          <div className="mt-s-4 flex flex-col gap-s-3">
            {customer != null ? (
              <div className="chamfer-8 flex items-start justify-between gap-s-3 border border-edge bg-panel-2 px-s-4 py-s-3">
                <span className="min-w-0">
                  <span className="block text-body text-chrome">{customer.name}</span>
                  <span className="mt-s-1 block font-mono text-[11px] text-steel">
                    {[customer.phone, customer.email ?? "no email on file"].filter(Boolean).join(" · ")}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => pick(null)}
                  className={cn("shrink-0 font-mono text-[11px] uppercase tracking-[0.12em] text-steel hover:text-torch", FOCUS)}
                >
                  Change
                </button>
              </div>
            ) : (
              <FieldRow label="Find the customer" htmlFor="intake-search" error={error("customerId")}>
                <TextInput
                  id="intake-search"
                  type="search"
                  autoComplete="off"
                  value={query}
                  onChange={(event) => search(event.currentTarget.value)}
                  placeholder="Name, email or phone"
                />
              </FieldRow>
            )}

            {customer == null && query.trim().length >= 2 && (
              <ul className="chamfer-8 border border-edge bg-panel-2">
                {searching && results.length === 0 && <li className="px-s-3 py-s-2 text-small text-steel">Searching…</li>}
                {!searching && results.length === 0 && (
                  <li className="px-s-3 py-s-2 text-small text-steel">
                    No open account matches. Add them as a new customer instead.
                  </li>
                )}
                {results.map((result) => (
                  <li key={result.id} className="border-b border-edge last:border-b-0">
                    <button
                      type="button"
                      onClick={() => pick(result)}
                      className={cn("flex w-full flex-col px-s-3 py-s-2 text-left hover:bg-panel", FOCUS)}
                    >
                      <span className="text-small text-chrome">{result.name}</span>
                      <span className="font-mono text-[11px] text-steel">
                        {[result.phone, result.email].filter(Boolean).join(" · ") || "no contact on file"} ·{" "}
                        {result.vehicles.length} {result.vehicles.length === 1 ? "vehicle" : "vehicles"}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <div className="mt-s-4 grid gap-s-4 sm:grid-cols-3">
            <FieldRow label="Name" htmlFor="intake-name" error={error("newName")}>
              <TextInput id="intake-name" name="newName" maxLength={120} autoComplete="off" />
            </FieldRow>
            <FieldRow label="Email" htmlFor="intake-email" error={error("newEmail")} hint="For the swap reminder.">
              <TextInput id="intake-email" name="newEmail" type="email" maxLength={254} autoComplete="off" />
            </FieldRow>
            <FieldRow label="Phone" htmlFor="intake-phone" error={error("newPhone")}>
              <TextInput id="intake-phone" name="newPhone" type="tel" maxLength={40} mono autoComplete="off" />
            </FieldRow>
            <div className="sm:col-span-3">
              <CheckboxRow
                name="reminders"
                checked={reminders}
                onChange={setReminders}
                label="They want the swap reminder by email"
                hint={`Read this to them: “${reminderWording}” Their answer is recorded with your name.`}
              />
            </div>
          </div>
        )}
      </Block>

      <Block title="The car">
        <Choice
          name="vehicleModeChoice"
          value={vehicleMode}
          onChange={setVehicleMode}
          options={[
            ...(vehicles.length > 0 ? [{ value: "existing" as const, label: "One of theirs" }] : []),
            { value: "new" as const, label: "Add a vehicle" },
            { value: "none" as const, label: "Not recorded" },
          ]}
        />
        {vehicleMode === "existing" && (
          <FieldRow label="Vehicle" htmlFor="intake-vehicle" error={error("vehicleId")} className="mt-s-4">
            <SelectInput
              id="intake-vehicle"
              name="vehicleId"
              value={vehicleId}
              onChange={(event) => setVehicleId(event.currentTarget.value)}
            >
              {vehicles.map((vehicle) => (
                <option key={vehicle.id} value={vehicle.id}>
                  {vehicle.label}
                  {vehicle.plate != null ? ` · ${vehicle.plate}` : ""}
                  {vehicle.sizeCode != null ? ` · ${vehicle.sizeCode}` : ""}
                </option>
              ))}
            </SelectInput>
          </FieldRow>
        )}
        {vehicleMode === "new" && (
          <div className="mt-s-4 grid gap-s-4 sm:grid-cols-4">
            <FieldRow label="Year" htmlFor="intake-year" error={error("vehicleYear")}>
              <TextInput id="intake-year" name="vehicleYear" inputMode="numeric" maxLength={4} mono placeholder="2021" />
            </FieldRow>
            <FieldRow label="Make" htmlFor="intake-make" error={error("vehicleMake")}>
              <TextInput id="intake-make" name="vehicleMake" maxLength={40} />
            </FieldRow>
            <FieldRow label="Model" htmlFor="intake-model" error={error("vehicleModel")}>
              <TextInput id="intake-model" name="vehicleModel" maxLength={40} />
            </FieldRow>
            <FieldRow label="Plate" htmlFor="intake-plate">
              <TextInput id="intake-plate" name="vehiclePlate" maxLength={12} mono />
            </FieldRow>
          </div>
        )}
      </Block>

      <Block title="The set" description="What goes on the rack, as the tech found it.">
        <div className="grid gap-s-4 sm:grid-cols-[minmax(0,110px)_minmax(0,180px)_minmax(0,1fr)]">
          <FieldRow label="Tires" htmlFor="intake-count" error={error("tireCount")}>
            <TextInput
              id="intake-count"
              name="tireCount"
              type="number"
              min="1"
              max="8"
              mono
              value={tireCount}
              onChange={(event) => setTireCount(event.currentTarget.value)}
            />
          </FieldRow>
          <FieldRow label="Size" htmlFor="intake-size" error={error("sizeCode")}>
            <TextInput id="intake-size" name="sizeCode" maxLength={24} mono placeholder="225/65R17" />
          </FieldRow>
          <FieldRow label="Description" htmlFor="intake-description" hint="What the tag says: brand-free, e.g. winter set on steel wheels.">
            <TextInput id="intake-description" name="tireDescription" maxLength={160} placeholder="Winter set on steel wheels" />
          </FieldRow>
        </div>
        <FieldRow
          label="Tread depths (32nds)"
          htmlFor="intake-tread"
          error={error("treadDepths")}
          hint={`One reading per tire, front left first: ${Number(tireCount) > 0 ? tireCount : 4} readings, e.g. 9, 9, 8.5, 8.`}
          className="mt-s-4"
        >
          <TextInput id="intake-tread" name="treadDepths" maxLength={120} mono placeholder="9, 9, 8.5, 8" />
        </FieldRow>
      </Block>

      <Block title="Where and when">
        <div className="grid gap-s-4 sm:grid-cols-2">
          <FieldRow label="Season" htmlFor="intake-season" error={error("season")}>
            <SelectInput id="intake-season" name="season" defaultValue={seasons[0]?.key ?? ""}>
              {seasons.map((season) => (
                <option key={season.key} value={season.key}>
                  {season.label}
                </option>
              ))}
            </SelectInput>
          </FieldRow>
          <FieldRow label="The set is" htmlFor="intake-status">
            <SelectInput id="intake-status" name="status" defaultValue="active">
              <option value="active">Here now — racked today</option>
              <option value="awaiting_dropoff">Coming in later — hold the shelf</option>
            </SelectInput>
          </FieldRow>
          <FieldRow label="Rack" htmlFor="intake-bay" error={error("bay")} hint="Block · rack · shelf. The next free shelves are listed.">
            <TextInput
              id="intake-bay"
              name="bay"
              maxLength={12}
              mono
              value={bay}
              onChange={(event) => setBay(event.currentTarget.value.toUpperCase())}
              placeholder="B-14-03"
            />
            {freeBays.length > 0 && (
              <span className="mt-s-2 flex flex-wrap gap-s-2">
                {freeBays.map((free) => (
                  <button
                    key={free}
                    type="button"
                    onClick={() => setBay(free)}
                    className={cn(
                      "chamfer-8 border px-s-2 py-[2px] font-mono text-[11px]",
                      bay === free ? "border-torch text-chrome" : "border-edge text-steel hover:border-steel",
                      FOCUS,
                    )}
                  >
                    {free}
                  </button>
                ))}
              </span>
            )}
          </FieldRow>
          <FieldRow
            label="Season fee"
            htmlFor="intake-price"
            error={error("price")}
            hint={
              standardFeeCents == null
                ? "No standard fee in the catalogue: the owner sets it."
                : canEditPrice
                  ? `Before HST. The standard fee is ${formatCents(standardFeeCents)}.`
                  : `The standard fee, before HST. Only the owner can set another.`
            }
          >
            <MoneyInput
              id="intake-price"
              name="price"
              required={canEditPrice}
              readOnly={!canEditPrice}
              defaultValue={standardFeeCents == null ? "" : formatCentsPlain(standardFeeCents)}
              placeholder="120.00"
            />
          </FieldRow>
        </div>
        <div className="mt-s-4 flex flex-col gap-s-4">
          <CheckboxRow
            name="autoRenew"
            checked={autoRenew}
            onChange={setAutoRenew}
            label="Renews itself next season"
            hint="Shown on the rack so the counter knows the shelf is spoken for."
          />
          <FieldRow label="Notes" htmlFor="intake-notes" hint="Damage, lug-nut key in the bag, wheel locks. Internal: not shown on the customer's pages. A customer who downloads their data or asks for it will see it.">
            <TextAreaInput id="intake-notes" name="notes" rows={2} maxLength={500} />
          </FieldRow>
        </div>
      </Block>

      <div className="flex flex-wrap items-center gap-s-3">
        <Button type="submit" loading={pending}>
          Take it in
        </Button>
        {state.message != null && (
          <p role="status" className={cn("text-small", state.ok ? "text-confirm" : "text-torch")}>
            {state.message}
          </p>
        )}
      </div>
    </form>
  );
}
