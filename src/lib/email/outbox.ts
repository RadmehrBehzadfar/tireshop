import "server-only";

import { db, schema } from "@/db";

/**
 * The shop's email, as rows in email_outbox. Nothing is sent: staff read the
 * outbox in admin. If a mail transport is added later it drains `queued` rows,
 * and nothing that queues an email has to change.
 *
 * Plain text only. Subjects and bodies carry Kaissa product names typed by
 * shop staff and notes typed by customers, so they are stored as text and must
 * be rendered as text (hard rule 9). Recipient and subject are forced onto one
 * line, so no future transport can be handed a header break.
 */

/** The list lives beside the column it describes, in src/db/schema.ts. */
export type EmailKind = (typeof schema.EMAIL_KINDS)[number];

export type QueueEmailInput = {
  kind: EmailKind;
  to: string;
  subject: string;
  text: string;
  orderId?: number | null;
  relatedRef?: string | null;
  /** One row per key, however many times the caller runs. Build it from what makes the email unique. */
  dedupeKey?: string | null;
};

const { emailOutbox, EMAIL_KINDS } = schema;

const MAX = { to: 320, subject: 250, body: 50_000, relatedRef: 120, dedupeKey: 200 } as const;

/** Cuts by code point, so a character outside the Basic Multilingual Plane is never split in half. */
function clip(value: string, max: number): string {
  return value.length <= max ? value : Array.from(value).slice(0, max).join("");
}

/** Control characters become spaces, whitespace runs collapse, the ends are trimmed. */
function oneLine(value: string, max: number): string {
  let out = "";
  for (const char of value) {
    const code = char.charCodeAt(0);
    out += code < 0x20 || code === 0x7f ? " " : char;
  }
  return clip(out.replace(/\s+/g, " ").trim(), max);
}

/** Line endings become \n and tabs survive; every other control character is dropped. */
function plainText(value: string, max: number): string {
  let out = "";
  for (const char of value.replace(/\r\n?/g, "\n")) {
    const code = char.charCodeAt(0);
    if (code === 0x0a || code === 0x09 || (code >= 0x20 && code !== 0x7f)) out += char;
  }
  const clipped = clip(out, max);
  return clipped === out ? out : `${clipped}\n[truncated]`;
}

/**
 * Queues one email. Returns the new row's id, or null when a row with the same
 * dedupeKey already exists, in which case nothing is written.
 */
export async function queueEmail(input: QueueEmailInput): Promise<number | null> {
  if (!(EMAIL_KINDS as readonly string[]).includes(input.kind)) {
    throw new Error(`queueEmail: unknown email kind "${String(input.kind)}".`);
  }

  const toAddress = oneLine(input.to ?? "", MAX.to);
  if (toAddress === "") throw new Error("queueEmail: a recipient is required.");

  const subject = oneLine(input.subject ?? "", MAX.subject);
  if (subject === "") throw new Error("queueEmail: a subject is required.");

  const bodyText = plainText(input.text ?? "", MAX.body);
  if (bodyText.trim() === "") throw new Error("queueEmail: a body is required.");

  const orderId = input.orderId ?? null;
  if (orderId !== null && !(Number.isSafeInteger(orderId) && orderId > 0)) {
    throw new Error("queueEmail: orderId must be a positive integer.");
  }

  const relatedRefLine = input.relatedRef == null ? "" : oneLine(input.relatedRef, MAX.relatedRef);
  const relatedRef = relatedRefLine === "" ? null : relatedRefLine;

  // Rejected rather than trimmed to fit: two keys cut to the same prefix would silently drop an email.
  const dedupeKey = input.dedupeKey == null || input.dedupeKey.trim() === "" ? null : input.dedupeKey.trim();
  if (dedupeKey !== null && dedupeKey.length > MAX.dedupeKey) {
    throw new Error(`queueEmail: dedupeKey is longer than ${MAX.dedupeKey} characters.`);
  }

  const now = Date.now();
  const inserted = db
    .insert(emailOutbox)
    .values({
      kind: input.kind,
      toAddress,
      subject,
      bodyText,
      orderId,
      relatedRef,
      status: "queued",
      dedupeKey,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: emailOutbox.dedupeKey })
    .returning({ id: emailOutbox.id })
    .get();

  return inserted?.id ?? null;
}
