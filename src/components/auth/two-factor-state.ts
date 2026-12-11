/**
 * The shape the two-step sign-in forms exchange with their server actions
 * (src/lib/auth/mfa-actions.ts). A plain module: a "use server" file may
 * export nothing but async functions.
 *
 * `recoveryCodes` is set exactly once, on the response that finished
 * enrolment or replaced the set. It exists in plain text nowhere else, ever.
 */

export type TwoFactorFormState = {
  formError: string | null;
  fieldErrors: Record<string, string[]>;
  recoveryCodes: string[] | null;
};

export const EMPTY_TWO_FACTOR_STATE: TwoFactorFormState = {
  formError: null,
  fieldErrors: {},
  recoveryCodes: null,
};
