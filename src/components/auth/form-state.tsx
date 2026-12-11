/**
 * The shape the auth forms and their server actions exchange.
 *
 * It lives here rather than in src/lib/auth/actions.ts because a "use server"
 * module may only export async functions. A type export would almost
 * certainly survive the compiler's check — it is erased before SWC ever sees
 * it — but "almost certainly" is not something to find out during a demo, and
 * the client components need this shape anyway.
 */

export type AuthFormState = {
  /** Whole-form message: bad credentials, a rate-limit lockout, anything not per-field. */
  formError: string | null;
  /** Per-field messages, keyed by the input's `name`. */
  fieldErrors: Record<string, string[]>;
  /** Values echoed back so a failed submit does not empty the form. Never a password. */
  values: Record<string, string>;
  /**
   * A confirmation rather than a complaint: "a reset link is on its way",
   * "your password has been changed". Separate from `formError` so the forms
   * can style success and failure differently, and so an action that must
   * reveal nothing — the password-reset request — can return the same notice
   * whether or not the address exists.
   */
  notice?: string;
};

export const EMPTY_AUTH_STATE: AuthFormState = {
  formError: null,
  fieldErrors: {},
  values: {},
};
