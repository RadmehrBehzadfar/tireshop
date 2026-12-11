/**
 * Vehicle fitment. Server-only.
 *
 * The whole table is 88 vehicles and 89 sizes, so the cascade is shipped to
 * the browser as one small array and the year → make → model → trim selects
 * resolve with no network round trip at all. Only the final "show me the
 * tires" step is a navigation, and that navigation is a real URL so the result
 * is shareable and the back button works.
 */

import { asc, eq, inArray, sql } from "drizzle-orm";
import { cache } from "react";

import { db, fitmentSizes, fitmentVehicles } from "@/db";

import { loadTires, ttlMemo, type CatalogueTire } from "./catalogue";

export type FitmentSizeEntry = {
  code: string;
  /** "all" | "front" | "rear" — a staggered car lists two. */
  position: string;
  oem: boolean;
};

export type FitmentEntry = {
  id: number;
  year: number;
  make: string;
  model: string;
  trim: string | null;
  sizes: FitmentSizeEntry[];
};

const TREE_TTL_MS = 60_000;

/* The table is static between deploys and seed runs, so a warm instance keeps
   it for a minute; see catalogue.ts for why the memo holds a promise. */
const tree = ttlMemo(TREE_TTL_MS, async (): Promise<FitmentEntry[]> => {
  const rows = await db
    .select({
      id: fitmentVehicles.id,
      year: fitmentVehicles.year,
      make: fitmentVehicles.make,
      model: fitmentVehicles.model,
      trim: fitmentVehicles.trim,
      code: fitmentSizes.sizeCode,
      position: fitmentSizes.position,
      oem: fitmentSizes.oem,
    })
    .from(fitmentVehicles)
    .leftJoin(fitmentSizes, eq(fitmentSizes.vehicleId, fitmentVehicles.id))
    .orderBy(
      asc(fitmentVehicles.make),
      asc(fitmentVehicles.model),
      asc(fitmentVehicles.year),
      // Said out loud: Postgres puts NULLs last in ascending order, SQLite put
      // them first. A NULL here is a vehicle with no sizes at all, one row.
      sql`${fitmentSizes.position} asc nulls last`,
      asc(fitmentSizes.sizeCode),
    );

  const byVehicle = new Map<number, FitmentEntry>();
  for (const row of rows) {
    let entry = byVehicle.get(row.id);
    if (!entry) {
      entry = { id: row.id, year: row.year, make: row.make, model: row.model, trim: row.trim, sizes: [] };
      byVehicle.set(row.id, entry);
    }
    if (row.code) {
      entry.sizes.push({ code: row.code, position: row.position ?? "all", oem: row.oem ?? true });
    }
  }
  return [...byVehicle.values()];
});

/** Every vehicle with its sizes. Cached per request, and for a minute per instance. */
export const loadFitmentTree = cache((): Promise<FitmentEntry[]> => tree.get());

/** Forget the memo, for tests and after the fitment table is reloaded. */
export function resetFitmentCache(): void {
  tree.reset();
}

export type VehicleSelection = {
  year: number | null;
  make: string | null;
  model: string | null;
  trim: string | null;
};

export function parseVehicleSelection(raw: Record<string, string | string[] | undefined>): VehicleSelection {
  const pick = (value: string | string[] | undefined): string | null => {
    const first = Array.isArray(value) ? value[0] : value;
    return first && first.length > 0 ? first : null;
  };
  const yearRaw = pick(raw.year);
  const year = yearRaw ? Number.parseInt(yearRaw, 10) : null;
  return {
    year: Number.isFinite(year) ? year : null,
    make: pick(raw.make),
    model: pick(raw.model),
    trim: pick(raw.trim),
  };
}

/** Vehicles matching however much of the cascade the shopper has filled in. */
export function selectVehicles(tree: FitmentEntry[], selection: VehicleSelection): FitmentEntry[] {
  return tree.filter(
    (entry) =>
      (selection.year == null || entry.year === selection.year) &&
      (selection.make == null || entry.make === selection.make) &&
      (selection.model == null || entry.model === selection.model) &&
      (selection.trim == null || (entry.trim ?? "") === selection.trim),
  );
}

export type ResolvedFitment = {
  vehicle: FitmentEntry;
  /** Front and rear are separate groups for a staggered car. */
  groups: { position: string; sizeCode: string; tires: CatalogueTire[] }[];
};

/** One vehicle resolved all the way through to in-catalogue SKUs. */
export async function resolveFitment(vehicle: FitmentEntry): Promise<ResolvedFitment> {
  const tires = await loadTires();
  const groups = vehicle.sizes.map((size) => ({
    position: size.position,
    sizeCode: size.code,
    tires: tires.filter((tire) => tire.sizeCode === size.code),
  }));
  return { vehicle, groups };
}

/** Direct size lookup, for people who already know what they run. */
export async function tiresForSize(sizeCode: string): Promise<CatalogueTire[]> {
  const tires = await loadTires();
  return tires.filter((tire) => tire.sizeCode === sizeCode);
}

/** Which vehicles in the fitment table run a given size. Shown under a size search. */
export async function vehiclesForSize(sizeCode: string): Promise<FitmentEntry[]> {
  const rows = await db
    .select({ vehicleId: fitmentSizes.vehicleId })
    .from(fitmentSizes)
    .where(eq(fitmentSizes.sizeCode, sizeCode));
  if (rows.length === 0) return [];
  const ids = new Set(rows.map((row) => row.vehicleId));
  const tree = await loadFitmentTree();
  return tree.filter((entry) => ids.has(entry.id));
}

/** Every size the catalogue actually stocks, for the size-search datalist. */
export async function stockedSizes(): Promise<string[]> {
  const tires = await loadTires();
  return [...new Set(tires.map((tire) => tire.sizeCode))].sort();
}

/** Sizes that appear in the fitment table, used to sanity-check a direct search. */
export async function fitmentSizeCodes(codes: string[]): Promise<Set<string>> {
  if (codes.length === 0) return new Set();
  const rows = await db
    .select({ code: fitmentSizes.sizeCode })
    .from(fitmentSizes)
    .where(inArray(fitmentSizes.sizeCode, codes));
  return new Set(rows.map((row) => row.code));
}
