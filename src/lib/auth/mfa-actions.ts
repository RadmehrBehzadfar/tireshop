"use server";

/**
 * The second half of an owner or staff sign-in: a code from the authenticator
 * app, or — the first time — setting that app up. See ./totp.ts for the
 * algorithm and ./session.ts for the half-signed-in session these consume.
 *
 * Every export is a POST endpoint; each one re-derives who is asking from the
 * session cookie and nothing else.
 */

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";

import type { AuthFormState } from "@/components/auth/form-state";
import type { TwoFactorFormState } from "@/components/auth/two-factor-state";
import { log } from "@/lib/platform/log";

import {
  createSession,
  destroyCurrentSession,
  getEnrolmentSession,
  getPendingSession,
  isPrivilegedRole,
  landingPathFor,
  requireUser,
  safeNextPath,
} from "./session";
import { recordWrongSecondFactor } from "./alerts";
import { adoptCart } from "./sign-in";
import { attemptSecondFactor, retryWording } from "./throttle";
import { confirmTotpEnrolment, replaceRecoveryCodes, verifySecondFactor } from "./totp";

function text(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
}

const codeField = z
  .string()
  .trim()
  .min(6, "Enter the six-digit code from your app.")
  .max(20, "That is not a code.");

const NO_KEY = "Two-step sign-in is not set up on this server yet (APP_ENCRYPTION_KEY). Tell whoever runs the website.";

/**
 * Swap the half-signed-in session for a full one. A NEW token: a cookie that
 * was captured before the second factor is worth nothing after it.
 */
async function promote(userId: number): Promise<void> {
  await destroyCurrentSession();
  await createSession(userId);
  await adoptCart(userId);
  revalidatePath("/", "layout");
}

/* ─────────────────────────────────────────────────────────────── verify ── */

export async function verifyTwoFactorAction(
  _previous: AuthFormState,
  formData: FormData,
): Promise<AuthFormState> {
  const pending = await getPendingSession();
  if (!pending) redirect("/login");
  if (!pending.totpEnabled) redirect("/login/two-factor");

  const parsed = codeField.safeParse(text(formData, "code"));
  if (!parsed.success) return { formError: null, fieldErrors: { code: [parsed.error.issues[0]!.message] }, values: {} };

  const gate = await attemptSecondFactor(pending.user.id);
  if (!gate.allowed) {
    return {
      formError: `Too many codes tried. Try again ${retryWording(gate.retryAfterSeconds)}.`,
      fieldErrors: {},
      values: {},
    };
  }

  const result = await verifySecondFactor(pending.user.id, parsed.data);
  if (!result.ok) {
    if (result.reason === "no_key") return { formError: NO_KEY, fieldErrors: {}, values: {} };
    log.info("auth.totp_rejected", { userId: pending.user.id });
    // The password was right; a run of wrong codes means someone else may hold it.
    await recordWrongSecondFactor(pending.user.id);
    return { formError: null, fieldErrors: { code: ["That code is not right, or it has already been used."] }, values: {} };
  }

  if (result.method === "recovery") {
    log.warn("auth.recovery_code_used", { userId: pending.user.id, left: result.recoveryCodesLeft });
  }

  await promote(pending.user.id);
  redirect(safeNextPath(text(formData, "next")) ?? landingPathFor(pending.user.role));
}

/* ─────────────────────────────────────────────────────────────── enrol ── */

export async function confirmEnrolmentAction(
  _previous: TwoFactorFormState,
  formData: FormData,
): Promise<TwoFactorFormState> {
  const who = await getEnrolmentSession();
  if (!who) redirect("/login");

  const parsed = codeField.safeParse(text(formData, "code"));
  if (!parsed.success) return { formError: null, fieldErrors: { code: [parsed.error.issues[0]!.message] }, recoveryCodes: null };

  const gate = await attemptSecondFactor(who.user.id);
  if (!gate.allowed) {
    return {
      formError: `Too many codes tried. Try again ${retryWording(gate.retryAfterSeconds)}.`,
      fieldErrors: {},
      recoveryCodes: null,
    };
  }

  const result = await confirmTotpEnrolment(who.user.id, parsed.data);
  if (!result.ok) {
    const message =
      result.reason === "no_key"
        ? NO_KEY
        : result.reason === "already_enabled"
          ? "Two-step sign-in is already on for this account. Sign in again to use it."
          : result.reason === "not_started"
            ? "Reload this page to get a setup key, then try again."
            : null;
    return message
      ? { formError: message, fieldErrors: {}, recoveryCodes: null }
      : { formError: null, fieldErrors: { code: ["That code does not match. Check the key you typed and the phone's clock."] }, recoveryCodes: null };
  }

  log.info("auth.totp_enrolled", { userId: who.user.id });

  // A pending session becomes a real one; a full session is re-minted too.
  await promote(who.user.id);

  // No redirect: the recovery codes are on this screen and nowhere else, ever.
  return { formError: null, fieldErrors: {}, recoveryCodes: result.recoveryCodes };
}

/* ──────────────────────────────────────────────────────── recovery codes ── */

/** Ten fresh recovery codes, for a signed-in owner or staff member who proves they still hold the app. */
export async function replaceRecoveryCodesAction(
  _previous: TwoFactorFormState,
  formData: FormData,
): Promise<TwoFactorFormState> {
  const user = await requireUser();
  if (!isPrivilegedRole(user.role)) redirect("/account/security");

  const parsed = codeField.safeParse(text(formData, "code"));
  if (!parsed.success) return { formError: null, fieldErrors: { code: [parsed.error.issues[0]!.message] }, recoveryCodes: null };

  const gate = await attemptSecondFactor(user.id);
  if (!gate.allowed) {
    return {
      formError: `Too many codes tried. Try again ${retryWording(gate.retryAfterSeconds)}.`,
      fieldErrors: {},
      recoveryCodes: null,
    };
  }

  const result = await replaceRecoveryCodes(user.id, parsed.data);
  if (!result.ok) {
    return result.reason === "no_key"
      ? { formError: NO_KEY, fieldErrors: {}, recoveryCodes: null }
      : { formError: null, fieldErrors: { code: ["That code is not right, or it has already been used."] }, recoveryCodes: null };
  }
  log.info("auth.recovery_codes_replaced", { userId: user.id });
  return { formError: null, fieldErrors: {}, recoveryCodes: result.recoveryCodes };
}

/** Abandon a half-finished sign-in: "not me / start again" on the second step. */
export async function cancelTwoFactorAction(): Promise<void> {
  await destroyCurrentSession();
  redirect("/login");
}
