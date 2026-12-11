/**
 * Category counts, entry prices and popular sizes. Server-only — reads the
 * catalogue, which reads the database.
 *
 * Kept apart from categories.ts so the client-side finder and menus can import
 * the category copy without dragging the database client into the browser
 * bundle. Server components load these numbers and pass them down as plain
 * props.
 *
 * Both loaders are React `cache()`d: the shop layout's menu and the home page
 * each ask for the summaries, and one request should compute them once (they
 * share loadTires' single read either way).
 */

import { cache } from "react";

import { loadTires } from "./catalogue";
import { CATEGORIES, categoryHref, type CategoryInfo } from "./categories";

export type CategorySummary = CategoryInfo & {
  href: string;
  /** Tires in this category with stock on the shelf. */
  inStock: number;
  /** Every active tire in the category, stocked or not. */
  total: number;
  /** Lowest per-tire price among stocked tires, falling back to the whole category. */
  fromCents: number | null;
  /** How many carry the three-peak mountain snowflake. */
  severeSnow: number;
};

export const loadCategorySummaries = cache(async (): Promise<CategorySummary[]> => {
  const tires = await loadTires();

  return CATEGORIES.map((category) => {
    const inCategory = tires.filter((tire) => tire.category === category.slug);
    const stocked = inCategory.filter((tire) => tire.stock > 0);
    const priced = stocked.length > 0 ? stocked : inCategory;

    return {
      ...category,
      href: categoryHref(category.slug),
      inStock: stocked.length,
      total: inCategory.length,
      fromCents:
        priced.length > 0 ? Math.min(...priced.map((tire) => tire.priceCents)) : null,
      severeSnow: inCategory.filter((tire) => tire.severeSnow).length,
    };
  });
});

/**
 * The sizes people actually buy, most-fitted first — offered as one-tap
 * shortcuts so nobody has to type a size they only half remember.
 */
export const loadPopularSizes = cache(async (limit: number = 8): Promise<string[]> => {
  const tires = await loadTires();
  const score = new Map<string, number>();
  for (const tire of tires) {
    if (tire.stock <= 0) continue;
    // Sales dominate; stock breaks ties so a well-stocked size outranks a thin one.
    score.set(tire.sizeCode, (score.get(tire.sizeCode) ?? 0) + tire.sold * 1000 + tire.stock);
  }
  return [...score.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([size]) => size);
});
