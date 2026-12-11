"use client";

import Link from "next/link";
import { useActionState } from "react";

import { placeOrder } from "@/app/(shop)/actions";
import { Button, Rule } from "@/components/ui";
import { ECO_FEE_CENTS_PER_TIRE, formatCents } from "@/lib/money";

import { Field, Select, TextArea, TextInput } from "./Field";
import { IDLE } from "./form-state";
import type { SlotDay } from "./scheduling";
import type { StorageSeasonOption } from "./scheduling";
import { ADDRESS_LINES, SHOP } from "./shop-info";

/**
 * What the customer is agreeing to pay, worked out on the server from the
 * priced cart. Shown above Place order because the Consumer Protection Act
 * wants the total payable — including what is collected at the counter —
 * before the agreement, not after it (O. Reg. 17/05 s.32; P-023).
 */
export type CheckoutCharges = {
  /** True when nothing is taken online: the order is a reservation paid at the counter. */
  payInStore: boolean;
  /** The order total: what is charged online, or paid at the counter in pay-in-store mode. */
  orderTotalCents: number;
  tireCount: number;
  /** Ontario recycling fee plus its HST, always collected in store. */
  inStoreFeesCents: number;
  /** orderTotalCents + inStoreFeesCents. */
  totalWithFeesCents: number;
};

/** What the form carries back so placeOrder can tell whether the order changed under the customer (P-040). */
export type CheckoutSeen = {
  fingerprint: string;
  totalCents: number;
};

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
  charges,
  seen,
  termsVersion,
  pickup,
}: {
  defaults: CheckoutDefaults;
  slots: SlotDay[];
  /** Null when nothing in the basket needs the car in a bay. */
  appointmentType: "install" | "changeover" | "storage_dropoff" | null;
  /** Empty when there is no storage line in the basket. */
  storageSeasons: StorageSeasonOption[];
  signedIn: boolean;
  charges: CheckoutCharges;
  seen: CheckoutSeen;
  /** The terms-of-sale version the order will record. */
  termsVersion: string;
  /** Collected loose at the counter: no bay, so the customer is told when to expect the call. */
  pickup: boolean;
}) {
  const [state, formAction, pending] = useActionState(placeOrder, IDLE);
  const errors = state.errors ?? {};
  const copy = appointmentType ? APPOINTMENT_COPY[appointmentType] : null;
  const noSlots = appointmentType != null && slots.length === 0;
  const storage = storageSeasons.length > 0;

  return (
    <form action={formAction} className="flex flex-col gap-s-6">
      <input type="hidden" name="fingerprint" value={seen.fingerprint} />
      <input type="hidden" name="seenTotalCents" value={seen.totalCents} />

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

      <section aria-labelledby="checkout-payment" className="flex flex-col gap-s-3 border border-edge bg-panel-2 p-s-5 chamfer-14">
        <h2 id="checkout-payment" className="font-mono text-mono-label text-steel uppercase">
          {charges.payInStore ? "Pay in store" : "Payment"}
        </h2>
        {charges.payInStore ? (
          <p className="max-w-[60ch] text-small text-steel">
            Pay at the counter when you come in. Nothing is charged online and no card details are
            asked for anywhere on this site. Placing the order reserves
            {charges.tireCount > 0 ? " the tires" : " the work"}
            {appointmentType ? " and holds the bay" : ""}.
          </p>
        ) : (
          <p className="max-w-[60ch] text-small text-steel">
            Your card is held for the order total when you place it and charged once the shop
            confirms the order. If it does not go ahead, the hold is released.
          </p>
        )}
        <dl className="flex flex-col divide-y divide-edge">
          <div className="flex items-baseline justify-between gap-s-4 py-s-2">
            <dt className="text-small text-steel">Charged today</dt>
            <dd className="font-mono text-mono-spec text-chrome tabular-nums">
              {formatCents(charges.payInStore ? 0 : charges.orderTotalCents)}
            </dd>
          </div>
          {charges.payInStore ? (
            <div className="flex items-baseline justify-between gap-s-4 py-s-2">
              <dt className="text-small text-steel">Order total, paid at the counter</dt>
              <dd className="font-mono text-mono-spec text-chrome tabular-nums">
                {formatCents(charges.orderTotalCents)}
              </dd>
            </div>
          ) : null}
          {charges.tireCount > 0 ? (
            <div className="flex items-baseline justify-between gap-s-4 py-s-2">
              <dt className="text-small text-steel">
                Ontario recycling fee, in store{" "}
                <span className="font-mono text-chrome">
                  {charges.tireCount} × {formatCents(ECO_FEE_CENTS_PER_TIRE)}
                </span>{" "}
                + HST
              </dt>
              <dd className="font-mono text-mono-spec text-chrome tabular-nums">
                {formatCents(charges.inStoreFeesCents)}
              </dd>
            </div>
          ) : null}
          <div className="flex items-baseline justify-between gap-s-4 py-s-2">
            <dt className="text-small text-chrome">Total including in-store fees</dt>
            <dd className="font-mono text-mono-spec font-medium text-chrome tabular-nums">
              {formatCents(charges.totalWithFeesCents)}
            </dd>
          </div>
        </dl>
      </section>

      <section aria-labelledby="checkout-seller" className="flex flex-col gap-s-3">
        <h2 id="checkout-seller" className="font-mono text-mono-label text-steel uppercase">
          Who you are buying from
        </h2>
        <div className="grid gap-s-4 sm:grid-cols-2">
          <address className="flex flex-col gap-s-1 text-small text-steel not-italic">
            <span className="text-chrome">{SHOP.legalName}</span>
            {ADDRESS_LINES.map((line) => (
              <span key={line}>{line}</span>
            ))}
            <a href={SHOP.phoneHref} className="font-mono text-chrome hover:text-torch">
              {SHOP.phone}
            </a>
            <a href={`mailto:${SHOP.email}`} className="font-mono text-chrome hover:text-torch">
              {SHOP.email}
            </a>
            {SHOP.hstNumber ? (
              <span>
                HST registration <span className="font-mono text-chrome">{SHOP.hstNumber}</span>
              </span>
            ) : null}
          </address>
          <div className="flex flex-col gap-s-2 text-small text-steel">
            <p>
              <span className="text-chrome">Changing your mind.</span> Call or email before your
              {appointmentType ? " appointment" : " collection"} and we cancel the order.
              {charges.payInStore
                ? " Nothing is charged online, so cancelling costs you nothing."
                : " Any hold on your card is released, and money taken is refunded to the same card."}
              {signedIn ? " You can also cancel it from your account until the work starts." : ""}
            </p>
            {pickup ? (
              <p>
                <span className="text-chrome">Collecting.</span> We call or text when the order is
                ready at the counter, and hold it for you there.
              </p>
            ) : null}
            <p>The full cancellation, return and refund policy is in the terms of sale below.</p>
          </div>
        </div>
      </section>

      <div className="flex flex-col gap-s-3">
        <p className="text-small text-steel">
          Read before you order:{" "}
          <Link
            href="/terms"
            target="_blank"
            rel="noopener"
            className="text-chrome underline underline-offset-4 hover:text-torch"
          >
            Terms of sale
          </Link>
          {storage ? (
            <>
              {" · "}
              <Link
                href="/storage-terms"
                target="_blank"
                rel="noopener"
                className="text-chrome underline underline-offset-4 hover:text-torch"
              >
                Storage terms
              </Link>
            </>
          ) : null}
          {" · "}
          <Link
            href="/privacy"
            target="_blank"
            rel="noopener"
            className="text-chrome underline underline-offset-4 hover:text-torch"
          >
            Privacy policy
          </Link>
        </p>

        <label
          htmlFor="terms"
          className={`flex cursor-pointer items-start gap-s-3 border bg-panel px-s-4 py-s-3 transition-colors hover:bg-panel-2 ${
            errors.terms ? "border-torch" : "border-edge"
          }`}
        >
          <input
            id="terms"
            name="terms"
            value="accepted"
            type="checkbox"
            required
            aria-invalid={Boolean(errors.terms)}
            aria-describedby={errors.terms ? "terms-error" : undefined}
            className="mt-[3px] h-[16px] w-[16px] shrink-0 appearance-none border border-steel bg-void checked:border-torch checked:bg-torch focus-visible:outline-2 focus-visible:outline-torch focus-visible:outline-offset-2"
          />
          <span className="min-w-0 flex-1 text-body text-chrome">
            I agree to the terms of sale
            {storage ? " and the storage terms" : ""}.
            <span className="mt-s-1 block font-mono text-[11px] leading-[16px] tracking-[0.08em] text-steel uppercase">
              Terms version {termsVersion}
            </span>
          </span>
        </label>
        {errors.terms ? (
          <p id="terms-error" className="font-mono text-[11px] leading-[16px] tracking-[0.08em] text-torch uppercase">
            {errors.terms}
          </p>
        ) : null}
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
