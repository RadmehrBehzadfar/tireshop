/**
 * The seam between the storefront and the two modules other streams own.
 *
 * Every shop file imports `priceCart` and `getSession` from here rather than
 * reaching across directly, so if either contract moves there is exactly one
 * file to change instead of a dozen.
 *
 *   src/lib/promotions/engine.ts  — owned by the promotions stream
 *   src/lib/auth/session.ts       — owned by the auth stream
 *
 * Both signatures are fixed by the shared contract in the brief.
 */

import { priceCart } from "@/lib/promotions/engine";
import type {
  AppliedDiscount,
  CartLineInput,
  PriceResult,
  PricedLine,
} from "@/lib/promotions/engine";
import { getSession } from "@/lib/auth/session";
import type { Role, SessionUser } from "@/lib/auth/session";

export { priceCart, getSession };
export type {
  AppliedDiscount,
  CartLineInput,
  PriceResult,
  PricedLine,
  Role,
  SessionUser,
};
