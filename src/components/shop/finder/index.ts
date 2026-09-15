/**
 * The tire finder. Safe to import from server or client components: every
 * module here is either client-marked ("use client") or free of hooks that
 * need the browser, and none of them import the database.
 *
 * Data comes in as plain props from server-only loaders:
 *   loadFitmentTree()        → tree
 *   loadCategorySummaries()  → categories
 *   loadPopularSizes()       → popularSizes
 */

export { TireFinder } from "./TireFinder";
export type { FinderTab, TireFinderProps } from "./TireFinder";

export { CategoryGrid } from "./CategoryGrid";
export type { CategoryGridProps } from "./CategoryGrid";

export { TireChooser } from "./TireChooser";
export type { TireChooserProps } from "./TireChooser";

export { useVehicleCascade } from "./useVehicleCascade";
export type {
  RequiredVehicleField,
  VehicleCascade,
  VehicleField,
  VehicleValues,
} from "./useVehicleCascade";

export { VehicleFields, useVehicleForm } from "./VehicleFields";
export type { VehicleForm } from "./VehicleFields";

export { VehicleSearch } from "./VehicleSearch";
export type { VehicleSearchProps } from "./VehicleSearch";

export { SizeSearch } from "./SizeSearch";
export type { SizeSearchProps } from "./SizeSearch";
