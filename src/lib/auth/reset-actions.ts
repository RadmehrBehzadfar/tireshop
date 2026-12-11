"use server";

/**
 * The forgotten-password forms. The rules live in ./reset.ts.
 *
 * ── THE ONE RULE THAT SHAPES EVERYTHING HERE ────────────────────────────────
 * A password-reset form must not tell an anonymous visitor whether an email
 * address has an account. If it does, it becomes a free membership oracle:
 * feed it a breach dump and it sorts the list into customers and strangers.
 *
 * So `requestPasswordResetAction` returns exactly the same message, in the
 * same shape and the same time, whether or not the address is on file: after
 * validation and the IP limit it does nothing but hand the address to
 * `after()`, and the lookup, the token and the email happen once the response
 * has gone (P-045).
 * ────────────────────────────────────────────────────────────────────────────
 */

import { redirect } from "next/navigation";
import { after } from "next/server";
import { z } from "zod";

import type { AuthFormState } from "@/components/auth/form-state";
import { log } from "@/lib/platform/log";

import { passwordChangedLetter, sendLetter } from "./mail";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "./password";
import { completePasswordReset, requestPasswordReset } from "./reset";
import { createSession, requestClientIp } from "./session";
import { adoptCart } from "./sign-in";
import { attemptFromIp, retryWording } from "./throttle";

function fail(
  formError: string | null,
  fieldErrors: Record<string, string[]>,
  values: Record<string, string>,
): AuthFormState {
  return { formError, fieldErrors, values };
}

function text(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
}

/**
 * What the visitor is told, whatever actually happened.
 *
 * Deliberately worded so it is true in both cases: it does not claim an email
 * was sent, it says what happens *if* the address is on file.
 */
const NEUTRAL =
  "If that address has an account, a reset link is on its way. It is good for one hour. Check spam if it does not appear.";

/* ────────────────────────────────────────────────────────────── request ── */

const requestSchema = z.object({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email("Enter the email address on your account.")),
});

export async function requestPasswordResetAction(
  _previous: AuthFormState,
  formData: FormData,
): Promise<AuthFormState> {
  const raw = { email: text(formData, "email") };
  const parsed = requestSchema.safeParse(raw);

  /* A malformed address is a form error, not a membership signal: nobody's
     account is "not an email address", so saying so reveals nothing. */
  if (!parsed.success) {
    return fail(null, z.flattenError(parsed.error).fieldErrors, raw);
  }

  const { email } = parsed.data;
  const address = await requestClientIp();

  /* Keyed on IP, not on the address. Keying on the address would let anyone
     lock a specific customer out of the reset flow by requesting for them;
     the per-recipient cap in reset.ts is what protects an inbox. */
  const gate = await attemptFromIp("reset-request", address);
  if (!gate.allowed) {
    return fail(
      `Too many reset requests from here. Try again ${retryWording(gate.retryAfterSeconds)}.`,
      {},
      raw,
    );
  }

  after(async () => {
    try {
      await requestPasswordReset(email, address);
    } catch (error) {
      log.error("auth.reset_request_failed", error);
    }
  });

  // Identical return in both branches. This is the whole point of the file.
  return { formError: null, fieldErrors: {}, values: {}, notice: NEUTRAL };
}

/* ────────────────────────────────────────────────────────────── consume ── */

const resetSchema = z
  .object({
    token: z.string().min(20).max(200),
    password: z
      .string()
      .min(MIN_PASSWORD_LENGTH, `At least ${MIN_PASSWORD_LENGTH} characters.`)
      .max(MAX_PASSWORD_LENGTH),
    confirm: z.string(),
  })
  .refine((value) => value.password === value.confirm, {
    path: ["confirm"],
    message: "Those two do not match.",
  });

export async function resetPasswordAction(
  _previous: AuthFormState,
  formData: FormData,
): Promise<AuthFormState> {
  const raw = {
    token: text(formData, "token"),
    password: text(formData, "password"),
    confirm: text(formData, "confirm"),
  };
  // The passwords are never echoed back into the form state.
  const echo = {};

  const parsed = resetSchema.safeParse(raw);
  if (!parsed.success) {
    return fail(null, z.flattenError(parsed.error).fieldErrors, echo);
  }

  const gate = await attemptFromIp("reset-consume", await requestClientIp());
  if (!gate.allowed) {
    return fail(`Too many attempts. Try again ${retryWording(gate.retryAfterSeconds)}.`, {}, echo);
  }

  const outcome = await completePasswordReset(parsed.data.token, parsed.data.password);
  if (!outcome.ok) {
    return fail(
      outcome.reason === "used"
        ? "That link has already been used. Ask for a new one."
        : "That link has expired or has already been used. Ask for a new one.",
      {},
      echo,
    );
  }

  after(async () => {
    await sendLetter("password_changed", outcome.email, passwordChangedLetter(outcome.name, "reset"), {
      userId: outcome.userId,
    });
  });

  // Sign them straight in on this device. They have just proved control of
  // the mailbox and typed a new password; a second login form is friction.
  // (Owner and staff never get here: reset.ts refuses them.)
  await createSession(outcome.userId);
  /* The same as any other sign-in: the basket on this device becomes theirs,
     so it is never left unowned and readable by the next person on the browser
     once this session ends. */
  await adoptCart(outcome.userId);

  redirect("/account?reset=1");
}
