"use client";

import { useActionState, useMemo, useState, type ReactNode } from "react";

import { Button } from "@/components/ui";
import {
  PROMOTION_TYPE_BLURBS,
  PROMOTION_TYPE_LABELS,
  describeDraft,
  defaultsForType,
  draftToRules,
  type DescribeLookup,
  type DraftRule,
} from "@/lib/admin/describe";
import {
  FULL_STATE_FIELD,
  applyTypeDefaults,
  slugify,
  valuesToDraft,
  type PromotionFormValues,
} from "@/lib/admin/promotion-form";
import {
  EMPTY_PROMOTION_FORM_STATE,
  type PromotionFormState,
  type SimulatorCatalogue,
} from "@/lib/admin/types";
import { SERVICE_KINDS, TIRE_CATEGORIES, type PromotionType } from "@/db/enums";
import { cn } from "@/lib/cn";
import { formatCents } from "@/lib/money";

import {
  CheckboxRow,
  FieldRow,
  MoneyInput,
  PercentInput,
  SelectInput,
  TextAreaInput,
  TextInput,
} from "./Field";
import { PromotionSkuPicker, type PickerProduct, type ProductSearch } from "./PromotionSkuPicker";

type SaveAction = (
  state: PromotionFormState,
  formData: FormData,
) => Promise<PromotionFormState>;

const TYPES: PromotionType[] = [
  "percent_off",
  "amount_off",
  "quantity_tier",
  "bogo",
  "bundle",
  "threshold_reward",
];

/**
 * Which controls belong to which mechanic.
 *
 * Declared as data rather than scattered through the JSX so the form can be
 * read as "these are the six shapes a promotion comes in, and this is what
 * each one needs" — which is exactly the question the owner is answering.
 */
const VISIBLE: Record<PromotionType, Set<string>> = {
  percent_off: new Set(["target", "percent", "applyTo", "maxDiscount", "minQty", "minSubtotal"]),
  amount_off: new Set(["target", "amount", "applyTo", "minSubtotal", "minQty"]),
  quantity_tier: new Set(["target", "minQty", "maxQty", "amount", "applyTo", "tier2"]),
  bogo: new Set(["target", "buyQty", "getQty", "minQty", "bogoBenefit", "percent", "applyTo"]),
  bundle: new Set(["target", "minQty", "bundle", "fixedPrice"]),
  threshold_reward: new Set(["minSubtotal", "freeSku", "getQty", "maxDiscount"]),
};

const SCOPE_OPTIONS = [
  { value: "kind", label: "Every tire, or every service" },
  { value: "category", label: "One category" },
  { value: "brand", label: "One brand" },
  { value: "product", label: "One SKU" },
  { value: "order", label: "The whole order" },
];

const APPLY_TO_OPTIONS = [
  { value: "each", label: "Every matching line" },
  { value: "cheapest", label: "The cheapest matching line" },
  { value: "most_expensive", label: "The most expensive matching line" },
  { value: "order", label: "The order total" },
];

const AUDIENCE_OPTIONS = [
  { value: "all", label: "Everyone" },
  { value: "first_order", label: "First-time customers" },
  { value: "returning", label: "Returning customers" },
  { value: "trade", label: "Trade accounts" },
];

const STATUS_OPTIONS = [
  { value: "active", label: "Active" },
  { value: "paused", label: "Paused" },
  { value: "archived", label: "Archived" },
];

export function PromotionEditor({
  action,
  search,
  promotionId,
  initialValues,
  lookup,
  catalogue,
  simulator,
}: {
  action: SaveAction;
  /** The product typeahead's server action (searchCatalogueProducts). */
  search: ProductSearch;
  promotionId: number | null;
  initialValues: PromotionFormValues;
  lookup: DescribeLookup;
  catalogue: SimulatorCatalogue;
  /** The simulator, rendered under the preview so both read the same draft. */
  simulator?: ReactNode;
}) {
  const [values, setValues] = useState<PromotionFormValues>(initialValues);
  const [picked, setPicked] = useState<Record<string, PickerProduct>>({});
  const [state, formAction, pending] = useActionState(action, EMPTY_PROMOTION_FORM_STATE);

  /* Every product this page can name: the short list the server sent, plus
     whatever the owner has picked through the typeahead since. */
  const known = useMemo(() => {
    const map = new Map<string, PickerProduct>();
    for (const product of catalogue.products) map.set(product.sku, product);
    for (const product of Object.values(picked)) map.set(product.sku, product);
    return map;
  }, [catalogue.products, picked]);

  /* lookup.productNames carries only the STORED rules' SKUs (the catalogue's
     names are not sent twice). A SKU picked before saving is named from the
     catalogue or the pick, so the live sentence never says a bare SKU. */
  const named = useMemo<DescribeLookup>(
    () => ({
      ...lookup,
      productNames: {
        ...Object.fromEntries([...known.values()].map((product) => [product.sku, product.name])),
        ...lookup.productNames,
      },
    }),
    [lookup, known],
  );

  const draft = useMemo(() => valuesToDraft(values), [values]);
  const description = useMemo(() => describeDraft(draft, named), [draft, named]);
  const rules = useMemo(() => draftToRules(draft), [draft]);
  const visible = VISIBLE[draft.type];

  const { categories, brands } = useMemo(
    () => ({
      // The full category lists, not just those the short product list happens to cover.
      categories: [
        ...new Set<string>([...TIRE_CATEGORIES, ...SERVICE_KINDS, ...catalogue.products.map((product) => product.category)]),
      ].sort(),
      brands: Object.entries(lookup.brandNames ?? {}).sort((a, b) => a[1].localeCompare(b[1])),
    }),
    [catalogue.products, lookup.brandNames],
  );

  function set(key: string, value: string) {
    setValues((current) => ({ ...current, [key]: value }));
  }

  function pickSku(key: string, sku: string, product: PickerProduct | null) {
    if (product != null) setPicked((current) => ({ ...current, [product.sku]: product }));
    set(key, sku);
  }

  function setType(next: PromotionType) {
    setValues((current) =>
      applyTypeDefaults({ ...current, type: next }, { ...defaultsForType(next), type: next }),
    );
  }

  const error = (key: string) => state.errors[key];

  return (
    <form action={formAction} className="grid gap-s-5 lg:grid-cols-[minmax(0,1.4fr)_minmax(320px,1fr)]">
      <input type="hidden" name={FULL_STATE_FIELD} value={JSON.stringify(values)} />
      {promotionId != null && <input type="hidden" name="promotionId" value={promotionId} />}

      {/* ─────────────────────────────────────────────────── the form ── */}
      <div className="flex flex-col gap-s-5">
        <Block title="What it is">
          <div className="grid gap-s-4 sm:grid-cols-2">
            <FieldRow label="Name" htmlFor="promo-name" error={error("name")}>
              <TextInput
                id="promo-name"
                name="name"
                value={values.name ?? ""}
                onChange={(event) => {
                  const next = event.currentTarget.value;
                  setValues((current) => ({
                    ...current,
                    name: next,
                    // The slug tracks the name until the owner edits it directly.
                    slug:
                      current.slug === "" || current.slug === slugify(current.name ?? "")
                        ? slugify(next)
                        : current.slug,
                  }));
                }}
                placeholder="Buy 4 winter tires, save $80"
              />
            </FieldRow>

            <FieldRow
              label="Slug"
              htmlFor="promo-slug"
              error={error("slug")}
              hint="Used in links and reports. Lower case, hyphens."
            >
              <TextInput
                id="promo-slug"
                name="slug"
                mono
                value={values.slug ?? ""}
                onChange={(event) => set("slug", event.currentTarget.value)}
              />
            </FieldRow>
          </div>

          <FieldRow
            label="Description"
            htmlFor="promo-description"
            className="mt-s-4"
            hint="One sentence for the counter and the reports."
          >
            <TextAreaInput
              id="promo-description"
              name="description"
              rows={2}
              value={values.description ?? ""}
              onChange={(event) => set("description", event.currentTarget.value)}
            />
          </FieldRow>

          <div className="mt-s-4 grid gap-s-4 sm:grid-cols-2">
            <FieldRow label="Badge" htmlFor="promo-badge" hint="Short merchandising label.">
              <TextInput
                id="promo-badge"
                name="badgeLabel"
                mono
                maxLength={24}
                value={values.badgeLabel ?? ""}
                onChange={(event) => set("badgeLabel", event.currentTarget.value.toUpperCase())}
                placeholder="SAVE $80 ON 4"
              />
            </FieldRow>
            <FieldRow label="Terms" htmlFor="promo-terms" hint="The small print, in plain words.">
              <TextInput
                id="promo-terms"
                name="termsText"
                value={values.termsText ?? ""}
                onChange={(event) => set("termsText", event.currentTarget.value)}
              />
            </FieldRow>
          </div>
        </Block>

        <Block title="The mechanic" description="Pick the shape first — the rest of the form follows it.">
          <div className="grid gap-s-3 sm:grid-cols-2">
            {TYPES.map((type) => {
              const active = draft.type === type;
              return (
                <label
                  key={type}
                  className={cn(
                    "chamfer-14 cursor-pointer border p-s-4 transition-colors",
                    active
                      ? "border-torch bg-panel-2"
                      : "border-edge bg-panel hover:border-steel",
                  )}
                >
                  <input
                    type="radio"
                    name="type"
                    value={type}
                    checked={active}
                    onChange={() => setType(type)}
                    className="sr-only"
                  />
                  <span
                    className={cn(
                      "block font-display text-small uppercase tracking-[0.04em]",
                      active ? "text-torch" : "text-chrome",
                    )}
                  >
                    {PROMOTION_TYPE_LABELS[type]}
                  </span>
                  <span className="mt-s-2 block text-small text-steel">
                    {PROMOTION_TYPE_BLURBS[type]}
                  </span>
                </label>
              );
            })}
          </div>
        </Block>

        {visible.has("target") && (
          <Block title="What it looks at">
            <div className="grid gap-s-4 sm:grid-cols-2">
              <FieldRow label="Applies to" htmlFor="promo-scope">
                <SelectInput
                  id="promo-scope"
                  name="targetScope"
                  value={values.targetScope ?? "kind"}
                  onChange={(event) => {
                    const scope = event.currentTarget.value;
                    setValues((current) => ({
                      ...current,
                      targetScope: scope,
                      targetValue: scope === "kind" ? "tire" : "",
                    }));
                  }}
                >
                  {SCOPE_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </SelectInput>
              </FieldRow>

              {draft.targetScope !== "order" && (
                <FieldRow label="Which one" htmlFor="promo-target" error={error("targetValue")}>
                  {draft.targetScope === "kind" ? (
                    <SelectInput
                      id="promo-target"
                      name="targetValue"
                      value={values.targetValue ?? "tire"}
                      onChange={(event) => set("targetValue", event.currentTarget.value)}
                    >
                      <option value="tire">Tires</option>
                      <option value="service">Services</option>
                    </SelectInput>
                  ) : draft.targetScope === "category" ? (
                    <SelectInput
                      id="promo-target"
                      name="targetValue"
                      value={values.targetValue ?? ""}
                      onChange={(event) => set("targetValue", event.currentTarget.value)}
                    >
                      <option value="">Choose a category…</option>
                      {categories.map((category) => (
                        <option key={category} value={category}>
                          {category}
                        </option>
                      ))}
                    </SelectInput>
                  ) : draft.targetScope === "brand" ? (
                    <SelectInput
                      id="promo-target"
                      name="targetValue"
                      value={values.targetValue ?? ""}
                      onChange={(event) => set("targetValue", event.currentTarget.value)}
                    >
                      <option value="">Choose a brand…</option>
                      {brands.map(([slug, name]) => (
                        <option key={slug} value={slug}>
                          {name}
                        </option>
                      ))}
                    </SelectInput>
                  ) : (
                    <PromotionSkuPicker
                      id="promo-target"
                      name="targetValue"
                      search={search}
                      known={known}
                      value={values.targetValue ?? ""}
                      onChange={(sku, product) => pickSku("targetValue", sku, product)}
                    />
                  )}
                </FieldRow>
              )}
            </div>
          </Block>
        )}

        <Block title="What has to be true" description="Leave anything blank that does not apply.">
          <div className="grid gap-s-4 sm:grid-cols-2 lg:grid-cols-3">
            {visible.has("minQty") && (
              <FieldRow
                label={draft.type === "bundle" ? "Units in the set" : "Minimum quantity"}
                htmlFor="promo-minqty"
                error={error("minQty")}
              >
                <TextInput
                  id="promo-minqty"
                  name="minQty"
                  type="number"
                  min="0"
                  mono
                  value={values.minQty ?? ""}
                  onChange={(event) => set("minQty", event.currentTarget.value)}
                />
              </FieldRow>
            )}

            {visible.has("maxQty") && (
              <FieldRow
                label="Maximum quantity"
                htmlFor="promo-maxqty"
                hint={draft.tier2Enabled ? "Set for you from the second rung." : "Blank = no ceiling."}
              >
                <TextInput
                  id="promo-maxqty"
                  name="maxQty"
                  type="number"
                  min="0"
                  mono
                  value={values.maxQty ?? ""}
                  onChange={(event) => set("maxQty", event.currentTarget.value)}
                />
              </FieldRow>
            )}

            {visible.has("minSubtotal") && (
              <FieldRow
                label="Minimum spend"
                htmlFor="promo-minspend"
                error={error("minSubtotalDollars")}
                hint="Pre-tax subtotal."
              >
                <MoneyInput
                  id="promo-minspend"
                  name="minSubtotalDollars"
                  value={values.minSubtotalDollars ?? ""}
                  onChange={(event) => set("minSubtotalDollars", event.currentTarget.value)}
                />
              </FieldRow>
            )}

            {visible.has("buyQty") && (
              <FieldRow label="Buy this many" htmlFor="promo-buyqty" error={error("buyQty")}>
                <TextInput
                  id="promo-buyqty"
                  name="buyQty"
                  type="number"
                  min="1"
                  mono
                  value={values.buyQty ?? ""}
                  onChange={(event) => set("buyQty", event.currentTarget.value)}
                />
              </FieldRow>
            )}

            {visible.has("getQty") && (
              <FieldRow
                label={draft.type === "bogo" ? "Get this many" : "Units covered"}
                htmlFor="promo-getqty"
                error={error("getQty")}
              >
                <TextInput
                  id="promo-getqty"
                  name="getQty"
                  type="number"
                  min="1"
                  mono
                  value={values.getQty ?? ""}
                  onChange={(event) => set("getQty", event.currentTarget.value)}
                />
              </FieldRow>
            )}

            {visible.has("bundle") && (
              <>
                <FieldRow
                  label="Bundled service"
                  htmlFor="promo-bundlesku"
                  error={error("bundleSku")}
                >
                  <PromotionSkuPicker
                    id="promo-bundlesku"
                    name="bundleSku"
                    search={search}
                    known={known}
                    kind="service"
                    value={values.bundleSku ?? ""}
                    onChange={(sku, product) => pickSku("bundleSku", sku, product)}
                    allowEmpty
                  />
                </FieldRow>
                <FieldRow label="Service units" htmlFor="promo-bundleqty">
                  <TextInput
                    id="promo-bundleqty"
                    name="bundleMinQty"
                    type="number"
                    min="0"
                    mono
                    value={values.bundleMinQty ?? ""}
                    onChange={(event) => set("bundleMinQty", event.currentTarget.value)}
                  />
                </FieldRow>
              </>
            )}
          </div>
        </Block>

        <Block title="What they get">
          <div className="grid gap-s-4 sm:grid-cols-2 lg:grid-cols-3">
            {visible.has("bogoBenefit") && (
              <FieldRow label="The reward" htmlFor="promo-benefitkind">
                <SelectInput
                  id="promo-benefitkind"
                  name="benefitKind"
                  value={values.benefitKind ?? "percent"}
                  onChange={(event) => set("benefitKind", event.currentTarget.value)}
                >
                  <option value="percent">A percentage off</option>
                  <option value="free">Free</option>
                </SelectInput>
              </FieldRow>
            )}

            {visible.has("percent") && draft.benefitKind === "percent" && (
              <FieldRow label="Percentage off" htmlFor="promo-percent" error={error("percent")}>
                <PercentInput
                  id="promo-percent"
                  name="percent"
                  value={values.percent ?? ""}
                  onChange={(event) => set("percent", event.currentTarget.value)}
                />
              </FieldRow>
            )}

            {visible.has("amount") && (
              <FieldRow
                label="Amount off"
                htmlFor="promo-amount"
                error={error("amountDollars")}
              >
                <MoneyInput
                  id="promo-amount"
                  name="amountDollars"
                  value={values.amountDollars ?? ""}
                  onChange={(event) => set("amountDollars", event.currentTarget.value)}
                />
              </FieldRow>
            )}

            {visible.has("fixedPrice") && (
              <FieldRow
                label="Set price"
                htmlFor="promo-fixed"
                error={error("fixedPriceDollars")}
                hint="What the whole combination costs."
              >
                <MoneyInput
                  id="promo-fixed"
                  name="fixedPriceDollars"
                  value={values.fixedPriceDollars ?? ""}
                  onChange={(event) => set("fixedPriceDollars", event.currentTarget.value)}
                />
              </FieldRow>
            )}

            {visible.has("freeSku") && (
              <FieldRow label="Handed over free" htmlFor="promo-freesku" error={error("freeSku")}>
                <PromotionSkuPicker
                  id="promo-freesku"
                  name="freeSku"
                  search={search}
                  known={known}
                  kind="service"
                  value={values.freeSku ?? ""}
                  onChange={(sku, product) => pickSku("freeSku", sku, product)}
                  allowEmpty
                />
              </FieldRow>
            )}

            {visible.has("applyTo") && (
              <FieldRow label="Lands on" htmlFor="promo-applyto">
                <SelectInput
                  id="promo-applyto"
                  name="applyTo"
                  value={values.applyTo ?? "each"}
                  onChange={(event) => set("applyTo", event.currentTarget.value)}
                >
                  {APPLY_TO_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </SelectInput>
              </FieldRow>
            )}

            {visible.has("maxDiscount") && (
              <FieldRow
                label="Cap per order"
                htmlFor="promo-maxdiscount"
                hint="Blank = uncapped."
              >
                <MoneyInput
                  id="promo-maxdiscount"
                  name="maxDiscountDollars"
                  value={values.maxDiscountDollars ?? ""}
                  onChange={(event) => set("maxDiscountDollars", event.currentTarget.value)}
                />
              </FieldRow>
            )}
          </div>

          {visible.has("tier2") && (
            <div className="mt-s-5 border-t border-edge pt-s-4">
              <CheckboxRow
                name="tier2Enabled"
                checked={draft.tier2Enabled}
                onChange={(next) => set("tier2Enabled", next ? "1" : "")}
                label="Add a second rung"
                hint="Buy four save $80, buy six save $150. The higher rung wins; they never stack."
              />
              {draft.tier2Enabled && (
                <div className="mt-s-4 grid gap-s-4 sm:grid-cols-2">
                  <FieldRow
                    label="Second rung quantity"
                    htmlFor="promo-tier2qty"
                    error={error("tier2MinQty")}
                  >
                    <TextInput
                      id="promo-tier2qty"
                      name="tier2MinQty"
                      type="number"
                      min="1"
                      mono
                      value={values.tier2MinQty ?? ""}
                      onChange={(event) => set("tier2MinQty", event.currentTarget.value)}
                    />
                  </FieldRow>
                  <FieldRow
                    label="Second rung amount"
                    htmlFor="promo-tier2amount"
                    error={error("tier2AmountDollars")}
                  >
                    <MoneyInput
                      id="promo-tier2amount"
                      name="tier2AmountDollars"
                      value={values.tier2AmountDollars ?? ""}
                      onChange={(event) => set("tier2AmountDollars", event.currentTarget.value)}
                    />
                  </FieldRow>
                </div>
              )}
            </div>
          )}
        </Block>

        <Block title="Who, when, how often">
          <div className="grid gap-s-4 sm:grid-cols-2 lg:grid-cols-3">
            <FieldRow label="Status" htmlFor="promo-status">
              <SelectInput
                id="promo-status"
                name="status"
                value={values.status ?? "active"}
                onChange={(event) => set("status", event.currentTarget.value)}
              >
                {STATUS_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </SelectInput>
            </FieldRow>

            <FieldRow label="Audience" htmlFor="promo-audience">
              <SelectInput
                id="promo-audience"
                name="audience"
                value={values.audience ?? "all"}
                onChange={(event) => set("audience", event.currentTarget.value)}
              >
                {AUDIENCE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </SelectInput>
            </FieldRow>

            <FieldRow
              label="Priority"
              htmlFor="promo-priority"
              error={error("priority")}
              hint="Lower runs first."
            >
              <TextInput
                id="promo-priority"
                name="priority"
                type="number"
                min="0"
                max="9999"
                mono
                value={values.priority ?? "100"}
                onChange={(event) => set("priority", event.currentTarget.value)}
              />
            </FieldRow>

            <FieldRow label="Starts" htmlFor="promo-starts" error={error("startsOn")}>
              <TextInput
                id="promo-starts"
                name="startsOn"
                type="date"
                mono
                value={values.startsOn ?? ""}
                onChange={(event) => set("startsOn", event.currentTarget.value)}
              />
            </FieldRow>

            <FieldRow
              label="Ends"
              htmlFor="promo-ends"
              error={error("endsOn")}
              hint="Runs to the end of that day."
            >
              <TextInput
                id="promo-ends"
                name="endsOn"
                type="date"
                mono
                value={values.endsOn ?? ""}
                onChange={(event) => set("endsOn", event.currentTarget.value)}
              />
            </FieldRow>

            <FieldRow label="Total redemptions" htmlFor="promo-usagelimit" hint="Blank = unlimited.">
              <TextInput
                id="promo-usagelimit"
                name="usageLimit"
                type="number"
                min="0"
                mono
                value={values.usageLimit ?? ""}
                onChange={(event) => set("usageLimit", event.currentTarget.value)}
              />
            </FieldRow>

            <FieldRow label="Per customer" htmlFor="promo-percustomer" hint="Blank = unlimited.">
              <TextInput
                id="promo-percustomer"
                name="perCustomerLimit"
                type="number"
                min="0"
                mono
                value={values.perCustomerLimit ?? ""}
                onChange={(event) => set("perCustomerLimit", event.currentTarget.value)}
              />
            </FieldRow>
          </div>

          <div className="mt-s-5 flex flex-col gap-s-3 border-t border-edge pt-s-4">
            <CheckboxRow
              name="stackable"
              checked={draft.stackable}
              onChange={(next) => set("stackable", next ? "1" : "")}
              label="Stacks with other offers"
              hint="Off means it can sit under offers already applied, but blocks everything after it."
            />
            <CheckboxRow
              name="exclusive"
              checked={draft.exclusive}
              onChange={(next) => set("exclusive", next ? "1" : "")}
              label="Exclusive"
              hint="When it fires, every lower-priority promotion is suppressed outright."
            />
            <CheckboxRow
              name="requiresCode"
              checked={draft.requiresCode}
              onChange={(next) => set("requiresCode", next ? "1" : "")}
              label="Needs a coupon code"
              hint="Off means it applies automatically to every qualifying basket."
            />
          </div>

          {draft.requiresCode && (
            <div className="mt-s-4 grid gap-s-4 sm:grid-cols-3">
              <FieldRow label="Code" htmlFor="promo-code" error={error("couponCode")}>
                <TextInput
                  id="promo-code"
                  name="couponCode"
                  mono
                  value={values.couponCode ?? ""}
                  onChange={(event) => set("couponCode", event.currentTarget.value.toUpperCase())}
                  placeholder="TORCH15"
                />
              </FieldRow>
              <FieldRow label="Code uses" htmlFor="promo-codelimit" hint="Blank = unlimited.">
                <TextInput
                  id="promo-codelimit"
                  name="couponUsageLimit"
                  type="number"
                  min="0"
                  mono
                  value={values.couponUsageLimit ?? ""}
                  onChange={(event) => set("couponUsageLimit", event.currentTarget.value)}
                />
              </FieldRow>
              <FieldRow label="Per customer" htmlFor="promo-codepercust" hint="Blank = unlimited.">
                <TextInput
                  id="promo-codepercust"
                  name="couponPerCustomerLimit"
                  type="number"
                  min="0"
                  mono
                  value={values.couponPerCustomerLimit ?? ""}
                  onChange={(event) => set("couponPerCustomerLimit", event.currentTarget.value)}
                />
              </FieldRow>
            </div>
          )}
        </Block>
      </div>

      {/* ────────────────────────────────────────────────── the preview ── */}
      <div className="flex flex-col gap-s-5 lg:sticky lg:top-[96px] lg:self-start">
        <div className="chamfer-14 border border-edge bg-panel p-s-5">
          <p className="font-mono text-mono-label uppercase text-torch">In plain English</p>
          <p className="mt-s-3 font-display text-subhead uppercase text-chrome">
            {description.headline}
          </p>

          <ul className="mt-s-4 flex flex-col gap-s-3">
            {description.lines.map((line, index) => (
              <li key={index} className="flex gap-s-3 text-small text-steel">
                <span aria-hidden="true" className="mt-[10px] h-px w-[12px] shrink-0 bg-edge" />
                <span>{line}</span>
              </li>
            ))}
          </ul>

          {description.warnings.length > 0 && (
            <div className="mt-s-4 border-t border-edge pt-s-4">
              <p className="font-mono text-mono-label uppercase text-torch">Check this</p>
              <ul className="mt-s-3 flex flex-col gap-s-2">
                {description.warnings.map((warning) => (
                  <li key={warning} className="text-small text-chrome">
                    {warning}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="mt-s-5 border-t border-edge pt-s-4">
            <p className="font-mono text-mono-label uppercase text-steel">Rules to be written</p>
            <RulePreview rules={rules} />
          </div>

          <div className="mt-s-5 flex flex-wrap items-center gap-s-3 border-t border-edge pt-s-4">
            <Button type="submit" loading={pending}>
              {promotionId == null ? "Create promotion" : "Save changes"}
            </Button>
            {state.message != null && (
              <p
                role="status"
                className={cn("text-small", state.ok ? "text-confirm" : "text-torch")}
              >
                {state.message}
              </p>
            )}
          </div>
        </div>

        {simulator}
      </div>
    </form>
  );
}

/* ────────────────────────────────────────────────────────────── pieces ──*/

function Block({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <section className="chamfer-14 border border-edge bg-panel p-s-5">
      <h2 className="font-display text-subhead uppercase text-chrome">{title}</h2>
      {description != null && <p className="mt-s-1 text-small text-steel">{description}</p>}
      <div className="mt-s-4">{children}</div>
    </section>
  );
}

export function groupProducts(products: SimulatorCatalogue["products"]) {
  const map = new Map<string, SimulatorCatalogue["products"]>();
  for (const product of products) {
    const label = product.kind === "service" ? `Service — ${product.category}` : product.category;
    const list = map.get(label) ?? [];
    list.push(product);
    map.set(label, list);
  }
  return [...map.entries()].map(([label, group]) => ({ label, products: group }));
}

function RulePreview({ rules }: { rules: DraftRule[] }) {
  /* Where each rung of the ladder starts. Worked out up front rather than by
     carrying a mutable cursor through the map — reassigning during render is
     exactly what the compiler cannot reason about. */
  const startsRung = rules.map(
    (rule, index) => index > 0 && rule.tier !== rules[index - 1].tier,
  );

  return (
    <ol className="mt-s-3 flex flex-col gap-s-2">
      {rules.map((rule, index) => {
        const newTier = startsRung[index];
        return (
          <li key={index}>
            {newTier && (
              <p className="mb-s-2 mt-s-2 font-mono text-[10px] uppercase tracking-[0.16em] text-steel">
                — rung {rule.tier} —
              </p>
            )}
            <div className="flex gap-s-3">
              <span className="w-[62px] shrink-0 font-mono text-[10px] uppercase tracking-[0.12em] text-torch">
                {rule.ruleType}
              </span>
              <span className="min-w-0 font-mono text-[11px] leading-[16px] text-chrome">
                {ruleText(rule)}
              </span>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function ruleText(rule: DraftRule): string {
  if (rule.ruleType === "target") {
    return rule.scope === "order"
      ? "the whole order"
      : `${rule.selectorKind} = ${rule.selectorValue ?? "—"}${
          rule.minQty == null ? "" : `, min qty ${rule.minQty}`
        }`;
  }

  if (rule.ruleType === "condition") {
    const parts: string[] = [];
    if (rule.minQty != null) parts.push(`min qty ${rule.minQty}`);
    if (rule.maxQty != null) parts.push(`max qty ${rule.maxQty}`);
    if (rule.minSubtotalCents != null) {
      parts.push(`min subtotal ${formatCents(rule.minSubtotalCents)}`);
    }
    if (rule.buyQty != null) parts.push(`buy ${rule.buyQty}`);
    return parts.length > 0 ? parts.join(", ") : "none";
  }

  const parts: string[] = [];
  if (rule.benefitKind === "percent") {
    parts.push(`${(rule.percentBps ?? 0) / 100}% off`);
  } else if (rule.benefitKind === "amount") {
    parts.push(`${formatCents(rule.amountCents ?? 0)} off`);
  } else if (rule.benefitKind === "fixed_price") {
    parts.push(`set price ${formatCents(rule.fixedPriceCents ?? 0)}`);
  } else if (rule.benefitKind === "free") {
    parts.push("free");
  } else if (rule.benefitKind === "free_service") {
    parts.push(`free ${rule.freeSku ?? "—"}`);
  }
  if (rule.getQty != null) parts.push(`× ${rule.getQty}`);
  parts.push(`→ ${rule.applyTo ?? "each"}`);
  if (rule.maxDiscountCents != null) parts.push(`cap ${formatCents(rule.maxDiscountCents)}`);
  return parts.join(", ");
}
