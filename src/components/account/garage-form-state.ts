/**
 * The shape the vehicle and address forms exchange with their server actions.
 *
 * In a plain module, not in src/lib/account/garage-actions.ts: a "use server"
 * module may export nothing but async functions, and Next refuses to load one
 * that exports an object — which is exactly what EMPTY_GARAGE_STATE used to
 * be, and why every vehicle and address form fell into the error boundary
 * (P-012). src/lib/auth/__tests__/use-server-exports.test.mjs keeps it so.
 */

export type GarageFormState = {
  formError: string | null;
  fieldErrors: Record<string, string[]>;
  values: Record<string, string>;
  notice?: string;
};

export const EMPTY_GARAGE_STATE: GarageFormState = {
  formError: null,
  fieldErrors: {},
  values: {},
};
