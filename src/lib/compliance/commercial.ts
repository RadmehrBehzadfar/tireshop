import "server-only";

import { ADDRESS_LINES, SHOP } from "@/components/shop/shop-info";

import { mayContact, type ContactKind } from "./consent";
import { oneClickUnsubscribeUrl, unsubscribeUrl } from "./unsubscribe";

/**
 * What every opt-out-able email must carry, and the check that it does.
 *
 * ── CASL s.6(2), IN THIS CODEBASE ───────────────────────────────────────────
 * A commercial electronic message must (a) identify the sender, (b) give a way
 * to contact them — a mailing address plus a phone, email or web address — and
 * (c) carry an unsubscribe mechanism. The swap reminder is transactional and
 * strictly needs none of that, but the shop promised it can always be turned
 * off, so it carries the same footer; and the day the first promotion goes
 * out, this is the gate it has to pass.
 *
 * The email unit's sender enforces it: before a `marketing` row (or a
 * reminder) is queued, `commercialEmailProblems()` must come back empty. The
 * body is plain text in this app, so "carries" means the literal URL and the
 * identity lines are in `text`.
 * ────────────────────────────────────────────────────────────────────────────
 */

/** The sender identification block: name, mailing address, and two ways to reach the shop. */
export function senderIdentification(): string {
  return [SHOP.legalName, ...ADDRESS_LINES, `${SHOP.phone} · ${SHOP.email}`].join("\n");
}

/**
 * The footer to append to a reminder or promotional email, unsubscribe link
 * included. Throws UnsubscribeUnavailableError (from ./unsubscribe) when links
 * cannot be made; let it stop the send.
 */
export function commercialFooter(email: string, kind: ContactKind): string {
  const what = kind === "service_reminders" ? "these reminders" : "offers and news";
  return [
    "--",
    `You are receiving this because of your account or stored tires with ${SHOP.legalName}.`,
    `Stop ${what}: ${unsubscribeUrl(email, kind)}`,
    "",
    senderIdentification(),
  ].join("\n");
}

/**
 * RFC 8058 headers, which let a mail client offer its own "Unsubscribe" button
 * and which the large mailbox providers require of bulk senders. The
 * provider layer adds them to the message; the POST lands on
 * /unsubscribe/[token]/one-click.
 */
export function listUnsubscribeHeaders(email: string, kind: ContactKind): Record<string, string> {
  return {
    "List-Unsubscribe": `<${oneClickUnsubscribeUrl(email, kind)}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}

/**
 * Why this email must not be sent, or an empty list when it may. Checks, in
 * order: current consent for the purpose (opt-out for reminders, express
 * opt-in for promotions), the unsubscribe link for THIS address and purpose,
 * and the sender identification. Never throws for a missing key: that is a
 * reason not to send, reported like the others.
 */
export async function commercialEmailProblems(input: {
  to: string;
  kind: ContactKind;
  text: string;
}): Promise<string[]> {
  const problems: string[] = [];

  if (!(await mayContact(input.to, input.kind))) {
    problems.push(
      input.kind === "marketing_email"
        ? "The recipient has no current, approved consent to promotional email."
        : "The recipient has turned these reminders off.",
    );
  }

  let link: string | null = null;
  try {
    link = unsubscribeUrl(input.to, input.kind);
  } catch {
    problems.push("Unsubscribe links cannot be made (APP_ENCRYPTION_KEY or SITE_ORIGIN is missing).");
  }
  if (link && !input.text.includes(link)) {
    problems.push("The body does not contain this recipient's unsubscribe link.");
  }

  const identity = [SHOP.legalName, ...ADDRESS_LINES];
  if (!identity.every((line) => input.text.includes(line)) || !(input.text.includes(SHOP.phone) || input.text.includes(SHOP.email))) {
    problems.push("The body does not identify the sender with the shop's name, mailing address and a phone or email.");
  }
  return problems;
}
