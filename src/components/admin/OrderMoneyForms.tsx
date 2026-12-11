"use client";

import { startTransition, useActionState, useState, type FormEvent } from "react";

import { Button } from "@/components/ui";
import { IDLE_ACTION_STATE, type ActionState } from "@/lib/admin/types";
import { formatCents, formatCentsPlain } from "@/lib/money";

import { CheckboxRow, FieldRow, FormNotice, MoneyInput, TextAreaInput, TextInput } from "./Field";

type Action = (state: ActionState, formData: FormData) => Promise<ActionState>;

/**
 * Submit by hand rather than through `action`, so a refused refund or cancel
 * keeps the amount and reason that were typed: React resets an action form's
 * fields when the action returns, whether it succeeded or not.
 */
function keepFieldsOnSubmit(dispatch: (formData: FormData) => void) {
  return (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    startTransition(() => dispatch(formData));
  };
}

export type OrderRestockLine = {
  lineId: number;
  sku: string;
  name: string;
  qty: number;
  /** What the ledger says can still go back on the shelf from this order. */
  restockable: number;
};

/**
 * The order page's money forms: mark paid at the counter, refund, cancel.
 *
 * The page renders these only for a caller who may use them, and the server
 * actions check again — the owner for anything that moves money. All three
 * buttons are secondary: the page's one primary is the work move.
 *
 * Restocking is asked line by line and says plainly what it means: a tire
 * goes back on sale. The server caps it at what the ledger shows left the
 * shelf for this order, so a wrong answer can never mint stock, but only the
 * person at the counter knows whether a tire was ever fitted.
 */

/* ────────────────────────────────────────────────────────── mark paid ──*/

export function OrderMarkPaidForm({
  action,
  orderId,
  collection,
}: {
  action: Action;
  orderId: number;
  /** counterCollection(): the order total, and the recycling fee and its HST when the order did not charge them. */
  collection: { orderTotalCents: number; feeCents: number; feeTaxCents: number; collectCents: number };
}) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);
  const [confirmed, setConfirmed] = useState(false);
  const { orderTotalCents, feeCents, feeTaxCents, collectCents } = collection;

  return (
    <form action={formAction} className="flex flex-col gap-s-3">
      <input type="hidden" name="orderId" value={orderId} />
      {/* The order total as shown: the payment row. The server refuses it if the total moved since. */}
      <input type="hidden" name="amountCents" value={orderTotalCents} />
      <div className="flex flex-wrap items-baseline justify-between gap-s-3 border-l-2 border-torch bg-panel-2 py-s-2 pl-s-3 pr-s-3">
        <span className="text-small text-chrome">Take at the counter</span>
        <span className="font-mono text-subhead text-torch">{formatCents(collectCents)}</span>
        {feeCents > 0 && (
          <span className="w-full font-mono text-[11px] text-steel">
            {formatCents(orderTotalCents)} order + {formatCents(feeCents)} recycling fee + {formatCents(feeTaxCents)} HST on
            the fee
          </span>
        )}
      </div>
      <CheckboxRow
        name="confirm"
        checked={confirmed}
        onChange={setConfirmed}
        label={
          <>
            I have taken <span className="font-mono">{formatCents(collectCents)}</span> at the counter.
          </>
        }
        hint={
          feeCents > 0
            ? `The payment is recorded at the ${formatCents(orderTotalCents)} order total; the recycling fee and its HST are noted with it.`
            : "Records the counter payment at the order total."
        }
      />
      <div className="flex flex-wrap items-center gap-s-3">
        <Button type="submit" variant="secondary" size="sm" loading={pending} disabled={!confirmed || state.ok}>
          Mark paid at the counter
        </Button>
      </div>
      <FormNotice ok={state.ok} message={state.error ?? state.message} />
    </form>
  );
}

/* ──────────────────────────────────────────────────────────── restock ──*/

/** Shown instead of the restock inputs when the tires may be on the car: the server refuses them. */
export const FITTED_RESTOCK_NOTE =
  "These tires were booked for fitting and the job was started or finished, so they may be on the car. Fitted tires do not go back on sale; if a set truly came back unmounted, adjust the stock on the product page.";

function RestockFields({
  lines,
  restockDefault,
  hint,
  fitted = false,
}: {
  lines: OrderRestockLine[];
  restockDefault: boolean;
  hint: string;
  /** The install job was started or finished: no restock is offered. */
  fitted?: boolean;
}) {
  const restockable = lines.filter((line) => line.restockable > 0);
  if (lines.length === 0) return null;

  return (
    <fieldset className="flex flex-col gap-s-2 border-t border-edge pt-s-3">
      <legend className="font-mono text-mono-label uppercase text-steel">Back on the shelf</legend>
      {fitted ? (
        <p className="text-small text-steel">{FITTED_RESTOCK_NOTE}</p>
      ) : (
        <p className="text-small text-steel">{hint}</p>
      )}
      {fitted ? null : restockable.length === 0 ? (
        <p className="text-small text-steel">
          Nothing on this order can be restocked: the ledger shows no tires sold from stock, or they are already back.
        </p>
      ) : (
        <ul className="flex flex-col gap-s-2">
          {lines.map((line) => (
            <li key={line.lineId} className="flex items-center justify-between gap-s-3">
              <span className="min-w-0 text-small text-chrome">
                {line.name}
                <span className="block font-mono text-[11px] text-steel">
                  {line.sku} · {line.restockable} of {line.qty} can go back
                </span>
              </span>
              <span className="w-[72px] shrink-0">
                <TextInput
                  name={`restock:${line.lineId}`}
                  type="number"
                  min="0"
                  max={line.restockable}
                  step="1"
                  mono
                  aria-label={`Tires of ${line.sku} going back on the shelf`}
                  defaultValue={restockDefault ? String(line.restockable) : "0"}
                  disabled={line.restockable === 0}
                />
              </span>
            </li>
          ))}
        </ul>
      )}
    </fieldset>
  );
}

/* ───────────────────────────────────────────────────────────── refund ──*/

export function OrderRefundForm({
  action,
  orderId,
  remainingCents,
  restock,
  restockDefault,
  restockHint,
  fitted = false,
}: {
  action: Action;
  orderId: number;
  /** What is left to refund: the total less refunds already recorded. */
  remainingCents: number;
  /** Empty for an order whose stock is not the website's (a Kaissa order). */
  restock: OrderRestockLine[];
  restockDefault: boolean;
  restockHint: string;
  fitted?: boolean;
}) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);

  return (
    <form onSubmit={keepFieldsOnSubmit(formAction)} className="flex flex-col gap-s-3">
      <input type="hidden" name="orderId" value={orderId} />
      <div className="grid gap-s-3 sm:grid-cols-[minmax(0,160px)_minmax(0,1fr)]">
        <FieldRow label="Amount" htmlFor={`refund-amount-${orderId}`} hint={`Up to ${formatCents(remainingCents)}.`}>
          <MoneyInput
            id={`refund-amount-${orderId}`}
            name="amount"
            required
            max={formatCentsPlain(remainingCents)}
            defaultValue={formatCentsPlain(remainingCents)}
          />
        </FieldRow>
        <FieldRow label="Reason" htmlFor={`refund-reason-${orderId}`} hint="Printed on the refund record.">
          <TextAreaInput
            id={`refund-reason-${orderId}`}
            name="reason"
            rows={2}
            maxLength={500}
            required
            placeholder="Set returned unfitted; customer changed their mind."
          />
        </FieldRow>
      </div>
      <RestockFields lines={restock} restockDefault={restockDefault} hint={restockHint} fitted={fitted} />
      <div className="flex flex-wrap items-center gap-s-3">
        <Button type="submit" variant="secondary" size="sm" loading={pending}>
          Record refund
        </Button>
        <span className="text-small text-steel">Hand the money back at the counter first.</span>
      </div>
      <FormNotice ok={state.ok} message={state.error ?? state.message} />
    </form>
  );
}

/* ───────────────────────────────────────────────────────────── cancel ──*/

export function OrderCancelForm({
  action,
  orderId,
  restock,
  restockDefault,
  restockHint,
  refundableCents,
  fitted = false,
}: {
  action: Action;
  orderId: number;
  restock: OrderRestockLine[];
  restockDefault: boolean;
  restockHint: string;
  fitted?: boolean;
  /** Set (for the owner) when money has been taken: what could be refunded with the cancellation. */
  refundableCents: number | null;
}) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);
  const [confirmed, setConfirmed] = useState(false);

  return (
    <form onSubmit={keepFieldsOnSubmit(formAction)} className="flex flex-col gap-s-3">
      <input type="hidden" name="orderId" value={orderId} />
      <FieldRow label="Why" htmlFor={`cancel-reason-${orderId}`} hint="Goes on the order's history.">
        <TextAreaInput
          id={`cancel-reason-${orderId}`}
          name="reason"
          rows={2}
          maxLength={500}
          required
          placeholder="Customer called to cancel; the size was wrong."
        />
      </FieldRow>
      {refundableCents != null && refundableCents > 0 && (
        <FieldRow
          label="Refund with it"
          htmlFor={`cancel-refund-${orderId}`}
          hint={`${formatCents(refundableCents)} was taken. Leave it as is to give it all back, lower it to keep a fee, or clear it to refund separately.`}
        >
          <MoneyInput
            id={`cancel-refund-${orderId}`}
            name="refund"
            max={formatCentsPlain(refundableCents)}
            defaultValue={formatCentsPlain(refundableCents)}
          />
        </FieldRow>
      )}
      <RestockFields lines={restock} restockDefault={restockDefault && !fitted} hint={restockHint} fitted={fitted} />
      <CheckboxRow
        name="confirm"
        checked={confirmed}
        onChange={setConfirmed}
        label="Cancel this order"
        hint="Frees its booked slot and any empty rack position, and hands back any promotion use. It cannot be undone."
      />
      <div className="flex flex-wrap items-center gap-s-3">
        <Button type="submit" variant="secondary" size="sm" loading={pending} disabled={!confirmed || state.ok}>
          Cancel order
        </Button>
      </div>
      <FormNotice ok={state.ok} message={state.error ?? state.message} />
    </form>
  );
}

/* ────────────────────────────────────────────── return goods (closed) ──*/

/**
 * Tires from a refunded or cancelled order that came back after it was
 * closed. Owner only (the action checks); capped by the ledger like any
 * restock; takes no money.
 */
export function OrderReturnGoodsForm({
  action,
  orderId,
  restock,
}: {
  action: Action;
  orderId: number;
  restock: OrderRestockLine[];
}) {
  const [state, formAction, pending] = useActionState(action, IDLE_ACTION_STATE);

  return (
    <form onSubmit={keepFieldsOnSubmit(formAction)} className="flex flex-col gap-s-3">
      <input type="hidden" name="orderId" value={orderId} />
      <RestockFields
        lines={restock}
        restockDefault={false}
        hint="The order is closed. Enter the tires that have physically come back to the rack unfitted; they go back on sale."
      />
      <FieldRow label="What came back" htmlFor={`return-reason-${orderId}`} hint="Goes on the order's history.">
        <TextAreaInput
          id={`return-reason-${orderId}`}
          name="reason"
          rows={2}
          maxLength={500}
          required
          placeholder="Customer brought the set back unmounted."
        />
      </FieldRow>
      <div className="flex flex-wrap items-center gap-s-3">
        <Button type="submit" variant="secondary" size="sm" loading={pending}>
          Return to stock
        </Button>
      </div>
      <FormNotice ok={state.ok} message={state.error ?? state.message} />
    </form>
  );
}
