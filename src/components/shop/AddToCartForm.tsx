"use client";

import Link from "next/link";
import { useActionState, useId, useState } from "react";

import { addTireToCart } from "@/app/(shop)/actions";
import { Button, Rule } from "@/components/ui";
import { cn } from "@/lib/cn";
import { formatCents } from "@/lib/money";

import { FULFILMENT_CHOICES, type FulfilmentChoice } from "./fulfilment";
import { CheckRow } from "./Field";
import { IDLE } from "./form-state";
import { RECYCLING_FEE_NOTE } from "./KaissaNotice";

export type AddOn = {
  sku: string;
  name: string;
  detail: string;
  priceCents: number;
  unit: string;
  defaultChecked?: boolean;
};

/**
 * What the shop's system says about this SKU right now. Passed in from the
 * page, which made the call: a client component never talks to Kaissa.
 * `undefined` is demo mode; `null` means Kaissa did not answer.
 */
export type FormAvailability = {
  /** Hard rule 3: this alone decides whether Add to cart is live. */
  orderable: boolean;
  /** Null means no cap — a service, or a tire the shop can order in. */
  maxQty: number | null;
};

/** The hard ceiling on one cart line, whatever the shop system says. */
const LINE_CAP = 12;

/** Tires come off a car four at a time. The set is the default, not an upsell. */
const QUANTITIES = [1, 2, 4, 6] as const;

export function AddToCartForm({
  sku,
  priceCents,
  stock,
  addOns,
  availability,
}: {
  sku: string;
  priceCents: number;
  stock: number;
  addOns: AddOn[];
  availability?: FormAvailability | null;
}) {
  const kaissa = availability !== undefined;
  const unreachable = kaissa && availability === null;

  const maxQty = kaissa
    ? Math.min(availability?.maxQty ?? LINE_CAP, LINE_CAP)
    : Math.min(stock, LINE_CAP);
  const soldOut = kaissa ? !availability?.orderable || maxQty <= 0 : stock <= 0;

  const [state, formAction, pending] = useActionState(addTireToCart, IDLE);
  // A set of four is the default, but never a default the shop cannot fill.
  const [qty, setQty] = useState<number>(maxQty >= 4 ? 4 : Math.max(1, Math.min(maxQty, 4)));
  const [fulfilment, setFulfilment] = useState<FulfilmentChoice>("install");
  const groupId = useId();

  const buttonLabel = unreachable
    ? "Checking availability"
    : soldOut
      ? kaissa
        ? "Not available"
        : "Out of stock"
      : "Add to cart";

  return (
    <form action={formAction} className="flex flex-col gap-s-5">
      <input type="hidden" name="sku" value={sku} />
      <input type="hidden" name="qty" value={qty} />
      <input type="hidden" name="fulfilment" value={fulfilment} />

      <fieldset className="flex flex-col gap-s-3">
        <legend className="font-mono text-mono-label text-steel uppercase">How many</legend>
        <div className="flex flex-wrap gap-s-2">
          {QUANTITIES.map((value) => {
            const disabled = soldOut || value > maxQty;
            const active = qty === value;
            return (
              <button
                key={value}
                type="button"
                disabled={disabled}
                aria-pressed={active}
                onClick={() => setQty(value)}
                className={cn(
                  "min-w-[76px] border px-s-4 py-s-2 chamfer-8 font-display text-[13px] font-extrabold tracking-[0.06em] uppercase transition-colors",
                  active
                    ? "border-torch bg-torch text-void"
                    : disabled
                      ? "border-edge text-disabled-text"
                      : "border-edge bg-void text-steel hover:border-steel hover:text-chrome",
                )}
              >
                {value === 4 ? "Set of 4" : value}
              </button>
            );
          })}

          <span className="flex items-center gap-s-2">
            <label htmlFor={`${groupId}-qty`} className="sr-only">
              Another quantity
            </label>
            <span className="focus-within:outline-2 focus-within:outline-torch focus-within:outline-offset-2">
              <span className="flex h-[38px] w-[86px] items-center border border-edge bg-void chamfer-8 focus-within:border-steel">
                <input
                  id={`${groupId}-qty`}
                  type="number"
                  min={1}
                  max={maxQty || 1}
                  value={qty}
                  disabled={soldOut}
                  onChange={(event) => {
                    const next = Number.parseInt(event.target.value, 10);
                    if (Number.isFinite(next)) setQty(Math.max(1, Math.min(next, maxQty || 1)));
                  }}
                  className="w-full bg-transparent px-s-3 font-mono text-[14px] text-chrome outline-none"
                />
              </span>
            </span>
          </span>
        </div>

        <p className="font-mono text-[13px] leading-[20px] tracking-[0.01em] text-steel">
          {qty} × {formatCents(priceCents)} ={" "}
          <span className="text-chrome">{formatCents(priceCents * qty)}</span>{" "}
          <span className="text-[11px] tracking-[0.18em] uppercase">before tax</span>
        </p>
        <p className="font-mono text-[11px] leading-[16px] tracking-[0.18em] text-steel uppercase">
          {RECYCLING_FEE_NOTE}
        </p>
      </fieldset>

      <Rule />

      <fieldset className="flex flex-col gap-s-3">
        <legend className="font-mono text-mono-label text-steel uppercase">
          What we do with them
        </legend>
        <div className="grid gap-s-2">
          {FULFILMENT_CHOICES.map((choice) => {
            const active = fulfilment === choice.value;
            return (
              <button
                key={choice.value}
                type="button"
                aria-pressed={active}
                onClick={() => setFulfilment(choice.value)}
                className={cn(
                  "flex flex-col gap-s-1 border p-s-4 text-left transition-colors chamfer-8",
                  active
                    ? "border-torch bg-panel-2"
                    : "border-edge bg-void hover:border-steel hover:bg-panel-2",
                )}
              >
                <span
                  className={cn(
                    "font-display text-[13px] font-extrabold tracking-[0.06em] uppercase",
                    active ? "text-torch" : "text-chrome",
                  )}
                >
                  {choice.label}
                </span>
                <span className="text-small text-steel">{choice.note}</span>
              </button>
            );
          })}
        </div>
      </fieldset>

      {addOns.length > 0 ? (
        <>
          <Rule />
          <fieldset className="flex flex-col gap-s-3">
            <legend className="font-mono text-mono-label text-steel uppercase">
              Add while the wheel is off
            </legend>
            <p className="text-small text-steel">
              Only tick what you actually need. Nothing here is added for you, and we will tell you
              at the counter if it turns out you do not want it.
            </p>
            <div className="flex flex-col gap-s-2">
              {addOns.map((addOn) => (
                <CheckRow
                  key={addOn.sku}
                  id={`${groupId}-${addOn.sku}`}
                  name="addon"
                  value={addOn.sku}
                  defaultChecked={addOn.defaultChecked}
                  title={addOn.name}
                  detail={addOn.detail}
                  priceLabel={`${formatCents(addOn.priceCents)} ${addOn.unit}`}
                />
              ))}
            </div>
          </fieldset>
        </>
      ) : null}

      <Rule />

      <div className="flex flex-col gap-s-3">
        <Button type="submit" loading={pending} disabled={soldOut || unreachable}>
          {buttonLabel}
        </Button>

        {unreachable ? (
          <p className="text-small text-steel">
            We could not reach the shop&rsquo;s system, so we cannot promise this one yet. Reload in
            a minute, or call the shop and we will check the shelf by hand.
          </p>
        ) : null}

        {state.message ? (
          <p
            aria-live="polite"
            className={cn(
              "text-small",
              state.ok ? "text-confirm" : "text-torch",
            )}
          >
            {state.message}
            {state.ok ? (
              <>
                {" "}
                <Link href="/cart" className="text-chrome underline underline-offset-4 hover:text-torch">
                  Go to your cart
                </Link>
              </>
            ) : null}
          </p>
        ) : null}
      </div>
    </form>
  );
}

export default AddToCartForm;
