/**
 * The shape every storefront form action returns.
 *
 * It lives outside src/app/(shop)/actions.ts because a "use server" module may
 * only export async functions — a shared constant in there is a build error.
 */

export type FormState = {
  ok: boolean;
  /** One sentence, shown above or below the form. */
  message?: string;
  /** Field name → message, rendered next to the control it belongs to. */
  errors?: Record<string, string>;
};

export const IDLE: FormState = { ok: false };
