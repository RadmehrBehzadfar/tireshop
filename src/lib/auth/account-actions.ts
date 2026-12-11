"use server";

/**
 * Everything a signed-in customer can do to their own account.
 *
 * Every action re-derives the caller from the session cookie with
 * `requireUser()`. Nothing here trusts a hidden field, an id in a form, or the
 * client at all — where an id does arrive from a form (a session to revoke),
 * the ownership check is part of the WHERE clause, so a forged id matches zero
 * rows instead of touching somebody else's data.
 *
 * Every export of this file is a POST endpoint: actions only. The data export
 * is src/lib/account/export.ts, served by the /account/data route.
 */

import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { z } from "zod";

import type { AuthFormState } from "@/components/auth/form-state";
import { SHOP } from "@/components/shop/shop-info";
import { db, users } from "@/db";
import { closeAccount, closureBlockers, isBlocked } from "@/lib/account/closure";
import { SERVICE_REMINDER_WORDING_V1, recordConsent } from "@/lib/compliance/consent";
import { eraseEmailsTo } from "@/lib/email/outbox";
import { log } from "@/lib/platform/log";

import { accountClosedLetter, passwordChangedLetter, sendLetter, sendVerificationEmail } from "./mail";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, hashPassword, verifyPassword } from "./password";
import {
  currentSessionId,
  destroyCurrentSession,
  destroySessionById,
  destroySessionsForUser,
  isPrivilegedRole,
  requestClientIp,
  requestUserAgent,
  requireUser,
} from "./session";
import { forgetCart } from "./sign-in";
import { account as accountCaller, attempt, retryWording } from "./throttle";
import { retireAuthTokens } from "./tokens";

function fail(
  formError: string | null,
  fieldErrors: Record<string, string[]>,
  values: Record<string, string> = {},
): AuthFormState {
  return { formError, fieldErrors, values };
}

function ok(notice: string): AuthFormState {
  return { formError: null, fieldErrors: {}, values: {}, notice };
}

function text(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
}

/* ────────────────────────────────────────────────────────────── profile ── */

const profileSchema = z.object({
  name: z.string().trim().min(2, "Tell us what to call you.").max(120),
  phone: z
    .string()
    .trim()
    .max(40)
    .refine((value) => value === "" || /[0-9]{7,}/.test(value.replace(/[^0-9]/g, "")), {
      message: "That does not look like a phone number.",
    }),
  city: z.string().trim().max(80),
  marketingOptIn: z.boolean(),
});

/**
 * Name, phone, city and the swap-reminder box.
 *
 * Email is NOT here on purpose: changing the address on an account is a
 * security event that needs the new mailbox proved before it takes effect.
 * The shop starts that (issueEmailChange in ./mail.ts); the customer confirms
 * it from the new mailbox.
 *
 * A change to the reminder box is recorded as a `service_reminders` consent
 * event under the wording the form shows (SERVICE_REMINDER_WORDING_V1, CASL),
 * in the same transaction as the profile write. The box's starting state is
 * users.marketingOptIn, the reminder's cache, which every reminder event —
 * an unsubscribe link and a staff opt-out included — keeps in step.
 */
export async function updateProfileAction(
  _previous: AuthFormState,
  formData: FormData,
): Promise<AuthFormState> {
  const user = await requireUser();

  const raw = {
    name: text(formData, "name"),
    phone: text(formData, "phone"),
    city: text(formData, "city"),
    marketingOptIn: formData.get("marketingOptIn") === "on",
  };

  const parsed = profileSchema.safeParse(raw);
  if (!parsed.success) {
    return fail(null, z.flattenError(parsed.error).fieldErrors, {
      name: raw.name,
      phone: raw.phone,
      city: raw.city,
      marketingOptIn: raw.marketingOptIn ? "on" : "",
    });
  }

  const now = Date.now();
  const [ip, userAgent] = [await requestClientIp(), await requestUserAgent()];

  await db.transaction(async (tx) => {
    const [current] = await tx
      .select({ email: users.email, marketingOptIn: users.marketingOptIn })
      .from(users)
      .where(eq(users.id, user.id))
      .limit(1)
      .for("update");
    if (!current) return;

    await tx
      .update(users)
      .set({
        name: parsed.data.name,
        phone: parsed.data.phone || null,
        city: parsed.data.city || null,
        updatedAt: now,
      })
      .where(eq(users.id, user.id));

    if (current.marketingOptIn !== parsed.data.marketingOptIn) {
      // recordConsent also sets users.marketingOptIn, so the flag and its evidence cannot disagree.
      await recordConsent(
        {
          userId: user.id,
          email: current.email,
          kind: "service_reminders",
          action: parsed.data.marketingOptIn ? "granted" : "withdrawn",
          source: "account",
          wording: SERVICE_REMINDER_WORDING_V1,
          ip,
          userAgent,
        },
        tx,
      );
    }
  });

  revalidatePath("/account", "layout");
  return ok("Saved.");
}

/* ──────────────────────────────────────────────────────── verification ── */

/** Send the confirm-your-email link again. */
export async function resendVerificationAction(): Promise<AuthFormState> {
  const user = await requireUser();

  const [row] = await db.select({ verified: users.emailVerifiedAt }).from(users).where(eq(users.id, user.id)).limit(1);
  if (row?.verified) return ok("Your email address is already confirmed.");

  const gate = await attempt("verify-resend", accountCaller(user.id));
  if (!gate.allowed) {
    return fail(`We have sent a few already. Try again ${retryWording(gate.retryAfterSeconds)}.`, {});
  }

  const result = await sendVerificationEmail(user.id, { ip: await requestClientIp() });
  if (!result.sent) {
    return fail("We could not send it just now. Try again in a few minutes, or call the shop.", {});
  }
  return ok(`A new link is on its way to ${user.email}. It lasts 48 hours.`);
}

/* ───────────────────────────────────────────────────────────── password ── */

const passwordSchema = z
  .object({
    current: z.string().min(1, "Enter your current password."),
    password: z
      .string()
      .min(MIN_PASSWORD_LENGTH, `At least ${MIN_PASSWORD_LENGTH} characters.`)
      .max(MAX_PASSWORD_LENGTH),
    confirm: z.string(),
  })
  .refine((value) => value.password === value.confirm, {
    path: ["confirm"],
    message: "Those two do not match.",
  })
  .refine((value) => value.password !== value.current, {
    path: ["password"],
    message: "That is the password you already have.",
  });

/**
 * Change the password from inside the account.
 *
 * Requires the current one, which is what stops a borrowed unlocked laptop
 * becoming a permanent account takeover. On success, in one transaction:
 * every OTHER session is destroyed and this one kept, and every outstanding
 * reset link is retired (P-077) — a link leaked before the change must not
 * undo it.
 */
export async function changePasswordAction(
  _previous: AuthFormState,
  formData: FormData,
): Promise<AuthFormState> {
  const user = await requireUser();

  const gate = await attempt("password-change", accountCaller(user.id));
  if (!gate.allowed) {
    return fail(`Too many attempts. Try again ${retryWording(gate.retryAfterSeconds)}.`, {});
  }

  const parsed = passwordSchema.safeParse({
    current: text(formData, "current"),
    password: text(formData, "password"),
    confirm: text(formData, "confirm"),
  });
  if (!parsed.success) {
    return fail(null, z.flattenError(parsed.error).fieldErrors);
  }

  const [account] = await db
    .select({
      email: users.email,
      name: users.name,
      passwordHash: users.passwordHash,
      passwordSalt: users.passwordSalt,
    })
    .from(users)
    .where(eq(users.id, user.id))
    .limit(1);

  if (!account || !(await verifyPassword(parsed.data.current, account))) {
    return fail(null, { current: ["That is not your current password."] });
  }

  const credential = await hashPassword(parsed.data.password);
  const now = Date.now();
  const here = await currentSessionId();

  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({ passwordHash: credential.passwordHash, passwordSalt: credential.passwordSalt, updatedAt: now })
      .where(eq(users.id, user.id));
    await retireAuthTokens(user.id, { purposes: ["password_reset"], tx, now });
    await destroySessionsForUser(user.id, { exceptSessionId: here, tx });
  });

  after(async () => {
    await sendLetter("password_changed", account.email, passwordChangedLetter(account.name, "account"), {
      userId: user.id,
    });
  });

  revalidatePath("/account", "layout");
  return ok("Password changed. Everything else has been signed out.");
}

/* ───────────────────────────────────────────────────────────── sessions ── */

/**
 * Sign one other device out.
 *
 * The id comes off the form, so `destroySessionById` takes the user id too and
 * matches on both — a forged id belongs to nobody and deletes nothing.
 */
export async function revokeSessionAction(formData: FormData): Promise<void> {
  const user = await requireUser();

  const parsed = z.coerce.number().int().positive().safeParse(text(formData, "sessionId"));
  if (!parsed.success) return;

  await destroySessionById(parsed.data, user.id);
  revalidatePath("/account/security");
}

/** Sign out everywhere, including here. Ends with the visitor signed out and the basket cookie gone. */
export async function signOutEverywhereAction(): Promise<void> {
  const user = await requireUser();
  await destroySessionsForUser(user.id);
  await destroyCurrentSession();
  await forgetCart();
  revalidatePath("/", "layout");
  redirect("/login?signedOut=everywhere");
}

/* ────────────────────────────────────────────────────── closing the account ── */

const closeSchema = z.object({
  password: z.string().min(1, "Enter your password to confirm."),
  confirm: z.literal("CLOSE", {
    message: "Type CLOSE in capitals to confirm.",
  }),
});

/**
 * Close the account. What is erased and what is kept, and why, is written out
 * in src/lib/account/closure.ts; the whole erasure is one transaction there,
 * sessions included, so a failure leaves the account exactly as it was
 * (P-011).
 *
 * The closing notice goes to the address the account HAD, after the closure
 * has committed — so it is never sent for a closure that did not happen — and
 * its outbox row is then erased like every other row to that address.
 */
export async function closeAccountAction(
  _previous: AuthFormState,
  formData: FormData,
): Promise<AuthFormState> {
  const user = await requireUser();

  /* Closure is for customers. An owner or staff login is the shop's, not a
     person's shopping account: erasing it from this form would lock the shop
     out of its own back office (the last owner) or erase an employee's audit
     identity. The owner removes staff logins from the admin side. */
  if (isPrivilegedRole(user.role)) {
    return fail("Shop staff and owner logins are not closed from here. The owner removes them from the back office.", {});
  }

  const gate = await attempt("account-delete", accountCaller(user.id));
  if (!gate.allowed) {
    return fail(`Too many attempts. Try again ${retryWording(gate.retryAfterSeconds)}.`, {});
  }

  const parsed = closeSchema.safeParse({
    password: text(formData, "password"),
    confirm: text(formData, "confirm"),
  });
  if (!parsed.success) {
    return fail(null, z.flattenError(parsed.error).fieldErrors);
  }

  const [account] = await db
    .select({ passwordHash: users.passwordHash, passwordSalt: users.passwordSalt })
    .from(users)
    .where(eq(users.id, user.id))
    .limit(1);

  if (!account || !(await verifyPassword(parsed.data.password, account))) {
    return fail(null, { password: ["That is not your password."] });
  }

  const blockers = await closureBlockers(user.id);
  if (blockers.storageSets > 0) {
    return fail(
      `We are still holding a set of your tires. Closing the account would lose track of whose they are, so give the shop a ring on ${SHOP.phone} and they will sort the tires out and close the account for you.`,
      {},
    );
  }
  if (isBlocked(blockers)) {
    const which = blockers.openOrderReferences[0];
    return fail(
      `${which ? `Order ${which} is` : "An appointment is"} still in progress, and the shop needs your details to finish it. Once it is done you can close the account here — or call the shop on ${SHOP.phone}.`,
      {},
    );
  }

  const result = await closeAccount(user.id);
  if (!result.ok) {
    return fail(`Something is still in progress on your account. Call the shop on ${SHOP.phone} and they will close it for you.`, {});
  }

  log.info("auth.account_closed", { userId: user.id, ordersDeidentified: result.erasedOrderIds.length });

  const { formerEmail, formerName } = result;
  after(async () => {
    await sendLetter("account_closed", formerEmail, accountClosedLetter(formerName), { userId: user.id });
    try {
      // The notice's own outbox row still names the address. Not for long.
      await eraseEmailsTo(formerEmail);
    } catch (error) {
      log.error("auth.closure_notice_erase_failed", error, { userId: user.id });
    }
  });

  // The rows are gone already (same transaction); these clear the browser.
  await destroyCurrentSession();
  await forgetCart();
  revalidatePath("/", "layout");
  redirect("/?closed=1");
}
