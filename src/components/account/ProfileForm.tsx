"use client";

import Link from "next/link";
import { useActionState, useState } from "react";

import { Field } from "@/components/auth/Field";
import { EMPTY_AUTH_STATE } from "@/components/auth/form-state";
import { FormAlert } from "@/components/auth/FormAlert";
import { SHOP_IDENTITY_LINE } from "@/components/shop/shop-info";
import { Button } from "@/components/ui";
import { updateProfileAction } from "@/lib/auth/account-actions";

export type ProfileValues = {
  name: string;
  email: string;
  phone: string;
  city: string;
  marketingOptIn: boolean;
};

/**
 * The words beside the reminder box, byte for byte the start of
 * SERVICE_REMINDER_WORDING_V1 (src/lib/compliance/consent.ts), which the
 * action records with every change; the identity line under the box is the
 * rest of it. The sign-up form shows the same sentence. A test holds all
 * three together.
 */
const REMINDER_CONSENT_WORDING =
  "Email me the changeover reminder for tires I store with the shop: one message before winter and one in spring. " +
  "Nothing else. I can turn it off at any time from the link in the email or from my account.";

/**
 * Name, phone, city and contact preference.
 *
 * The email address is shown but not editable. Changing the address on an
 * account is a security event — it is the address a reset link goes to — and
 * doing it properly means proving the new mailbox before the change takes
 * effect. Until that exists, the shop changes it by hand, which is also a
 * natural moment to check the request is genuine.
 */
export function ProfileForm({ initial }: { initial: ProfileValues }) {
  const [state, formAction, pending] = useActionState(updateProfileAction, EMPTY_AUTH_STATE);

  const [name, setName] = useState(initial.name);
  const [phone, setPhone] = useState(initial.phone);
  const [city, setCity] = useState(initial.city);
  const [marketing, setMarketing] = useState(initial.marketingOptIn);

  return (
    <form action={formAction} className="flex max-w-[520px] flex-col gap-s-5" noValidate>
      {state.formError && <FormAlert title="Cannot save">{state.formError}</FormAlert>}
      {state.notice && (
        <FormAlert tone="notice" title="Saved">
          {state.notice}
        </FormAlert>
      )}

      <Field
        label="Name"
        name="name"
        autoComplete="name"
        required
        value={name}
        onChange={(event) => setName(event.target.value)}
        errors={state.fieldErrors.name}
      />

      <div className="flex flex-col gap-s-2">
        <span className="font-mono text-mono-label uppercase text-steel">Email</span>
        <p className="border border-edge bg-panel-2 px-s-4 py-s-3 font-mono text-[13px] leading-[18px] text-steel chamfer-8">
          {initial.email}
        </p>
        <p className="text-[12px] leading-[16px] text-steel">
          Changing this is how somebody takes an account, so we do it by hand. Ring the
          shop and they will change it while you are on the phone.
        </p>
      </div>

      <Field
        label="Phone"
        name="phone"
        type="tel"
        autoComplete="tel"
        value={phone}
        onChange={(event) => setPhone(event.target.value)}
        errors={state.fieldErrors.phone}
        hint="How the shop reaches you when your tires are ready."
      />

      <Field
        label="City"
        name="city"
        autoComplete="address-level2"
        value={city}
        onChange={(event) => setCity(event.target.value)}
        errors={state.fieldErrors.city}
      />

      <div className="flex flex-col gap-s-2">
        <label className="flex cursor-pointer items-start gap-s-3 border border-edge bg-panel p-s-4 chamfer-8 hover:border-steel">
          <input
            type="checkbox"
            name="marketingOptIn"
            checked={marketing}
            onChange={(event) => setMarketing(event.target.checked)}
            aria-describedby="profile-consent-identity"
            className="mt-[3px] h-[16px] w-[16px] shrink-0 accent-torch"
          />
          <span className="flex flex-col gap-s-1">
            <span className="text-small text-chrome">The changeover reminder</span>
            <span className="text-[12px] leading-[16px] text-steel">{REMINDER_CONSENT_WORDING}</span>
          </span>
        </label>
        {/* Who is asking, and the privacy policy, at the point of collection. */}
        <p id="profile-consent-identity" className="text-[12px] leading-[16px] text-steel">
          Asked by {SHOP_IDENTITY_LINE} What we keep and why:{" "}
          <Link
            href="/privacy"
            className="text-chrome underline decoration-edge underline-offset-4 hover:decoration-torch"
          >
            privacy policy
          </Link>
          .
        </p>
      </div>

      <Button type="submit" loading={pending} className="self-start">
        Save
      </Button>
    </form>
  );
}
