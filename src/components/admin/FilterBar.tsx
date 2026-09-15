"use client";

import { useRouter } from "next/navigation";
import { useTransition, type FormEvent } from "react";

import { Button } from "@/components/ui";
import { cn } from "@/lib/cn";

import { SelectInput, TextInput } from "./Field";
import { buildHref, type ParamMap } from "./urls";

/**
 * The filter strip above every list.
 *
 * Filters live in the URL, not in component state, so a filtered view is a
 * link that survives a refresh and can be pasted to someone else. The form is
 * uncontrolled and read through `FormData` on submit — that keeps it in step
 * with the server-rendered values with no synchronisation code, and it still
 * works if JavaScript is slow to arrive, because it is a real form.
 *
 * Selects re-submit on change; text and date fields wait for Enter or Apply,
 * so typing does not fire a navigation per keystroke.
 */

export type FilterField =
  | {
      kind: "text";
      name: string;
      label: string;
      placeholder?: string;
      width?: string;
    }
  | {
      kind: "select";
      name: string;
      label: string;
      options: { value: string; label: string }[];
      width?: string;
    }
  | { kind: "date"; name: string; label: string; width?: string }
  | { kind: "number"; name: string; label: string; placeholder?: string; width?: string };

export function FilterBar({
  path,
  fields,
  values,
  extra,
  resultLabel,
}: {
  path: string;
  fields: FilterField[];
  values: Record<string, string>;
  /** Params that survive a filter change but have no control, e.g. the sort key. */
  extra?: ParamMap;
  resultLabel?: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  const hasFilters = fields.some((field) => (values[field.name] ?? "") !== "");

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formData = new FormData(event.currentTarget);
    const params: ParamMap = { ...extra };
    for (const [key, value] of formData.entries()) {
      if (typeof value === "string") params[key] = value;
    }
    params.page = undefined;
    startTransition(() => router.push(buildHref(path, params)));
  }

  function reset() {
    startTransition(() => router.push(buildHref(path, { ...extra, page: undefined })));
  }

  return (
    <form
      onSubmit={submit}
      className={cn(
        "chamfer-14 mb-s-4 border border-edge bg-panel p-s-4 transition-opacity",
        pending && "opacity-70",
      )}
    >
      <div className="flex flex-wrap items-end gap-s-3">
        {fields.map((field) => (
          <div key={field.name} className={field.width ?? "w-[168px]"}>
            <label
              htmlFor={`filter-${field.name}`}
              className="mb-s-2 block font-mono text-mono-label uppercase text-steel"
            >
              {field.label}
            </label>

            {field.kind === "select" ? (
              <SelectInput
                id={`filter-${field.name}`}
                name={field.name}
                defaultValue={values[field.name] ?? ""}
                onChange={(event) => event.currentTarget.form?.requestSubmit()}
              >
                {field.options.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </SelectInput>
            ) : (
              <TextInput
                id={`filter-${field.name}`}
                name={field.name}
                type={field.kind === "date" ? "date" : field.kind === "number" ? "number" : "search"}
                inputMode={field.kind === "number" ? "decimal" : undefined}
                min={field.kind === "number" ? "0" : undefined}
                step={field.kind === "number" ? "0.01" : undefined}
                mono={field.kind !== "text"}
                placeholder={field.kind === "text" || field.kind === "number" ? field.placeholder : undefined}
                defaultValue={values[field.name] ?? ""}
              />
            )}
          </div>
        ))}

        <div className="flex items-center gap-s-2 pb-[1px]">
          <Button type="submit" variant="secondary" size="sm" loading={pending}>
            Apply
          </Button>
          {hasFilters && (
            <Button type="button" variant="ghost" size="sm" onClick={reset}>
              Clear
            </Button>
          )}
        </div>
      </div>

      {resultLabel != null && (
        <p className="mt-s-3 font-mono text-[11px] uppercase tracking-[0.14em] text-steel">
          {resultLabel}
        </p>
      )}
    </form>
  );
}
