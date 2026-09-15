"use server";

/**
 * Server actions for sign in, register, sign out and the one account write
 * the customer area offers (choosing a default vehicle).
 *
 * Every action re-derives the caller from the session cookie. Nothing here
 * trusts a hidden field, an id in a form, or the client at all.
 */

import { and, eq, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";

import type { AuthFormState } from "@/components/auth/form-state";
import { db, users, vehicles } from "@/db";
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  burnPasswordTiming,
  hashPassword,
  verifyPassword,
} from "@/lib/auth/password";
import {
  createSession,
  destroyCurrentSession,
  landingPathFor,
  requestIp,
  requireUser,
  safeNextPath,
  type Role,
} from "@/lib/auth/session";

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
   Login rate limiting

   In-process, deliberately: this is a single-node demo running off one SQLite
   file, so a Map is the honest implementation and a Redis dependency would be
   theatre. Behind more than one instance this must move to shared storage —
   ten attempts per instance is not ten attempts.

   Keyed on email + IP together so that one attacker cannot lock a real
   customer out of their own account by hammering it from elsewhere, and one
   IP cannot walk the whole user list from a single address.
   ──────────────────────────────────────────────────────────────────────────*/

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
/** Cap on distinct keys held, so a flood of unique emails cannot grow the map forever. */
const LOGIN_BUCKET_CAP = 5000;

type Bucket = { count: number; resetAt: number };

// Survives Next's HMR module reloads, which would otherwise hand an attacker
// a fresh allowance on every file save in development.
const globalForRateLimit = globalThis as unknown as {
  __fahrenheitLoginAttempts?: Map<string, Bucket>;
};
const loginAttempts: Map<string, Bucket> =
  globalForRateLimit.__fahrenheitLoginAttempts ?? new Map();
globalForRateLimit.__fahrenheitLoginAttempts = loginAttempts;

function sweepExpiredBuckets(now: number): void {
  for (const [key, bucket] of loginAttempts) {
    if (bucket.resetAt <= now) loginAttempts.delete(key);
  }
}

/** Minutes left in the lockout, or 0 if the caller may try again. */
function loginLockoutMinutes(key: string, now: number): number {
  const bucket = loginAttempts.get(key);
  if (!bucket || bucket.resetAt <= now) return 0;
  if (bucket.count < LOGIN_MAX_ATTEMPTS) return 0;
  return Math.max(1, Math.ceil((bucket.resetAt - now) / 60_000));
}

function recordFailedLogin(key: string, now: number): void {
  const bucket = loginAttempts.get(key);
  if (!bucket || bucket.resetAt <= now) {
    if (loginAttempts.size >= LOGIN_BUCKET_CAP) sweepExpiredBuckets(now);
    loginAttempts.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    return;
  }
  bucket.count += 1;
}

function clearLoginAttempts(key: string): void {
  loginAttempts.delete(key);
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
  password: z.string().min(1, "Enter your password."),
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
  const now = Date.now();
  const key = `${email}|${await requestIp()}`;

  const lockedFor = loginLockoutMinutes(key, now);
  if (lockedFor > 0) {
    return fail(
      `Too many sign-in attempts. Try again in ${lockedFor} minute${lockedFor === 1 ? "" : "s"}.`,
      {},
      echo,
    );
  }

  const [account] = await db
    .select({
      id: users.id,
      role: users.role,
      passwordHash: users.passwordHash,
      passwordSalt: users.passwordSalt,
    })
    .from(users)
    .where(eq(sql`lower(${users.email})`, email))
    .limit(1);

  if (!account) {
    // Same wall-clock cost as a real account, so response time does not say
    // whether the email exists.
    await burnPasswordTiming(password);
    recordFailedLogin(key, now);
    return fail("That email and password do not match an account.", {}, echo);
  }

  const ok = await verifyPassword(password, account);
  if (!ok) {
    recordFailedLogin(key, now);
    return fail("That email and password do not match an account.", {}, echo);
  }

  clearLoginAttempts(key);

  await db.update(users).set({ lastLoginAt: now, updatedAt: now }).where(eq(users.id, account.id));
  await createSession(account.id);

  const role: Role = account.role === "owner" || account.role === "staff" ? account.role : "customer";
  const next = safeNextPath(text(formData, "next"));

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

  const [existing] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(sql`lower(${users.email})`, email))
    .limit(1);

  if (existing) {
    return fail(
      null,
      { email: ["An account already uses that email address. Sign in instead."] },
      echo,
    );
  }

  const credential = await hashPassword(password);
  const now = Date.now();

  const [created] = await db
    .insert(users)
    .values({
      email,
      name,
      passwordHash: credential.passwordHash,
      passwordSalt: credential.passwordSalt,
      // Role is hardcoded, never taken from the form. A registration endpoint
      // that reads a role out of a POST body is how a shop gets an owner
      // account it did not create.
      role: "customer",
      accountType: "retail",
      phone,
      marketingOptIn,
      lastLoginAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: users.id });

  if (!created) {
    return fail("Something went wrong creating that account. Try again.", {}, echo);
  }

  await createSession(created.id);

  const next = safeNextPath(text(formData, "next"));
  revalidatePath("/", "layout");
  redirect(next ?? "/account");
}

/* ────────────────────────────────────────────────────────────────────────────
   Sign out
   ──────────────────────────────────────────────────────────────────────────*/

export async function logoutAction(): Promise<void> {
  // Deletes the row as well as the cookie, so a copied cookie value is dead.
  await destroyCurrentSession();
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
 */
export async function setDefaultVehicleAction(formData: FormData): Promise<void> {
  const user = await requireUser();

  const parsed = z.coerce.number().int().positive().safeParse(text(formData, "vehicleId"));
  if (!parsed.success) return;

  const vehicleId = parsed.data;
  const now = Date.now();

  await db
    .update(vehicles)
    .set({ isDefault: false, updatedAt: now })
    .where(and(eq(vehicles.userId, user.id), eq(vehicles.isDefault, true)));

  await db
    .update(vehicles)
    .set({ isDefault: true, updatedAt: now })
    .where(and(eq(vehicles.id, vehicleId), eq(vehicles.userId, user.id)));

  revalidatePath("/account/vehicles");
  revalidatePath("/account");
}
