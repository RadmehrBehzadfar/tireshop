import "server-only";

import { eq } from "drizzle-orm";

import { SHOP } from "@/components/shop/shop-info";
import { db, users } from "@/db";
import { queueEmail } from "@/lib/email/outbox";
import { shopAlertAddress } from "@/lib/email/providers";
import { log } from "@/lib/platform/log";

import { account as accountCaller, attempt, TOTP_FAILURE_ALERT_AT } from "./throttle";

/**
 * Telling the shop when somebody is guessing second-factor codes.
 *
 * A wrong code on /login/verify means the password was RIGHT: whoever is
 * typing it already has an owner's or a staff member's password. The per-
 * account limits (throttle.ts: `totp`, `totp-day`) keep the odds of guessing
 * a code tiny, but the password is the part that needs changing, and only a
 * person can do that. So the `TOTP_FAILURE_ALERT_AT`-th wrong code in a day
 * sends one operational email to the shop's alert address — once per window,
 * not once per guess — and logs a warning.
 *
 * Operational, not an auth email: it carries no credential, and it goes to
 * the shop, not to the account (for a staff account the owner is the one who
 * can act; for the owner it is their own inbox).
 */
export async function recordWrongSecondFactor(userId: number, now = Date.now()): Promise<{ alerted: boolean }> {
  const failures = await attempt("totp-failures", accountCaller(userId), now);
  if (failures.count !== TOTP_FAILURE_ALERT_AT) return { alerted: false };

  log.warn("auth.totp_failures_alert", { userId, failures: failures.count });
  try {
    const [row] = await db
      .select({ email: users.email, role: users.role })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!row) return { alerted: false };
    await queueEmail({
      kind: "integration_alert",
      to: shopAlertAddress() ?? SHOP.email,
      subject: `Repeated wrong sign-in codes on a ${row.role} login`,
      text: [
        `Somebody signed in to the ${row.role} login ${row.email} with the correct password,`,
        `then entered ${failures.count} wrong authenticator codes within a day.`,
        "",
        "If that was not the account's holder fumbling their phone, the password is known to",
        "someone else. Change it now: the holder can do so under Account > Security, or the",
        "owner can reset the login (for an owner account: npm run db:create-owner -- --force).",
        "Further code attempts on this login are already limited.",
      ].join("\n"),
      // One per account per window, however many more wrong codes follow.
      dedupeKey: `totp_failures:${userId}:${failures.resetAt}`,
    });
    return { alerted: true };
  } catch (error) {
    log.error("auth.totp_failures_alert_failed", error, { userId });
    return { alerted: false };
  }
}
