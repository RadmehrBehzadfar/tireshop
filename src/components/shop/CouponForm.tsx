"use client";

import { useActionState } from "react";

import { applyCoupon, removeCoupon } from "@/app/(shop)/actions";
import { Button } from "@/components/ui";

import { IDLE } from "./form-state";

export type CouponView = {
  code: string;
  /** The engine's own label when it applied, or its rejection reason. */
  detail: string;
  applied: boolean;
};

/**
 * Coupon entry. Whether a code is any good is the pricing engine's call — this
 * form only carries the answer back, rejection reason and all, rather than
 * guessing at the rules.
 */
export function CouponForm({ codes }: { codes: CouponView[] }) {
  const [state, formAction, pending] = useActionState(applyCoupon, IDLE);

  return (
    <div className="flex flex-col gap-s-3">
      <form action={formAction} className="flex flex-col gap-s-2">
        <label htmlFor="coupon-code" className="font-mono text-mono-label text-steel uppercase">
          Promo code
        </label>
        <div className="flex gap-s-2">
          <span className="flex-1 focus-within:outline-2 focus-within:outline-torch focus-within:outline-offset-2">
            <span className="flex h-[38px] w-full items-center border border-edge bg-void chamfer-8 focus-within:border-steel">
              <input
                id="coupon-code"
                name="code"
                type="text"
                autoComplete="off"
                spellCheck={false}
                placeholder="WELCOME25"
                maxLength={32}
                className="w-full bg-transparent px-s-3 font-mono text-[14px] tracking-[0.08em] text-chrome uppercase outline-none placeholder:text-steel placeholder:normal-case"
              />
            </span>
          </span>
          <Button type="submit" variant="secondary" size="sm" loading={pending}>
            Apply
          </Button>
        </div>
      </form>

      {state.message ? (
        <p
          aria-live="polite"
          className={`font-mono text-[12px] leading-[18px] tracking-[0.08em] uppercase ${
            state.ok ? "text-confirm" : "text-torch"
          }`}
        >
          {state.message}
        </p>
      ) : null}

      {codes.length > 0 ? (
        <ul className="flex flex-col gap-s-2">
          {codes.map((entry) => (
            <li
              key={entry.code}
              className="flex items-start justify-between gap-s-3 border border-edge bg-void px-s-3 py-s-2 chamfer-8"
            >
              <span className="min-w-0">
                <span
                  className={`block font-mono text-[13px] tracking-[0.08em] uppercase ${
                    entry.applied ? "text-confirm" : "text-steel"
                  }`}
                >
                  {entry.code}
                </span>
                <span className="block text-small text-steel">{entry.detail}</span>
              </span>
              <form action={removeCoupon}>
                <input type="hidden" name="code" value={entry.code} />
                <button
                  type="submit"
                  className="font-mono text-[12px] tracking-[0.08em] text-steel uppercase underline underline-offset-4 transition-colors hover:text-torch"
                >
                  Remove
                  <span className="sr-only"> code {entry.code}</span>
                </button>
              </form>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export default CouponForm;
