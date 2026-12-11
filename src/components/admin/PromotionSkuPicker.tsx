"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";

import type { SimulatorCatalogue } from "@/lib/admin/types";
import { cn } from "@/lib/cn";
import { formatCents } from "@/lib/money";

import { TextInput } from "./Field";

export type PickerProduct = SimulatorCatalogue["products"][number];

/** The server action behind the typeahead: two characters or more, 25 rows at most. */
export type ProductSearch = (query: string) => Promise<PickerProduct[]>;

const FOCUS =
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch";

/**
 * A SKU picker that searches the catalogue on the server (P-060).
 *
 * It replaces a <select> that had every active product rendered into the page
 * — about 0.7 MB of RSC payload at the old cap, and SKUs past the cap could
 * not be picked at all. Now the page sends a short list (the promotion's own
 * SKUs and the services), and anything else is found by typing two characters
 * of a SKU, a name or a size.
 *
 * The chosen SKU is posted under `name` from a hidden input; the picked
 * product is handed to `onChange` so the parent can name it in the live
 * sentence and price it in the simulator.
 */
export function PromotionSkuPicker({
  id,
  name,
  value,
  onChange,
  search,
  known,
  kind,
  allowEmpty = false,
  placeholder = "Search a SKU, name or size…",
}: {
  id: string;
  name: string;
  value: string;
  onChange: (sku: string, product: PickerProduct | null) => void;
  search: ProductSearch;
  /** Products already on the page, by SKU: labels the current value without a round trip. */
  known: ReadonlyMap<string, PickerProduct>;
  /** Only offer tires, or only services. */
  kind?: "tire" | "service";
  allowEmpty?: boolean;
  placeholder?: string;
}) {
  const listId = useId();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [results, setResults] = useState<PickerProduct[]>([]);
  const [searching, setSearching] = useState(false);
  const [active, setActive] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ticket = useRef(0);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const selected = value === "" ? null : (known.get(value) ?? null);
  const fits = (product: PickerProduct) => kind == null || product.kind === kind;

  /* With fewer than two characters, offer what the page already has (for a
     services-only picker that is usually the whole list). */
  const localMatches = [...known.values()].filter(fits).slice(0, 12);
  const shown = query.trim().length >= 2 ? results : localMatches;

  function runSearch(next: string) {
    setQuery(next);
    setOpen(true);
    setActive(0);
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
        let found: PickerProduct[] = [];
        try {
          found = await search(text);
        } catch {
          found = [];
        }
        // A slower, older answer never overwrites a newer one.
        if (mine !== ticket.current) return;
        setResults(found.filter(fits));
        setSearching(false);
      })();
    }, 200);
  }

  function choose(product: PickerProduct | null) {
    onChange(product?.sku ?? "", product);
    setQuery("");
    setResults([]);
    setOpen(false);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setOpen(true);
      setActive((index) => Math.min(index + 1, Math.max(shown.length - 1, 0)));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((index) => Math.max(index - 1, 0));
    } else if (event.key === "Enter" && open && shown[active]) {
      event.preventDefault();
      choose(shown[active]);
    } else if (event.key === "Escape") {
      setOpen(false);
    }
  }

  return (
    <div className="flex flex-col gap-s-2">
      <input type="hidden" name={name} value={value} />

      {value !== "" && (
        <div className="chamfer-8 flex items-center justify-between gap-s-3 border border-edge bg-panel-2 px-s-3 py-s-2">
          <span className="min-w-0 text-small text-chrome">
            {selected?.name ?? "Not on this page"}
            {selected?.sizeCode != null && <span className="font-mono"> {selected.sizeCode}</span>}
            <span className="block font-mono text-[11px] text-steel">
              {value}
              {selected != null && ` · ${formatCents(selected.priceCents)}`}
            </span>
          </span>
          {allowEmpty && (
            <button
              type="button"
              onClick={() => choose(null)}
              className={cn("shrink-0 font-mono text-[11px] uppercase tracking-[0.12em] text-steel hover:text-torch", FOCUS)}
            >
              Clear
            </button>
          )}
        </div>
      )}

      <div className="relative">
        <TextInput
          id={id}
          type="search"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          autoComplete="off"
          value={query}
          placeholder={value === "" ? placeholder : "Search to change it…"}
          onChange={(event) => runSearch(event.currentTarget.value)}
          onFocus={() => setOpen(true)}
          onBlur={() => {
            // Long enough for a click on a result to land first.
            setTimeout(() => setOpen(false), 150);
          }}
          onKeyDown={onKeyDown}
        />

        {open && (
          <ul
            id={listId}
            role="listbox"
            className="chamfer-8 absolute left-0 right-0 top-full z-20 mt-s-1 max-h-[280px] overflow-y-auto border border-edge bg-panel-2"
          >
            {searching && shown.length === 0 && (
              <li className="px-s-3 py-s-2 text-small text-steel">Searching…</li>
            )}
            {!searching && shown.length === 0 && (
              <li className="px-s-3 py-s-2 text-small text-steel">
                {query.trim().length < 2 ? "Type two characters of a SKU, name or size." : "Nothing active matches that."}
              </li>
            )}
            {shown.map((product, index) => (
              <li key={product.sku} role="option" aria-selected={index === active}>
                <button
                  type="button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(product)}
                  className={cn(
                    "flex w-full items-baseline justify-between gap-s-3 px-s-3 py-s-2 text-left",
                    index === active ? "bg-panel" : "hover:bg-panel",
                    FOCUS,
                  )}
                >
                  <span className="min-w-0 text-small text-chrome">
                    {product.name}
                    {product.sizeCode != null && <span className="font-mono"> {product.sizeCode}</span>}
                    <span className="block font-mono text-[11px] text-steel">{product.sku}</span>
                  </span>
                  <span className="shrink-0 font-mono text-[12px] text-steel">{formatCents(product.priceCents)}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
