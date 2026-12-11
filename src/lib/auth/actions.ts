"use server";

/**
 * Server actions for sign in, register, sign out and the one account write
 * the customer area offers here (choosing a default vehicle).
 *
 * Every action re-derives the caller from the session cookie. Nothing here
 * trusts a hidden field, an id in a form, or the client at all.
 *
 * Every export of this file is a POST endpoint, so it exports nothing but the
 * actions themselves; helpers live in ./sign-in.ts and ./register.ts.
 */

import { and, eq, ne, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { z } from "zod";

import type { AuthFormState } from "@/components/auth/form-state";
import { db, users, vehicles } from "@/db";
import { log } from "@/lib/platform/log";

import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  burnPasswordTiming,
  hashPassword,
  verifyPassword,
} from "./password";
import { sendVerificationEmail } from "./mail";
import { completeRegistration } from "./register";
import {
  createSession,
  destroyCurrentSession,
  isPrivilegedRole,
  isTwoFactorWaived,
  landingPathFor,
  requestClientIp,
  requestUserAgent,
  requireUser,
  safeNextPath,
  secondStepPath,
  type Role,
} from "./session";
import { adoptCart, forgetCart } from "./sign-in";
import { account as accountCaller, attempt, attemptFromIp, retryWording, unknownAccount } from "./throttle";

/* `AuthFormState` — what useActionState holds between submits — is declared in
   @/components/auth/form-state, because a "use server" module may export
   nothing but async functions. */

function fail(
  formError: string | null,
  fieldErrors: Record<string, string[]>,
  values: Record<string, string>,
): AuthFormState {
  return { formError, fieldErrors, values };
}

/* ────────────────────────────────────────────────────────────────────────────
   Schemas
   ──────────────────────────────────────────────────────────────────────────*/

const emailField = z
  .string()
  .trim()
  .min(1, "Enter your email address.")
  .max(254, "That email address is too long.")
  .toLowerCase()
  .pipe(z.email("That does not look like an email address."));

const loginSchema = z.object({
  email: emailField,
  // No length rule on the login form: telling an attacker the password policy
  // at the door is free information, and a legacy password may predate it.
  password: z.string().min(1, "Enter your password.").max(MAX_PASSWORD_LENGTH * 4),
});

const registerSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, "Enter your name.")
      .max(80, "That name is too long."),
    email: emailField,
    password: z
      .string()
      .min(MIN_PASSWORD_LENGTH, `Use at least ${MIN_PASSWORD_LENGTH} characters.`)
      .max(MAX_PASSWORD_LENGTH, "That password is too long."),
    confirm: z.string(),
    phone: z
      .string()
      .trim()
      .max(32, "That phone number is too long.")
      .optional()
      .transform((value) => (value ? value : null)),
    marketingOptIn: z.boolean(),
  })
  .refine((value) => value.password === value.confirm, {
    path: ["confirm"],
    message: "The two passwords do not match.",
  });

function text(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
}

/* ────────────────────────────────────────────────────────────────────────────
   Sign in
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * The one answer to every failed sign-in: unknown address, wrong password,
 * closed account, and an account whose address has not been confirmed yet.
 * The last must read the same as the others, or "register X with password P,
 * then sign in with P" would say whether X already had an account (P-045).
 */
const NO_MATCH =
  "That email and password do not match an account we can sign you in to. Just signed up? Open the link we emailed you first.";

function lockedOut(retryAfterSeconds: number, echo: Record<string, string>): AuthFormState {
  return fail(`Too many sign-in attempts. Try again ${retryWording(retryAfterSeconds)}.`, {}, echo);
}

export async function loginAction(
  _previous: AuthFormState,
  formData: FormData,
): Promise<AuthFormState> {
  const raw = { email: text(formData, "email"), password: text(formData, "password") };
  // The password is never echoed back into the form state.
  const echo = { email: raw.email };

  const parsed = loginSchema.safeParse(raw);
  if (!parsed.success) {
    return fail(null, z.flattenError(parsed.error).fieldErrors, echo);
  }

  const { email, password } = parsed.data;

  /* Two limits, both in the shared database counter (P-043): one per IP across
     every address it tries (password spraying), one per account across every
     IP trying it (a distributed guess at one password — the owner's, say).
     Both count every attempt, success or not, so parallel requests cannot
     slip past between a check and an increment. */
  const ipGate = await attemptFromIp("login-ip", await requestClientIp());
  if (!ipGate.allowed) return lockedOut(ipGate.retryAfterSeconds, echo);

  const [account] = await db
    .select({
      id: users.id,
      role: users.role,
      passwordHash: users.passwordHash,
      passwordSalt: users.passwordSalt,
      deletedAt: users.deletedAt,
      totpEnabledAt: users.totpEnabledAt,
      emailVerifiedAt: users.emailVerifiedAt,
    })
    .from(users)
    .where(eq(sql`lower(${users.email})`, email))
    .limit(1);

  // An address with no account gets an account-shaped bucket too, or the
  // lockout message would appear only for real accounts.
  const accountGate = await attempt(
    "login-account",
    account ? accountCaller(account.id) : unknownAccount(email),
  );
  if (!accountGate.allowed) return lockedOut(accountGate.retryAfterSeconds, echo);

  if (!account) {
    // Same wall-clock cost as a real account, so response time does not say
    // whether the email exists.
    await burnPasswordTiming(password);
    return fail(NO_MATCH, {}, echo);
  }

  if (!(await verifyPassword(password, account))) return fail(NO_MATCH, {}, echo);

  /* A closed account keeps its row, because the orders hanging off it are
     records the shop has to keep — but it can never sign in again. Checked
     AFTER the password so the wording cannot be used to discover which
     addresses once had accounts. (Its email is a tombstone anyway.) */
  if (account.deletedAt !== null) return fail(NO_MATCH, {}, echo);

  const role: Role = account.role === "owner" || account.role === "staff" ? account.role : "customer";

  /* A customer account is not finished until its address is confirmed with
     the emailed link AND this password (./links.ts). Until then it signs in
     to nothing, with the same words as a wrong password. The right password
     is proof enough of being the person who signed up, so a fresh link goes
     to the address after the response (capped per account, so this cannot
     flood the mailbox). Owner and staff accounts are made by the shop and
     answer to their second factor instead. */
  if (role === "customer" && account.emailVerifiedAt === null) {
    const userId = account.id;
    const address = await requestClientIp();
    after(async () => {
      try {
        const cap = await attempt("verify-resend", accountCaller(userId));
        if (cap.allowed) await sendVerificationEmail(userId, { ip: address });
      } catch (error) {
        log.error("auth.verify_resend_failed", error, { userId });
      }
    });
    return fail(NO_MATCH, {}, echo);
  }

  const now = Date.now();
  await db.update(users).set({ lastLoginAt: now, updatedAt: now }).where(eq(users.id, account.id));

  // Whatever this browser was signed in as before, it is not any more.
  await destroyCurrentSession();

  const next = safeNextPath(text(formData, "next"));

  /* Owner and staff: the password is only the first half. The session this
     makes can do nothing but reach the second step (decision 11). The hosted
     demo lets its seeded, never-enrolled admins straight in; production never
     does. */
  const totpEnabled = account.totpEnabledAt !== null;
  if (isPrivilegedRole(role) && !(isTwoFactorWaived() && !totpEnabled)) {
    await createSession(account.id, { mfaPending: true });
    revalidatePath("/", "layout");
    redirect(secondStepPath(totpEnabled, next));
  }

  await createSession(account.id);
  await adoptCart(account.id);

  // Drop the client-side router cache. Without this, pages rendered for the
  // signed-out visitor can still be served from the browser's cache after
  // signing in — which on a security boundary is the wrong default.
  revalidatePath("/", "layout");

  // Outside every try/catch: redirect signals by throwing, and a catch block
  // around it would swallow the navigation.
  redirect(next ?? landingPathFor(role));
}

/* ────────────────────────────────────────────────────────────────────────────
   Register
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * What every registration is told. True for a new address (a confirmation
 * link is on its way) and for an existing one (a "you already have an account"
 * note is on its way) — P-045. It promises no sign-in: a new account cannot
 * sign in until the link is used, which is what keeps the NEXT request from
 * telling the two cases apart either.
 */
const REGISTERED =
  "Check your email to finish. We have sent a message to that address. Open the link in it and enter the password you just chose to finish creating your account.";

export async function registerAction(
  _previous: AuthFormState,
  formData: FormData,
): Promise<AuthFormState> {
  const raw = {
    name: text(formData, "name"),
    email: text(formData, "email"),
    password: text(formData, "password"),
    confirm: text(formData, "confirm"),
    phone: text(formData, "phone"),
    marketingOptIn: formData.get("marketingOptIn") === "on",
  };
  const echo = {
    name: raw.name,
    email: raw.email,
    phone: raw.phone,
    marketingOptIn: raw.marketingOptIn ? "on" : "",
  };

  const parsed = registerSchema.safeParse(raw);
  if (!parsed.success) {
    return fail(null, z.flattenError(parsed.error).fieldErrors, echo);
  }

  const { name, email, password, phone, marketingOptIn } = parsed.data;

  /* A real person registers once. Five in an hour from one address is already
     somebody running a script, and unthrottled registration is how a mailing
     list gets stuffed with addresses that never asked for anything. Every
     registration counts, successful or not (P-044). */
  const address = await requestClientIp();
  const gate = await attemptFromIp("register", address);
  if (!gate.allowed) {
    return fail(
      `Too many accounts created from here. Try again ${retryWording(gate.retryAfterSeconds)}.`,
      {},
      echo,
    );
  }

  // The expensive part happens on every path, so the response time is the same.
  const credential = await hashPassword(password);
  const userAgent = await requestUserAgent();

  after(async () => {
    try {
      await completeRegistration({
        name,
        email,
        phone,
        marketingOptIn,
        credential,
        ip: address,
        userAgent,
      });
    } catch (error) {
      log.error("auth.register_failed", error);
    }
  });

  return { formError: null, fieldErrors: {}, values: { email }, notice: REGISTERED };
}

/* ────────────────────────────────────────────────────────────────────────────
   Sign out
   ──────────────────────────────────────────────────────────────────────────*/

export async function logoutAction(): Promise<void> {
  // Deletes the row as well as the cookie, so a copied cookie value is dead.
  await destroyCurrentSession();
  // And the basket: the next person at this browser is somebody else (P-047).
  await forgetCart();
  // Purge the router cache too, or the back button can still paint the
  // account pages this session just tore down.
  revalidatePath("/", "layout");
  redirect("/");
}

/* ────────────────────────────────────────────────────────────────────────────
   Account writes
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * Mark one saved vehicle as the default. The vehicle id comes off the form,
 * so the ownership check is part of the UPDATE's WHERE clause — a forged id
 * matches zero rows instead of moving somebody else's flag.
 *
 * In one transaction, target first (P-078): the others are cleared only once
 * the chosen row is known to be the caller's, so a stale or forged id can
 * never leave the account with no default.
 */
export async function setDefaultVehicleAction(formData: FormData): Promise<void> {
  const user = await requireUser();

  const parsed = z.coerce.number().int().positive().safeParse(text(formData, "vehicleId"));
  if (!parsed.success) return;

  const vehicleId = parsed.data;
  const now = Date.now();

  await db.transaction(async (tx) => {
    const chosen = await tx
      .update(vehicles)
      .set({ isDefault: true, updatedAt: now })
      .where(and(eq(vehicles.id, vehicleId), eq(vehicles.userId, user.id)))
      .returning({ id: vehicles.id });
    if (chosen.length === 0) return;

    await tx
      .update(vehicles)
      .set({ isDefault: false, updatedAt: now })
      .where(and(eq(vehicles.userId, user.id), ne(vehicles.id, vehicleId), eq(vehicles.isDefault, true)));
  });

  revalidatePath("/account/vehicles");
  revalidatePath("/account");
}
