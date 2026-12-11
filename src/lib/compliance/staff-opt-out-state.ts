/**
 * The form state for recordStaffOptOutAction. In its own file because a
 * "use server" module may export only async functions, and a client form needs
 * the initial value.
 */
export type StaffOptOutState = {
  status: "idle" | "done" | "error";
  message: string | null;
};

export const STAFF_OPT_OUT_IDLE: StaffOptOutState = { status: "idle", message: null };
