"use server";

/**
 * The forms behind emailed links that change an account: confirming an
 * address, taking up a staff invite, and confirming a move to a new email
 * address. The rules are in ./links.ts. Every export is a POST endpoint; each
 * authorises itself by the token in the form — and, where the link would
 * confirm an address for an account that already has a password, by that
 * password too.
 */

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { z } from "zod";

import type { AuthFormState } from "@/components/auth/form-state";

import { acceptStaffInvite, completeEmailChange, confirmEmailVerification } from "./links";
import { emailChangedNoticeLetter, sendLetter } from "./mail";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "./password";
import { createSession, destroyCurrentSession, isPrivilegedRole, requestClientIp } from "./session";
import { adoptCart } from "./sign-in";
import { resolveAuthToken } from "./tokens";
import { account as accountCaller, attempt, attemptFromIp, retryWording } from "./throttle";

function text(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
}

function fail(formError: string | null, fieldErrors: Record<string, string[]> = {}): AuthFormState {
  return { formError, fieldErrors, values: {} };
}

const DEAD_LINK = "That link has expired or has already been used. Ask the shop for a new one.";
const WRONG_PASSWORD = "That is not the password on this account.";

function tooMany(retryAfterSeconds: number): AuthFormState {
  return fail(`Too many attempts. Try again ${retryWording(retryAfterSeconds)}.`);
}

/**
 * A password typed on a link's page is a sign-in guess, so it spends the same
 * per-account budget the sign-in form does (one shared bucket, so the two
 * doors together allow no more than one), counted BEFORE the password is
 * checked. A dead token spends nothing here: the confirm call reports it.
 */
async function accountGate(token: string, purpose: "verify_email" | "email_change"): Promise<AuthFormState | null> {
  const resolved = await resolveAuthToken(token, purpose);
  if (!resolved) return null;
  const perAccount = await attempt("login-account", accountCaller(resolved.userId));
  return perAccount.allowed ? null : tooMany(perAccount.retryAfterSeconds);
}

/* ────────────────────────────────────────────────────── confirm email ── */

const verifySchema = z.object({
  token: z.string().min(20).max(200),
  password: z.string().min(1, "Enter the password you chose when you signed up.").max(MAX_PASSWORD_LENGTH * 4),
});

/**
 * Finish creating an account: the link's token plus the password chosen at
 * sign-up (why both: ./links.ts). A customer is then signed in on this
 * device — they have just proved both halves. Owner and staff are sent to
 * the sign-in form instead, which asks for their second factor.
 */
export async function confirmEmailAction(_previous: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const parsed = verifySchema.safeParse({ token: text(formData, "token"), password: text(formData, "password") });
  if (!parsed.success) {
    const errors = z.flattenError(parsed.error).fieldErrors;
    return errors.token ? fail(DEAD_LINK) : fail(null, { password: errors.password ?? [] });
  }

  const gate = await attemptFromIp("login-ip", await requestClientIp());
  if (!gate.allowed) return tooMany(gate.retryAfterSeconds);

  const limited = await accountGate(parsed.data.token, "verify_email");
  if (limited) return limited;

  const outcome = await confirmEmailVerification(parsed.data.token, parsed.data.password);
  if (!outcome.ok) {
    return outcome.reason === "wrong_password"
      ? fail(null, { password: [WRONG_PASSWORD] })
      : fail("That link has expired or has already been used. Sign in, or use \"Forgotten your password?\" to get a new one.");
  }

  await destroyCurrentSession();
  if (isPrivilegedRole(outcome.role)) redirect("/login");
  await createSession(outcome.userId);
  await adoptCart(outcome.userId);
  revalidatePath("/", "layout");
  redirect("/account?verified=1");
}

/* ─────────────────────────────────────────────────────────── staff invite ── */

const inviteSchema = z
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

/**
 * Set the first password from an invite, then go straight to enrolling an
 * authenticator. The session this issues is PENDING: the invite proves the
 * mailbox, not the second factor the account does not have yet.
 */
export async function acceptInviteAction(_previous: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const parsed = inviteSchema.safeParse({
    token: text(formData, "token"),
    password: text(formData, "password"),
    confirm: text(formData, "confirm"),
  });
  if (!parsed.success) return fail(null, z.flattenError(parsed.error).fieldErrors);

  const gate = await attemptFromIp("invite-accept", await requestClientIp());
  if (!gate.allowed) return tooMany(gate.retryAfterSeconds);

  const outcome = await acceptStaffInvite(parsed.data.token, parsed.data.password);
  if (!outcome.ok) return fail(DEAD_LINK);

  await destroyCurrentSession();
  await createSession(outcome.userId, { mfaPending: true });
  redirect("/login/two-factor");
}

/* ─────────────────────────────────────────────────────────── email change ── */

/**
 * Confirm the move to a new address, with the account's password (why:
 * ./links.ts). Signs everything out; the next sign-in uses the new address.
 */
export async function confirmEmailChangeAction(_previous: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const token = text(formData, "token");
  if (token.length < 20 || token.length > 200) return fail(DEAD_LINK);
  const password = text(formData, "password");
  if (password.length === 0) return fail(null, { password: ["Enter the password on your account."] });
  if (password.length > MAX_PASSWORD_LENGTH * 4) return fail(null, { password: [WRONG_PASSWORD] });

  const gate = await attemptFromIp("email-change", await requestClientIp());
  if (!gate.allowed) return tooMany(gate.retryAfterSeconds);

  const limited = await accountGate(token, "email_change");
  if (limited) return limited;

  const outcome = await completeEmailChange(token, password);
  if (!outcome.ok) {
    if (outcome.reason === "wrong_password") return fail(null, { password: [WRONG_PASSWORD] });
    return fail(
      outcome.reason === "in_use"
        ? "That address now belongs to another account, so nothing was changed. Call the shop."
        : DEAD_LINK,
    );
  }

  // The old address hears about it: if this was not its owner's doing, they need to know now.
  after(async () => {
    await sendLetter("email_changed_notice", outcome.formerEmail, emailChangedNoticeLetter(outcome.name), {
      userId: outcome.userId,
    });
  });

  await destroyCurrentSession();
  redirect("/login?emailChanged=1");
}
