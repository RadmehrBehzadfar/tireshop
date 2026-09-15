import "server-only";

/**
 * Server-only entry point for the Kaissa integration.
 *
 * Client components must not import this barrel. They may import the pure
 * helpers directly: ./money, ./badge, ./status, and `import type` from ./types.
 * The connection itself (kaissaConnection) is deliberately not re-exported.
 */

export {
  KaissaError,
  kaissa,
  kaissaHealth,
  fetchCatalogPage,
  fetchCatalogProduct,
  fetchAvailabilityRows,
  postOrder,
  fetchOrder,
  logKaissaFailure,
  distinctSkus,
} from "./client";
export type { CatalogQuery } from "./client";

export { availabilityForDisplay, availabilityFresh, toLiveAvailability, unknownAvailability } from "./availability";
export type { LiveAvailability } from "./availability";

export { centsFromKaissa, kaissaAmount } from "./money";
export { availabilityBadge, maxOrderQty, LOW_STOCK_THRESHOLD } from "./badge";
export type { AvailabilityLike } from "./badge";
export { kaissaStatusLabel } from "./status";
export type { StatusLabel, StatusTone } from "./status";

export { isKaissaEnabled, shopSettings, configProblems } from "./config";
export type { ShopSettings } from "./config";

export { KAISSA_LIMITS } from "./types";
export type * from "./types";
