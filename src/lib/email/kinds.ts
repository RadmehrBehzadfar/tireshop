import type { EmailCategory, EmailKind } from "@/db/enums";

/**
 * What each kind of email is, which decides the rules it follows.
 *
 *   auth           Carries a credential, or is a security notice about the
 *                  account itself. Sent at once by sendAuthEmail; the body is
 *                  NEVER stored, because a reset link in email_outbox was
 *                  readable by every staff member through /admin/emails and
 *                  let staff take over the owner's account (P-003).
 *   transactional  About something the customer did or already has with the
 *                  shop: their order, their stored tires. No CASL consent is
 *                  needed (CASL s.6(6)), and no marketing may ride along.
 *   operational    To the shop's own inbox. Alerts and requests for staff.
 *   marketing      Needs recorded CASL consent and an unsubscribe link.
 *                  Nothing builds either yet, so it is refused outright.
 *
 * A Record over every kind, so adding a kind to EMAIL_KINDS without deciding
 * its category is a type error rather than a silent default.
 */
export const KIND_CATEGORY: Record<EmailKind, EmailCategory> = {
  // to the shop
  order_exception: "operational",
  order_delayed: "operational",
  order_refused: "operational",
  order_cancelled: "operational",
  order_returned: "operational",
  appointment_request: "operational",
  customer_cancel_request: "operational",
  integration_alert: "operational",
  // to the customer
  order_confirmation: "transactional",
  customer_order_delayed: "transactional",
  customer_order_not_placed: "transactional",
  /* The reminder that a customer's OWN tires, already in the shop's storage
     under a contract they paid for, are due to be swapped: factual
     information about an ongoing relationship, so transactional. It must say
     nothing else — the moment it carries an offer it becomes marketing, and
     the owner's lawyer should confirm the wording (see the brief's owner
     actions). */
  storage_reminder: "transactional",
  // identity
  password_reset: "auth",
  password_changed: "auth",
  verify_email: "auth",
  staff_invite: "auth",
  email_change: "auth",
  email_changed_notice: "auth",
  /* Not a credential, but it goes to an address the closure has just erased;
     keeping its body would keep the very record the customer asked us to
     drop. */
  account_closed: "auth",
};

export function categoryOf(kind: EmailKind): EmailCategory {
  return KIND_CATEGORY[kind];
}

/**
 * What an auth email's row holds instead of its body. The real body exists
 * only in memory for the length of the provider call.
 */
export const AUTH_BODY_PLACEHOLDER = "[auth email: body not stored]";

/** What a sent or dead email's body becomes once the retention period passes. */
export const PURGED_BODY_PLACEHOLDER = "[body removed after the retention period]";

/** What every row to a closed account becomes. */
export const ERASED_BODY_PLACEHOLDER = "[body removed: the account was closed]";
export const ERASED_ADDRESS_PLACEHOLDER = "[erased]";
