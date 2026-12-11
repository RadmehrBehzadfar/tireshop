import "server-only";

import { desc, eq, inArray } from "drizzle-orm";

import {
  PRICE_BANDS,
  loadServices,
  loadTireBySku,
  queryCatalogue,
  type CatalogueParams,
  type CatalogueTire,
} from "@/components/shop/catalogue";
import { CATEGORIES, isCategorySlug } from "@/components/shop/categories";
import { loadFitmentTree, resolveFitment } from "@/components/shop/fitment";
import { categoryLabel, stockState } from "@/components/shop/format";
import { HOURS, SHOP } from "@/components/shop/shop-info";
import { normaliseSize } from "@/components/shop/size";
import { db, orderLines, orders } from "@/db";
import { formatCents } from "@/lib/money";

import type { ToolContext, ToolDefinition, ToolResult } from "./types";

/**
 * The assistant's entire reach into this business.
 *
 * ── WHY IT IS SHAPED LIKE THIS ──────────────────────────────────────────────
 * A model with database access is a prompt-injection surface, so the model
 * never writes a query. It picks a name from this allowlist and supplies
 * arguments that are coerced and clamped below before anything runs. The worst
 * a hostile turn can achieve is a legal tool called with legal arguments.
 *
 * Three rules hold across every tool here, without exception:
 *
 *   1. READ ONLY. Nothing in this file writes, books, reserves, prices a cart
 *      or sends anything. An assistant that can act needs a confirmation step
 *      in front of it, and that is a deliberate v2 decision, not an oversight.
 *
 *   2. IDENTITY IS NOT A PARAMETER. Account tools read `context.userId`, which
 *      comes from the session cookie in the route handler. There is no user id,
 *      email or order reference in any schema below that could widen a read to
 *      somebody else's records — the model cannot ask for another customer's
 *      orders because there is no way to express the request.
 *
 *   3. RESULTS ARE DATA. What a tool returns is rendered and reasoned over,
 *      never executed, never used to choose the next tool by name, and never
 *      allowed to become part of the system prompt.
 * ────────────────────────────────────────────────────────────────────────────
 */

/** Never hand the model more rows than it can usefully talk about. */
const MAX_ROWS = 6;
const MAX_ORDERS = 5;

/* ─────────────────────────────────────────────────────────── arg coercion ── */

/*
 * Models send "4", 4, and 4.0 for the same field, and occasionally null for an
 * omitted optional. These readers take whatever arrives and return something
 * sane or nothing at all; no tool below ever sees a raw argument.
 */

function readString(args: Record<string, unknown>, key: string): string | null {
  const value = args[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 120 ? trimmed : null;
}

function readInteger(args: Record<string, unknown>, key: string): number | null {
  const value = args[key];
  const parsed =
    typeof value === "number" ? value : typeof value === "string" ? Number.parseFloat(value) : NaN;
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

function readBoolean(args: Record<string, unknown>, key: string): boolean | null {
  const value = args[key];
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/* ────────────────────────────────────────────────────────────── shaping ── */

/**
 * One tire, flattened to what the assistant should actually say about it.
 *
 * Prices go out as formatted strings as well as cents: handing a model raw
 * integers is how "$1.79" and "17900 dollars" get said out loud. The formatted
 * value is the one the wording should use.
 */
function tireForModel(tire: CatalogueTire) {
  const stock = stockState(tire.stock);
  return {
    sku: tire.sku,
    name: tire.name,
    /* Null when the catalogue has no brand for it. Never a guess: calling an
       unbranded tire the house brand is a claim about who made it. */
    brand: tire.brandName ?? null,
    category: categoryLabel(tire.category),
    size: tire.sizeCode,
    loadSpeed:
      tire.loadIndex && tire.speedRating ? `${tire.loadIndex}${tire.speedRating}` : null,
    priceEach: formatCents(tire.priceCents),
    priceSetOfFour: formatCents(tire.priceCents * 4),
    wasPrice: tire.compareAtCents ? formatCents(tire.compareAtCents) : null,
    promotion: tire.badge?.label ?? null,
    stock: stock.label,
    inStock: tire.stock > 0,
    severeSnowRated: tire.severeSnow,
    runFlat: tire.runFlat,
    /** Relative link. The widget turns these into real links; the model quotes them. */
    href: `/tires/${encodeURIComponent(tire.sku)}`,
  };
}

function ok(summary: string, data: unknown): ToolResult {
  return { ok: true, summary, data };
}

function empty(summary: string, data: unknown): ToolResult {
  return { ok: false, summary, data };
}

/* ─────────────────────────────────────────────────────────────── tools ── */

const CATEGORY_SLUG_VALUES = CATEGORIES.map((category) => category.slug);

const searchTires: ToolDefinition = {
  name: "search_tires",
  description:
    "Search the shop's live tire catalogue by size, category, budget or snow rating. " +
    "Returns stock, price each and price for a set of four. Use this for any question " +
    "about what the shop sells, what a tire costs, or what is in stock right now.",
  trust: "public",
  parameters: {
    type: "object",
    properties: {
      size: {
        type: "string",
        description:
          'Tire size off the sidewall, e.g. "225/65R17". Loose spellings such as "2256517" are understood.',
      },
      category: {
        type: "string",
        description: "Narrow to one category of tire.",
        enum: CATEGORY_SLUG_VALUES,
      },
      maxPriceEach: {
        type: "integer",
        description: "Budget ceiling per tire, in whole dollars.",
        minimum: 1,
        maximum: 5000,
      },
      severeSnowOnly: {
        type: "boolean",
        description: "Only tires carrying the three-peak-mountain-snowflake symbol.",
      },
      inStockOnly: {
        type: "boolean",
        description: "Only tires on the shelf today. Defaults to true.",
      },
    },
  },
  async run(args): Promise<ToolResult> {
    const rawSize = readString(args, "size");
    const size = rawSize ? normaliseSize(rawSize) : null;

    /* A size the customer typed that cannot be parsed is worth saying out loud
       rather than quietly ignoring, or the assistant answers a question nobody
       asked and sounds confidently wrong. */
    if (rawSize && !size) {
      return empty(`"${rawSize}" is not a size I recognise`, {
        error: "unparseable_size",
        received: rawSize,
        hint: 'Sizes look like 225/65R17. Ask the customer to read the raised numbers off the tire sidewall.',
      });
    }

    const categoryArg = readString(args, "category");
    const category = categoryArg && isCategorySlug(categoryArg) ? categoryArg : null;

    const maxPriceDollars = readInteger(args, "maxPriceEach");
    const inStockOnly = readBoolean(args, "inStockOnly") ?? true;
    const severeSnow = readBoolean(args, "severeSnowOnly") ?? false;

    /* The catalogue filters by named price band, not an arbitrary ceiling, so
       a budget maps to the band it falls in and anything cheaper. Filtering the
       rows afterwards keeps the answer honest about the actual ceiling. */
    const params: CatalogueParams = {
      categories: category ? [category] : [],
      brandSlugs: [],
      rims: [],
      widths: [],
      aspects: [],
      price: null,
      severeSnow,
      inStock: inStockOnly,
      size,
      q: null,
      sort: "popular",
      page: 1,
    };

    const result = await queryCatalogue(params);
    let rows = result.rows;

    if (maxPriceDollars !== null) {
      const ceiling = clamp(maxPriceDollars, 1, 5000) * 100;
      rows = rows.filter((tire) => tire.priceCents <= ceiling);
    }

    const shown = rows.slice(0, MAX_ROWS);

    if (shown.length === 0) {
      return empty("No tires matched", {
        matched: 0,
        catalogueSize: result.catalogueSize,
        searched: { size, category, maxPriceDollars, severeSnow, inStockOnly },
        hint: "Say what was searched for, then offer to widen it — a different size, or ordering it in.",
      });
    }

    return ok(`Found ${rows.length} matching ${rows.length === 1 ? "tire" : "tires"}`, {
      matched: rows.length,
      showing: shown.length,
      searched: { size, category, maxPriceDollars, severeSnow, inStockOnly },
      tires: shown.map(tireForModel),
    });
  },
};

const getTireDetail: ToolDefinition = {
  name: "get_tire_detail",
  description:
    "Full detail for one tire by its SKU: warranty, treadwear grades, features and " +
    "stock. Use after search_tires when the customer asks about a specific tire.",
  trust: "public",
  parameters: {
    type: "object",
    properties: {
      sku: { type: "string", description: "The SKU exactly as search_tires returned it." },
    },
    required: ["sku"],
  },
  async run(args): Promise<ToolResult> {
    const sku = readString(args, "sku");
    if (!sku) return empty("No SKU given", { error: "missing_sku" });

    const tire = await loadTireBySku(sku);
    if (!tire) {
      return empty(`No tire with SKU ${sku}`, {
        error: "not_found",
        sku,
        hint: "Do not guess. Run search_tires again and quote a SKU it returned.",
      });
    }

    return ok(`Read ${tire.name}`, {
      ...tireForModel(tire),
      blurb: tire.blurb,
      features: tire.features,
      warrantyKm: tire.warrantyKm,
      treadwearGrade: tire.utqgTreadwear,
      tractionGrade: tire.utqgTraction,
      temperatureGrade: tire.utqgTemperature,
      mudAndSnow: tire.mudSnow,
      suitsVehicleTypes: tire.vehicleTypes,
    });
  },
};

const fitmentLookup: ToolDefinition = {
  name: "fitment_lookup",
  description:
    "Find which tire sizes fit a vehicle, and what the shop stocks in those sizes. " +
    "Use whenever the customer names a car rather than a size.",
  trust: "public",
  parameters: {
    type: "object",
    properties: {
      year: { type: "integer", description: "Model year, e.g. 2019.", minimum: 1980, maximum: 2100 },
      make: { type: "string", description: 'Manufacturer, e.g. "Honda".' },
      model: { type: "string", description: 'Model, e.g. "Civic".' },
    },
    required: ["make", "model"],
  },
  async run(args): Promise<ToolResult> {
    const make = readString(args, "make");
    const model = readString(args, "model");
    const year = readInteger(args, "year");

    if (!make || !model) return empty("Need a make and model", { error: "missing_vehicle" });

    const tree = await loadFitmentTree();
    const lower = (value: string) => value.toLowerCase();

    let matches = tree.filter(
      (entry) => lower(entry.make) === lower(make) && lower(entry.model).includes(lower(model)),
    );
    if (year !== null) {
      const exact = matches.filter((entry) => entry.year === year);
      /* A year we do not carry is not a dead end: sizes rarely move between
         model years, so fall back to the same model and say which year the
         answer actually came from. */
      if (exact.length > 0) matches = exact;
    }

    if (matches.length === 0) {
      return empty(`No fitment on file for ${make} ${model}`, {
        error: "not_found",
        searched: { year, make, model },
        hint:
          "Say the vehicle is not in the fitment table, then ask them to read the size off the " +
          "sidewall or the sticker in the driver's door jamb.",
      });
    }

    const vehicle = matches[0];
    const resolved = await resolveFitment(vehicle);

    return ok(`${vehicle.year} ${vehicle.make} ${vehicle.model}`, {
      vehicle: {
        year: vehicle.year,
        make: vehicle.make,
        model: vehicle.model,
        trim: vehicle.trim,
        matchedExactYear: year === null ? null : vehicle.year === year,
      },
      fitments: resolved.groups.map((group) => ({
        position: group.position,
        size: group.sizeCode,
        stockedCount: group.tires.length,
        tires: group.tires.slice(0, MAX_ROWS).map(tireForModel),
      })),
      otherYearsOnFile: matches.slice(1, 4).map((entry) => entry.year),
    });
  },
};

const servicePricing: ToolDefinition = {
  name: "service_pricing",
  description:
    "What the shop charges for fitting, balancing, seasonal storage and changeovers, " +
    "with the unit each price is quoted in. Use for any 'how much to...' question " +
    "that is about work rather than about a tire.",
  trust: "public",
  parameters: { type: "object", properties: {} },
  async run(): Promise<ToolResult> {
    const services = await loadServices();
    if (services.length === 0) return empty("No services listed", { services: [] });

    return ok(`Read ${services.length} services`, {
      services: services.map((service) => ({
        name: service.name,
        price: formatCents(service.priceCents),
        per: service.unit,
        description: service.blurb,
        bookableOnline: service.sellableOnline,
      })),
      note: "Prices exclude HST. Tire purchases also carry a provincial eco fee per tire.",
    });
  },
};

const shopDetails: ToolDefinition = {
  name: "shop_details",
  description:
    "The shop's address, phone number, opening hours and service area. Use for " +
    "'where are you', 'when are you open', 'do you cover my area'.",
  trust: "public",
  parameters: { type: "object", properties: {} },
  async run(): Promise<ToolResult> {
    return ok("Read shop details", {
      name: SHOP.legalName,
      established: SHOP.established,
      address: `${SHOP.street}, ${SHOP.city}, ${SHOP.province} ${SHOP.postalCode}`,
      phone: SHOP.phone,
      email: SHOP.email,
      serviceArea: SHOP.serviceArea,
      hours: HOURS.map((entry) => ({ days: entry.days, open: entry.open })),
    });
  },
};

const myRecentOrders: ToolDefinition = {
  name: "my_recent_orders",
  description:
    "The signed-in customer's own recent orders, with status and what was on them. " +
    "Only works when they are signed in, and only ever returns their own orders.",
  trust: "account",
  parameters: { type: "object", properties: {} },
  async run(_args, context: ToolContext): Promise<ToolResult> {
    /* Belt as well as braces. The registry already refuses to expose an
       `account` tool to a signed-out turn, but this read is the one place in
       the assistant that touches customer records, so it re-checks rather than
       trusting a caller to have done it. */
    if (context.userId === null) {
      return empty("Not signed in", {
        error: "not_signed_in",
        hint: "Ask them to sign in at /login, then offer to look again.",
      });
    }

    const rows = await db
      .select({
        id: orders.id,
        reference: orders.reference,
        status: orders.status,
        placedAt: orders.createdAt,
        totalCents: orders.totalCents,
        fulfilment: orders.fulfilment,
      })
      .from(orders)
      .where(eq(orders.userId, context.userId)) // ← the whole security boundary
      .orderBy(desc(orders.createdAt))
      .limit(MAX_ORDERS);

    if (rows.length === 0) {
      return empty("No orders on this account", { orders: [] });
    }

    const lines = await db
      .select({ orderId: orderLines.orderId, name: orderLines.name, quantity: orderLines.qty })
      .from(orderLines)
      .where(inArray(orderLines.orderId, rows.map((order) => order.id)));
    const byOrder = new Map<number, { name: string; quantity: number }[]>();
    for (const line of lines) {
      const bucket = byOrder.get(line.orderId);
      if (bucket) bucket.push({ name: line.name, quantity: line.quantity });
      else byOrder.set(line.orderId, [{ name: line.name, quantity: line.quantity }]);
    }

    return ok(`Read ${rows.length} of your orders`, {
      orders: rows.map((order) => ({
        reference: order.reference,
        status: order.status,
        placed: new Date(order.placedAt).toISOString().slice(0, 10),
        total: formatCents(order.totalCents),
        fulfilment: order.fulfilment,
        items: (byOrder.get(order.id) ?? []).slice(0, 6),
        href: "/account/orders",
      })),
    });
  },
};

/* ───────────────────────────────────────────────────────────── registry ── */

const ALL_TOOLS: readonly ToolDefinition[] = [
  searchTires,
  getTireDetail,
  fitmentLookup,
  servicePricing,
  shopDetails,
  myRecentOrders,
];

/**
 * The tools a given turn is allowed to use.
 *
 * An account tool is not merely refused when nobody is signed in — it is never
 * described to the model at all. A tool the model cannot see is a tool it
 * cannot be talked into reaching for, and it stops the assistant offering to
 * look up orders for a visitor who then has to be told no.
 */
export function toolsFor(context: ToolContext): ToolDefinition[] {
  return ALL_TOOLS.filter((tool) => tool.trust === "public" || context.userId !== null);
}

/** Short present-tense label for the "working" line in the widget. */
export const TOOL_LABELS: Record<string, string> = {
  search_tires: "Searching the catalogue",
  get_tire_detail: "Reading the spec sheet",
  fitment_lookup: "Checking fitment",
  service_pricing: "Checking service prices",
  shop_details: "Checking the shop details",
  my_recent_orders: "Looking up your orders",
};

export function toolLabel(name: string): string {
  return TOOL_LABELS[name] ?? "Working";
}

/*
 * There is deliberately no lookup-by-name over ALL_TOOLS: a provider resolves a
 * model's call against the list toolsFor() gave it for this turn, so a name
 * the turn was not offered cannot be run by asking for it.
 */

/**
 * Exported for src/lib/chat/__tests__/tools.test.mjs, which asserts the trust
 * tiers have not drifted: the customer-data tools are `account`, a signed-out
 * turn is offered none of them, and my_recent_orders reads only the caller's.
 */
export const TOOL_REGISTRY = ALL_TOOLS;
export const PRICE_BAND_COUNT = PRICE_BANDS.length;
