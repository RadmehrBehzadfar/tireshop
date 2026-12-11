"use client";

import { useActionState, useMemo, useState } from "react";

import { Button } from "@/components/ui";
import {
  IDLE_SIMULATION,
  type SimulatorCatalogue,
  type SimulatorResult,
} from "@/lib/admin/types";
import { cn } from "@/lib/cn";
import { formatCents } from "@/lib/money";

import { FieldRow, SelectInput, TextInput } from "./Field";
import { PromotionSkuPicker, type PickerProduct, type ProductSearch } from "./PromotionSkuPicker";

type SimulateAction = (
  state: SimulatorResult,
  formData: FormData,
) => Promise<SimulatorResult>;

type Line = { key: number; sku: string; qty: number };

/**
 * Price a made-up basket through the real engine.
 *
 * This calls the same `priceCart` checkout calls, with the same
 * `CartLineInput` shape — no parallel "estimate" implementation, because an
 * estimate that disagrees with the till is worse than no estimate. Pick the
 * SKUs, pick who is buying (audience rules mean a trade account and a
 * first-timer get different answers), type a code, and see the line-by-line
 * breakdown down to the HST.
 */
export function PromotionSimulator({
  action,
  search,
  catalogue,
  initialLines = [],
  initialCodes = "",
  title = "Price a basket",
}: {
  action: SimulateAction;
  /** The product typeahead's server action (searchCatalogueProducts). */
  search: ProductSearch;
  catalogue: SimulatorCatalogue;
  initialLines?: { sku: string; qty: number }[];
  initialCodes?: string;
  title?: string;
}) {
  const [state, formAction, pending] = useActionState(action, IDLE_SIMULATION);
  const [lines, setLines] = useState<Line[]>(() =>
    (initialLines.length > 0 ? initialLines : [{ sku: "", qty: 4 }]).map((line, index) => ({
      key: index,
      sku: line.sku,
      qty: line.qty,
    })),
  );
  const [picked, setPicked] = useState<Record<string, PickerProduct>>({});

  // The short list the page was sent, plus whatever has been found by search since.
  const known = useMemo(() => {
    const map = new Map<string, PickerProduct>();
    for (const product of catalogue.products) map.set(product.sku, product);
    for (const product of Object.values(picked)) map.set(product.sku, product);
    return map;
  }, [catalogue.products, picked]);
  const priceBySku = useMemo(
    () => new Map([...known.values()].map((product) => [product.sku, product.priceCents])),
    [known],
  );

  const listTotal = lines.reduce(
    (total, line) => total + (priceBySku.get(line.sku) ?? 0) * line.qty,
    0,
  );

  function update(key: number, patch: Partial<Line>) {
    setLines((current) =>
      current.map((line) => (line.key === key ? { ...line, ...patch } : line)),
    );
  }

  function addLine() {
    setLines((current) => [
      ...current,
      { key: (current.at(-1)?.key ?? 0) + 1, sku: "", qty: 1 },
    ]);
  }

  function removeLine(key: number) {
    setLines((current) =>
      current.length === 1 ? current : current.filter((line) => line.key !== key),
    );
  }

  return (
    <section className="chamfer-14 border border-edge bg-panel p-s-5">
      <p className="font-mono text-mono-label uppercase text-steel">{title}</p>
      <p className="mt-s-2 text-small text-steel">
        Runs the basket through the live pricing engine — the same one checkout uses.
      </p>

      <form action={formAction} className="mt-s-4 flex flex-col gap-s-4">
        <div className="flex flex-col gap-s-3">
          {lines.map((line) => (
            <div key={line.key} className="flex items-end gap-s-2">
              <div className="min-w-0 flex-1">
                <label
                  htmlFor={`sim-sku-${line.key}`}
                  className="mb-s-2 block font-mono text-mono-label uppercase text-steel"
                >
                  Item
                </label>
                <PromotionSkuPicker
                  id={`sim-sku-${line.key}`}
                  name="sku"
                  search={search}
                  known={known}
                  value={line.sku}
                  onChange={(sku, product) => {
                    if (product != null) setPicked((current) => ({ ...current, [product.sku]: product }));
                    update(line.key, { sku });
                  }}
                />
              </div>

              <div className="w-[76px] shrink-0">
                <label
                  htmlFor={`sim-qty-${line.key}`}
                  className="mb-s-2 block font-mono text-mono-label uppercase text-steel"
                >
                  Qty
                </label>
                <TextInput
                  id={`sim-qty-${line.key}`}
                  name="qty"
                  type="number"
                  min="1"
                  max="99"
                  mono
                  value={String(line.qty)}
                  onChange={(event) =>
                    update(line.key, { qty: Number(event.currentTarget.value) || 1 })
                  }
                />
              </div>

              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => removeLine(line.key)}
                disabled={lines.length === 1}
                aria-label="Remove line"
              >
                ✕
              </Button>
            </div>
          ))}
        </div>

        <div className="flex items-center justify-between gap-s-3">
          <Button type="button" variant="ghost" size="sm" onClick={addLine}>
            + Add a line
          </Button>
          <span className="font-mono text-[11px] uppercase tracking-[0.12em] text-steel">
            List price {formatCents(listTotal)}
          </span>
        </div>

        <div className="grid gap-s-3 sm:grid-cols-2">
          <FieldRow label="Buying as" htmlFor="sim-customer">
            <SelectInput id="sim-customer" name="customerId" defaultValue="">
              <option value="">Signed-out shopper</option>
              {catalogue.customers.map((customer) => (
                <option key={customer.id} value={customer.id}>
                  {customer.name}
                  {customer.accountType === "trade" ? " · trade" : ""} · {customer.orderCount}{" "}
                  orders
                </option>
              ))}
            </SelectInput>
          </FieldRow>

          <FieldRow
            label="Coupon codes"
            htmlFor="sim-codes"
            hint={
              catalogue.codes.length > 0 ? `Live codes: ${catalogue.codes.join(", ")}` : undefined
            }
          >
            <TextInput
              id="sim-codes"
              name="codes"
              mono
              defaultValue={initialCodes}
              placeholder="TORCH15"
            />
          </FieldRow>
        </div>

        <div>
          <Button type="submit" variant="secondary" loading={pending}>
            Price it
          </Button>
        </div>
      </form>

      <SimulationResult result={state} />
    </section>
  );
}

function SimulationResult({ result }: { result: SimulatorResult }) {
  if (result.error != null) {
    return (
      <p role="status" className="mt-s-5 border-t border-edge pt-s-4 text-small text-torch">
        {result.error}
      </p>
    );
  }

  if (!result.ok) {
    return (
      <p className="mt-s-5 border-t border-edge pt-s-4 text-small text-steel">
        Nothing priced yet.
      </p>
    );
  }

  const savedBps =
    result.subtotalCents > 0
      ? Math.round((result.discountTotalCents * 10_000) / result.subtotalCents)
      : 0;

  return (
    <div className="mt-s-5 border-t border-edge pt-s-4">
      <p className="font-mono text-mono-label uppercase text-steel">{result.shopperLabel}</p>

      <ul className="mt-s-3 flex flex-col">
        {result.lines.map((line) => (
          <li key={line.sku} className="border-b border-edge py-s-3 first:pt-0">
            <div className="flex items-baseline justify-between gap-s-3">
              <span className="min-w-0 text-small text-chrome">
                <span className="font-mono">{line.qty}×</span> {line.name}
              </span>
              <span className="shrink-0 font-mono text-[13px] text-chrome">
                {formatCents(line.lineTotalCents)}
              </span>
            </div>
            <p className="mt-s-1 font-mono text-[11px] text-steel">
              {line.sku} · {formatCents(line.unitPriceCents)} each
            </p>
            {line.discounts.map((discount, index) => (
              <p
                key={`${discount.label}-${index}`}
                className="mt-s-1 flex items-baseline justify-between gap-s-3 text-small text-confirm"
              >
                <span className="min-w-0">
                  {discount.code == null ? "" : `${discount.code} — `}
                  {discount.label}
                </span>
                <span className="shrink-0 font-mono text-[12px]">
                  −{formatCents(discount.amountCents)}
                </span>
              </p>
            ))}
          </li>
        ))}
      </ul>

      {result.orderDiscounts.length > 0 && (
        <ul className="mt-s-3 flex flex-col gap-s-1">
          {result.orderDiscounts.map((discount, index) => (
            <li
              key={`${discount.label}-${index}`}
              className="flex items-baseline justify-between gap-s-3 text-small text-confirm"
            >
              <span className="min-w-0">
                {discount.code == null ? "" : `${discount.code} — `}
                {discount.label}
              </span>
              <span className="shrink-0 font-mono text-[12px]">
                −{formatCents(discount.amountCents)}
              </span>
            </li>
          ))}
        </ul>
      )}

      <dl className="mt-s-4 flex flex-col gap-s-2 border-t border-edge pt-s-4">
        <TotalRow label="Subtotal" value={formatCents(result.subtotalCents)} />
        {result.discountTotalCents > 0 && (
          <TotalRow
            label={`Discounts (${(savedBps / 100).toFixed(1)}%)`}
            value={`−${formatCents(result.discountTotalCents)}`}
            tone="confirm"
          />
        )}
        <TotalRow label="Eco fee" value={formatCents(result.ecoFeeCents)} />
        <TotalRow label="HST 13%" value={formatCents(result.taxCents)} />
        <TotalRow label="Total" value={formatCents(result.totalCents)} emphasis />
      </dl>

      {result.installationCents > 0 && (
        <p className="mt-s-3 text-small text-steel">
          Of that total, {formatCents(result.installationCents)} is installation labour — it is
          already inside the subtotal, not added on top.
        </p>
      )}

      {result.rejectedCodes.length > 0 && (
        <div className="mt-s-4 border-t border-edge pt-s-3">
          <p className="font-mono text-mono-label uppercase text-steel">Codes not applied</p>
          <ul className="mt-s-2 flex flex-col gap-s-1">
            {result.rejectedCodes.map((rejected) => (
              <li key={rejected.code} className="text-small text-chrome">
                <span className="font-mono">{rejected.code}</span>
                <span className="text-steel"> — {rejected.reason}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function TotalRow({
  label,
  value,
  tone,
  emphasis = false,
}: {
  label: string;
  value: string;
  tone?: "confirm";
  emphasis?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex items-baseline justify-between gap-s-4",
        emphasis && "border-t border-edge pt-s-3",
      )}
    >
      <dt
        className={cn(
          "font-mono text-[11px] uppercase tracking-[0.12em]",
          emphasis ? "text-chrome" : "text-steel",
        )}
      >
        {label}
      </dt>
      <dd
        className={cn(
          "font-mono",
          emphasis ? "text-mono-spec text-chrome" : "text-[13px]",
          tone === "confirm" ? "text-confirm" : emphasis ? "" : "text-chrome",
        )}
      >
        {value}
      </dd>
    </div>
  );
}
