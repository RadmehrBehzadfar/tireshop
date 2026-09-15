"use client";

import { useActionState } from "react";

import { placeOrder } from "@/app/(shop)/actions";
import { Button, Rule } from "@/components/ui";

import { Field, Select, TextArea, TextInput } from "./Field";
import { IDLE } from "./form-state";
import type { SlotDay } from "./scheduling";
import type { StorageSeasonOption } from "./scheduling";

export type CheckoutDefaults = {
  name: string;
  email: string;
  phone: string;
  vehicleYear: string;
  vehicleMake: string;
  vehicleModel: string;
  vehicleTrim: string;
};

const APPOINTMENT_COPY: Record<string, { title: string; note: string }> = {
  install: {
    title: "When shall we fit them",
    note: "Four tires mounted, balanced and torqued. Book an hour; it is usually less.",
  },
  changeover: {
    title: "When shall we swap them",
    note: "Four wheels off, four on, pressures set to the door placard. About forty minutes.",
  },
  storage_dropoff: {
    title: "When are you dropping them off",
    note: "Twenty minutes to wash, measure, photograph and rack the set.",
  },
};

export function CheckoutForm({
  defaults,
  slots,
  appointmentType,
  storageSeasons,
  signedIn,
}: {
  defaults: CheckoutDefaults;
  slots: SlotDay[];
  /** Null when nothing in the basket needs the car in a bay. */
  appointmentType: "install" | "changeover" | "storage_dropoff" | null;
  /** Empty when there is no storage line in the basket. */
  storageSeasons: StorageSeasonOption[];
  signedIn: boolean;
}) {
  const [state, formAction, pending] = useActionState(placeOrder, IDLE);
  const errors = state.errors ?? {};
  const copy = appointmentType ? APPOINTMENT_COPY[appointmentType] : null;
  const noSlots = appointmentType != null && slots.length === 0;

  return (
    <form action={formAction} className="flex flex-col gap-s-6">
      <fieldset className="flex flex-col gap-s-4">
        <legend className="font-display text-heading text-chrome">Who we are calling</legend>

        <div className="grid gap-s-4 sm:grid-cols-2">
          <Field label="Name" htmlFor="name" required error={errors.name}>
            <TextInput
              id="name"
              name="name"
              autoComplete="name"
              required
              maxLength={80}
              defaultValue={defaults.name}
              invalid={Boolean(errors.name)}
              aria-describedby={errors.name ? "name-error" : undefined}
            />
          </Field>

          <Field label="Phone" htmlFor="phone" required error={errors.phone}>
            <TextInput
              id="phone"
              name="phone"
              type="tel"
              autoComplete="tel"
              required
              maxLength={30}
              placeholder="905-555-0100"
              defaultValue={defaults.phone}
              invalid={Boolean(errors.phone)}
              aria-describedby={errors.phone ? "phone-error" : undefined}
            />
          </Field>
        </div>

        <Field
          label="Email"
          htmlFor="email"
          required
          error={errors.email}
          hint="Your confirmation and the bay number go here."
        >
          <TextInput
            id="email"
            name="email"
            type="email"
            autoComplete="email"
            required
            maxLength={160}
            defaultValue={defaults.email}
            invalid={Boolean(errors.email)}
            aria-describedby={errors.email ? "email-error" : undefined}
          />
        </Field>
      </fieldset>

      <Rule />

      <fieldset className="flex flex-col gap-s-4">
        <legend className="font-display text-heading text-chrome">The vehicle</legend>
        <p className="max-w-[56ch] text-small text-steel">
          So the tech knows what is coming and can have the right torque spec and the right sockets
          out before you arrive.
        </p>

        <div className="grid gap-s-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label="Year" htmlFor="vehicleYear">
            <TextInput
              id="vehicleYear"
              name="vehicleYear"
              inputMode="numeric"
              maxLength={4}
              placeholder="2019"
              defaultValue={defaults.vehicleYear}
              className="font-mono"
            />
          </Field>
          <Field label="Make" htmlFor="vehicleMake">
            <TextInput
              id="vehicleMake"
              name="vehicleMake"
              maxLength={40}
              placeholder="Honda"
              defaultValue={defaults.vehicleMake}
            />
          </Field>
          <Field label="Model" htmlFor="vehicleModel">
            <TextInput
              id="vehicleModel"
              name="vehicleModel"
              maxLength={40}
              placeholder="CR-V"
              defaultValue={defaults.vehicleModel}
            />
          </Field>
          <Field label="Trim" htmlFor="vehicleTrim">
            <TextInput
              id="vehicleTrim"
              name="vehicleTrim"
              maxLength={40}
              placeholder="EX"
              defaultValue={defaults.vehicleTrim}
            />
          </Field>
        </div>
      </fieldset>

      {appointmentType && copy ? (
        <>
          <Rule />
          <fieldset className="flex flex-col gap-s-4">
            <legend className="font-display text-heading text-chrome">{copy.title}</legend>
            <p className="max-w-[56ch] text-small text-steel">{copy.note}</p>

            {noSlots ? (
              <p className="border-l-2 border-torch pl-s-4 text-body text-steel">
                Every bay is spoken for over the next two weeks. Place the order and we will call
                you with the first slot that opens up.
              </p>
            ) : (
              <Field
                label="Appointment"
                htmlFor="slot"
                required
                error={errors.slot}
                hint="Four bays. The slot is held the moment you place the order."
              >
                <Select
                  id="slot"
                  name="slot"
                  required
                  defaultValue=""
                  invalid={Boolean(errors.slot)}
                >
                  <option value="">Choose a time</option>
                  {slots.map((day) => (
                    <optgroup key={day.key} label={day.label}>
                      {day.slots.map((slot) => (
                        <option key={slot.startsAt} value={slot.startsAt}>
                          {slot.timeLabel}
                          {slot.free === 1 ? " — last bay" : ""}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </Select>
              </Field>
            )}
          </fieldset>
        </>
      ) : null}

      {storageSeasons.length > 0 ? (
        <>
          <Rule />
          <fieldset className="flex flex-col gap-s-4">
            <legend className="font-display text-heading text-chrome">Which season</legend>
            <Field
              label="Storage season"
              htmlFor="storageSeason"
              required
              error={errors.storageSeason}
              hint={
                signedIn
                  ? "Your bay number appears on your account as soon as the set is racked."
                  : "Sign in before ordering and the contract lands on your account. As a guest we assign the bay at the counter."
              }
            >
              <Select
                id="storageSeason"
                name="storageSeason"
                required
                defaultValue={storageSeasons[0]?.key ?? ""}
                invalid={Boolean(errors.storageSeason)}
              >
                {storageSeasons.map((season) => (
                  <option key={season.key} value={season.key}>
                    {season.label}
                  </option>
                ))}
              </Select>
            </Field>
          </fieldset>
        </>
      ) : null}

      <Rule />

      <Field
        label="Anything we should know"
        htmlFor="notes"
        hint="Locking nuts in the glovebox, a slow leak in the left rear, that sort of thing."
      >
        <TextArea id="notes" name="notes" maxLength={500} rows={3} />
      </Field>

      <div className="flex flex-col gap-s-3 border border-edge bg-panel-2 p-s-5 chamfer-14">
        <p className="font-mono text-mono-label text-torch uppercase">
          Demo checkout — no payment is processed
        </p>
        <p className="max-w-[60ch] text-small text-steel">
          This storefront is a demonstration. No card details are collected anywhere on this site
          and nothing is charged. Placing the order writes a real order and a real appointment so
          you can see the whole path end to end.
        </p>
        <p className="max-w-[60ch] text-small text-steel">
          Ontario&rsquo;s tire recycling fee is charged in store when you collect, so it is not in
          the total above. Everything else you owe is.
        </p>
      </div>

      {state.message && !state.ok ? (
        <p aria-live="assertive" className="border-l-2 border-torch pl-s-4 text-body text-torch">
          {state.message}
        </p>
      ) : null}

      <Button type="submit" loading={pending}>
        Place order
      </Button>
    </form>
  );
}

export default CheckoutForm;
