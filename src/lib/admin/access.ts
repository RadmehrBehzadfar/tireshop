/**
 * Who is allowed to see what, decided in one place.
 *
 * The rule the client set: staff run the shop, the owner runs the business.
 * Staff see every order, customer, appointment and storage contract. They do
 * not see landed cost, they do not see margin, and they do not edit promotions.
 *
 * That is enforced *here and in the query layer*, not by hiding buttons. Every
 * exported query calls one of these two functions before it touches the
 * database, and the owner-only numbers are stripped from the returned object
 * for a staff caller rather than being fetched and then not rendered. A staff
 * member who guesses a URL, replays a server action, or reads the RSC payload
 * off the wire gets the same answer as one who clicks: no cost, no margin, no
 * promotion writes.
 */

import { requestClientIp, requireRole, type SessionUser } from "@/lib/auth/session";

export type AdminActor = {
  user: SessionUser;
  /** Cost prices, margin and the promotions editor hang off this one flag. */
  isOwner: boolean;
  /**
   * The caller's IP from the platform's trusted headers, or null when none
   * names it. recordAudit() writes it on every line, so a privileged action
   * says where it came from without each caller having to pass it along.
   * Optional so a hand-built actor in a test or a script still type-checks.
   */
  ip?: string | null;
};

/** Owner or staff. Anyone else is redirected by `requireRole`. */
export async function adminActor(): Promise<AdminActor> {
  const user = await requireRole("owner", "staff");
  return { user, isOwner: user.role === "owner", ip: await requestClientIp() };
}

/** Owner only. Cost, margin and every promotion mutation go through this. */
export async function ownerActor(): Promise<AdminActor> {
  const user = await requireRole("owner");
  return { user, isOwner: true, ip: await requestClientIp() };
}
