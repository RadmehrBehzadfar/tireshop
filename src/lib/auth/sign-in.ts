import "server-only";

import { CART_COOKIE, clearCartToken, writeCartToken } from "@/components/shop/cart";
import { log } from "@/lib/platform/log";
import { claimCartForUser } from "@/lib/cart/claim";
import { cookies } from "next/headers";

/**
 * What happens to the browser around a sign-in and a sign-out, shared by the
 * password, second-factor, reset and invite actions.
 *
 * A plain module, not "use server": every async export of a "use server" file
 * is a POST endpoint anyone can call, and "adopt this cart for user N" is not
 * something to hand the internet.
 */

/**
 * Attach whatever is in the cookie's basket to the account that just signed
 * in, and point the cookie at the resulting cart — or drop the cookie when it
 * named another customer's cart (P-047).
 *
 * Deliberately swallows everything. A basket is never a good enough reason to
 * fail a sign-in: if this cannot reconcile the two carts, the customer keeps
 * the one they can already see and nothing is lost.
 */
export async function adoptCart(userId: number): Promise<void> {
  try {
    const token = (await cookies()).get(CART_COOKIE)?.value ?? null;
    const outcome = await claimCartForUser(token, userId);

    if (outcome.clearCookie) {
      await clearCartToken();
      return;
    }
    if (!outcome.token || outcome.token === token) return;
    await writeCartToken(outcome.token);
  } catch (error) {
    log.error("auth.adopt_cart_failed", error, { userId });
  }
}

/**
 * Forget this browser's basket. At sign-out the cart cookie goes with the
 * session: on a shared computer or the shop's counter kiosk, the next person
 * must not open the previous customer's basket (P-047). The cart row itself
 * stays with its account, so it is still there when they sign in again.
 */
export async function forgetCart(): Promise<void> {
  try {
    await clearCartToken();
  } catch (error) {
    log.error("auth.clear_cart_cookie_failed", error);
  }
}
