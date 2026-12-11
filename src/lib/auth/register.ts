import "server-only";

import { eq, sql } from "drizzle-orm";

import { db, users } from "@/db";
import { SERVICE_REMINDER_WORDING_V1, recordConsent } from "@/lib/compliance/consent";
import { log } from "@/lib/platform/log";

import { accountExistsLetter, sendLetter, verifyEmailLetter } from "./mail";
import type { StoredCredential } from "./password";
import { account as accountCaller, attempt } from "./throttle";
import { authLink, issueAuthToken } from "./tokens";

/**
 * The work behind the sign-up form, run AFTER the form has answered.
 *
 * ── WHY AFTER ───────────────────────────────────────────────────────────────
 * Registration must not say whether an address already has an account
 * (P-045) — not in words, and not in how long it takes. So the action does the
 * same things on every path (validate, count the attempt, hash the password),
 * answers "check your email to finish", and hands this function the rest.
 * Only the mailbox learns which case it was:
 *
 *   new address       an account is created (unverified), the reminder box's
 *                     answer recorded either way, and a confirmation link sent;
 *   existing address  nothing is created or changed, and the holder gets a
 *                     "somebody tried to register with your address — sign in
 *                     or reset" email instead.
 *
 * A new account cannot sign in until it is confirmed with the emailed link
 * AND the password chosen here (./links.ts). That is what keeps the NEXT
 * request from telling the two cases apart: "register X with password P,
 * then sign in as X with P" fails the same way whether X was free or taken.
 * Anybody can still shop as a guest in the meantime. Confirmation is also the
 * gate for seeing guest orders placed under the address, and the one any
 * future marketing send must check.
 * ────────────────────────────────────────────────────────────────────────────
 */

export type Registration = {
  name: string;
  email: string;
  phone: string | null;
  marketingOptIn: boolean;
  credential: StoredCredential;
  ip: string | null;
  userAgent: string | null;
};

export type RegistrationResult = { created: true; userId: number } | { created: false; userId: number | null };

/** Postgres unique violation: somebody registered the same address a moment ago. */
function isUniqueViolation(error: unknown): boolean {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  const code = (error as { code?: unknown } | null)?.code ?? cause?.code;
  return code === "23505";
}

export async function completeRegistration(input: Registration, now = Date.now()): Promise<RegistrationResult> {
  const email = input.email.trim().toLowerCase();

  const [existing] = await db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(eq(sql`lower(${users.email})`, email))
    .limit(1);

  if (existing) {
    /* Per recipient, whatever IP asks: the sign-up form must not become a way
       to flood a customer's inbox with "you already have an account". */
    const cap = await attempt("register-notice", accountCaller(existing.id), now);
    if (!cap.allowed) {
      log.info("auth.register_notice_capped", { userId: existing.id });
      return { created: false, userId: existing.id };
    }
    // Sent as `verify_email`: it is the auth mail a sign-up produces, and it carries no link.
    await sendLetter("verify_email", existing.email, accountExistsLetter(existing.name), { userId: existing.id });
    return { created: false, userId: existing.id };
  }

  let created: { userId: number; token: string; tokenId: number };
  try {
    created = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(users)
        .values({
          email,
          name: input.name,
          passwordHash: input.credential.passwordHash,
          passwordSalt: input.credential.passwordSalt,
          // Role is hardcoded, never taken from the form. A registration
          // endpoint that reads a role out of a POST body is how a shop gets
          // an owner account it did not create.
          role: "customer",
          accountType: "retail",
          phone: input.phone,
          // Set by recordConsent below, with its evidence, or not at all.
          marketingOptIn: false,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: users.id });
      const userId = row!.id;

      /* CASL: the proof of consent is the event — when, how, and the exact
         words — not the boolean. Same transaction, so neither exists without
         the other. The swap reminder is opt-out (see compliance/consent.ts),
         so a box LEFT CLEAR is the answer that most needs writing down: it is
         recorded as a withdrawal, and it also outranks an older row under the
         address (a closed account's suppression, a guest unsubscribe) by
         being newer. recordConsent sets users.marketingOptIn to match. */
      await recordConsent(
        {
          userId,
          email,
          kind: "service_reminders",
          action: input.marketingOptIn ? "granted" : "withdrawn",
          source: "register",
          wording: SERVICE_REMINDER_WORDING_V1,
          ip: input.ip,
          userAgent: input.userAgent,
        },
        tx,
      );

      const issued = await issueAuthToken(
        { userId, purpose: "verify_email", targetEmail: email, ip: input.ip, now },
        tx,
      );
      return { userId, token: issued.token, tokenId: issued.tokenId };
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      // Two submissions of the same address at once. The first one's email is on its way.
      log.info("auth.register_race", {});
      return { created: false, userId: null };
    }
    throw error;
  }

  const link = authLink("verify_email", created.token);
  if (!link) {
    log.error("auth.no_site_origin", undefined, { purpose: "verify_email", userId: created.userId });
    return { created: true, userId: created.userId };
  }
  await sendLetter("verify_email", email, verifyEmailLetter(input.name, link), {
    userId: created.userId,
    dedupeKey: `verify_email:${created.tokenId}`,
  });
  return { created: true, userId: created.userId };
}
