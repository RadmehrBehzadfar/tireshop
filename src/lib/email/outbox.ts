import "server-only";

import { and, asc, eq, inArray, isNull, lt, lte, ne, notInArray, or, sql, type SQL } from "drizzle-orm";

import { affected, db, emailOutbox, storageContracts, type Db, type Tx } from "@/db";
import { EMAIL_CATEGORIES, EMAIL_KINDS, type EmailCategory, type EmailKind } from "@/db/enums";
import { listUnsubscribeHeaders } from "@/lib/compliance/commercial";
import { mayContact, type ContactKind } from "@/lib/compliance/consent";
import { UnsubscribeUnavailableError, unsubscribeToken, unsubscribeUrl } from "@/lib/compliance/unsubscribe";
import { log } from "@/lib/platform/log";

import {
  AUTH_BODY_PLACEHOLDER,
  ERASED_ADDRESS_PLACEHOLDER,
  ERASED_BODY_PLACEHOLDER,
  PURGED_BODY_PLACEHOLDER,
  categoryOf,
} from "./kinds";
import { keepsAuthBodies } from "./demo-inbox";
import { SETUP_ERROR_SUFFIX, emailProvider, shopAlertAddress, type EmailProvider, type SendResult } from "./providers";
import { isMailbox, oneLine, plainText } from "./text";

/**
 * The shop's email: a delivery queue in email_outbox, drained by a provider.
 *
 * ── THE THREE DOORS ─────────────────────────────────────────────────────────
 *   queueEmail      Customer and shop mail. Writes a `queued` row, then asks
 *                   Next to deliver it straight after the response (`after()`),
 *                   so a customer does not wait a minute for a cron. The cron
 *                   drain (deliverDue) is the guarantee; the kick is a speed-up.
 *   sendAuthEmail   Reset links, verification links, security notices. Sent
 *                   NOW, and the row keeps a placeholder instead of the body.
 *                   A reset link stored here was readable by every staff
 *                   member at /admin/emails, which let staff take over the
 *                   owner's account (P-003). A bearer secret is never written
 *                   to the database, a log line or an error.
 *   deliverDue      The drain. Claims due rows atomically, sends, records the
 *                   outcome, backs off on failure and gives up (`dead`) after
 *                   six attempts, telling the shop.
 * ────────────────────────────────────────────────────────────────────────────
 *
 * ── MAIL THE RECIPIENT CAN TURN OFF ─────────────────────────────────────────
 * The swap reminder (OPT_OUT_KINDS) is checked again at the moment it is
 * sent, not only when it was queued: an unsubscribe made in between cancels
 * the row (`dead`, never sent, nobody alerted). It must also still carry this
 * recipient's unsubscribe link, and it goes out with the RFC 8058
 * List-Unsubscribe headers the large mailbox providers require of bulk
 * senders. Marketing stays refused at the door (queueEmail) until the owner
 * decides to send it; when that changes, commercialEmailProblems() must come
 * back empty for every row before it is queued, and the kind joins
 * OPT_OUT_KINDS here.
 * ────────────────────────────────────────────────────────────────────────────
 *
 * ── DELIVERY IS AT-LEAST-ONCE, AND HERE IS THE ONE GAP ──────────────────────
 * A row is claimed (`sending`, claimed_at) by a single conditional UPDATE over
 * a FOR UPDATE SKIP LOCKED subquery, so two drains — two cron invocations, or
 * a cron and an after() kick — can never both claim it. The gap: if a process
 * dies after the provider accepted a message and before the row says `sent`,
 * the claim goes stale after ten minutes and the message is sent again.
 * Neither Postmark nor SES v2 accepts an idempotency key on send, so that
 * window cannot be closed from here; the outbox id rides on every message
 * (Postmark Metadata, SES EmailTags) so a duplicate can be traced.
 * ────────────────────────────────────────────────────────────────────────────
 *
 * Plain text only. Subjects and bodies carry Kaissa product names typed by
 * shop staff and notes typed by customers, so they are stored as text and must
 * be rendered as text (hard rule 9). Recipient and subject are forced onto one
 * line, so no transport can be handed a header break.
 */

export type { EmailCategory, EmailKind };

export type QueueEmailInput = {
  kind: EmailKind;
  to: string;
  subject: string;
  text: string;
  orderId?: number | null;
  relatedRef?: string | null;
  /** One row per key, however many times the caller runs. Build it from what makes the email unique. */
  dedupeKey?: string | null;
  /** Defaults to the kind's category (KIND_CATEGORY). `auth` and `marketing` are refused. */
  category?: EmailCategory;
};

export type QueueEmailOptions = {
  /**
   * Queue inside the caller's transaction, so the email exists if and only if
   * the change it announces does (a swap reminder and its reminder_sent_at
   * stamp, an order and its confirmation). The after() kick runs once the
   * response has gone, by which time the transaction has committed — or
   * rolled back, and there is no row to send.
   */
  tx?: Tx;
};

export type SendAuthEmailInput = {
  kind: EmailKind;
  to: string;
  subject: string;
  /** Contains the link. Lives in memory only for the length of the provider call. */
  text: string;
  /** For the log line only; there is no user column on the outbox. */
  userId?: number | null;
  /** Build from the auth token ROW id, never from the token itself. */
  dedupeKey?: string | null;
};

export type DeliveryReport = {
  claimed: number;
  sent: number;
  failed: number;
  dead: number;
  /**
   * Present when rows were cancelled at send time because the recipient had
   * turned that mail off since it was queued. Not failures: nothing was owed.
   */
  cancelled?: number;
  /**
   * Present when the provider refused the shop's own setup (unverified
   * sender, SES sandbox, bad key). The run stopped early; nothing was used
   * up. A job route should surface it: every email is waiting on the operator.
   */
  setupRejected?: true;
};

/**
 * The retry policy. Attempt n that fails waits BACKOFF_MS[n - 1] before
 * attempt n + 1: 1 min, 5 min, 30 min, 2 h, 12 h — about 15 hours end to end,
 * long enough to ride out a provider outage or a DNS mistake, short enough
 * that a customer's confirmation is not days late. The sixth failure is final.
 */
export const DELIVERY_POLICY = {
  maxAttempts: 6,
  backoffMs: [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 12 * 3_600_000] as readonly number[],
  /** A `sending` claim older than this belongs to a process that died. Far above the 10 s send timeout. */
  staleClaimMs: 10 * 60_000,
  /** Rows claimed and sent together; sent concurrently. */
  batchSize: 5,
  /** A drain stops claiming new work after this long, so a cron run ends well inside its time limit. */
  budgetMs: 45_000,
  /**
   * After the provider refuses the shop's setup (SendResult.setup), the row
   * is tried again this much later, WITHOUT counting the attempt: an
   * unverified sender fixed next morning must not have killed the night's
   * order confirmations. One small batch a run keeps probing until it works.
   */
  setupRetryMs: 5 * 60_000,
} as const;

const MAX = { to: 320, subject: 250, body: 50_000, relatedRef: 120, dedupeKey: 200, error: 300, messageId: 200 } as const;

/* ──────────────────────────────────────────────────────────── validation ── */

type CleanEmail = {
  kind: EmailKind;
  category: EmailCategory;
  toAddress: string;
  subject: string;
  bodyText: string;
  orderId: number | null;
  relatedRef: string | null;
  dedupeKey: string | null;
};

function clean(caller: string, input: QueueEmailInput): CleanEmail {
  if (!(EMAIL_KINDS as readonly string[]).includes(input.kind)) {
    throw new Error(`${caller}: unknown email kind "${String(input.kind)}".`);
  }
  const category = input.category ?? categoryOf(input.kind);
  if (!(EMAIL_CATEGORIES as readonly string[]).includes(category)) {
    throw new Error(`${caller}: unknown email category "${String(category)}".`);
  }

  const toAddress = oneLine(input.to ?? "", MAX.to);
  if (toAddress === "") throw new Error(`${caller}: a recipient is required.`);

  const subject = oneLine(input.subject ?? "", MAX.subject);
  if (subject === "") throw new Error(`${caller}: a subject is required.`);

  const bodyText = plainText(input.text ?? "", MAX.body);
  if (bodyText.trim() === "") throw new Error(`${caller}: a body is required.`);

  const orderId = input.orderId ?? null;
  if (orderId !== null && !(Number.isSafeInteger(orderId) && orderId > 0)) {
    throw new Error(`${caller}: orderId must be a positive integer.`);
  }

  const relatedRefLine = input.relatedRef == null ? "" : oneLine(input.relatedRef, MAX.relatedRef);
  const relatedRef = relatedRefLine === "" ? null : relatedRefLine;

  // Rejected rather than trimmed to fit: two keys cut to the same prefix would silently drop an email.
  const dedupeKey = input.dedupeKey == null || input.dedupeKey.trim() === "" ? null : input.dedupeKey.trim();
  if (dedupeKey !== null && dedupeKey.length > MAX.dedupeKey) {
    throw new Error(`${caller}: dedupeKey is longer than ${MAX.dedupeKey} characters.`);
  }

  return { kind: input.kind, category, toAddress, subject, bodyText, orderId, relatedRef, dedupeKey };
}

/* ─────────────────────────────────────────────────────────────── queueing ── */

async function insertQueued(executor: Db | Tx, email: CleanEmail, now: number): Promise<number | null> {
  const [inserted] = await executor
    .insert(emailOutbox)
    .values({ ...email, status: "queued", attempts: 0, nextAttemptAt: null, createdAt: now, updatedAt: now })
    .onConflictDoNothing({ target: emailOutbox.dedupeKey })
    .returning({ id: emailOutbox.id });
  return inserted?.id ?? null;
}

/**
 * Queues one email. Returns the new row's id, or null when a row with the same
 * dedupeKey already exists, in which case nothing is written.
 *
 * Throws — a programming error, not a runtime condition — for auth mail (use
 * sendAuthEmail, which never stores the body) and for marketing (CASL consent
 * records and an unsubscribe link come first; neither exists yet).
 */
export async function queueEmail(input: QueueEmailInput, options: QueueEmailOptions = {}): Promise<number | null> {
  const email = clean("queueEmail", input);
  /* A customer placeholder is never mailed: a walk-in's `…@counter.invalid`
     (no address on file) or a closed account's `…@account.invalid`
     tombstone. Nothing is written; the caller sees "nothing queued". (The
     shop's own `…@example.invalid` default is left alone: production refuses
     to boot without SHOP_NOTIFY_EMAIL, and dev keeps those rows on record.) */
  if (/@(counter|account)\.invalid$/i.test(email.toAddress)) {
    log.warn("email.placeholder_recipient_refused", { kind: email.kind });
    return null;
  }
  if (categoryOf(email.kind) === "auth" || email.category === "auth") {
    throw new Error(
      `queueEmail: "${email.kind}" is auth mail. Send it with sendAuthEmail, which never stores the body.`,
    );
  }
  if (email.category === "marketing") {
    throw new Error(
      "queueEmail: marketing email is not enabled. It needs recorded CASL consent and a working unsubscribe link first.",
    );
  }

  const id = await insertQueued(options.tx ?? db, email, Date.now());
  if (id !== null) await scheduleDelivery(id);
  return id;
}

/**
 * Ask Next to deliver this row once the response has been sent. Outside a
 * request (a script, a cron job, a test) there is no `after()` to ask, and the
 * row simply waits for the next drain — at most a minute. Never throws.
 */
async function scheduleDelivery(id: number): Promise<void> {
  try {
    const { after } = await import("next/server");
    after(async () => {
      try {
        await deliverOne(id);
      } catch (error) {
        log.error("email.after_delivery_failed", error, { outboxId: id });
      }
    });
  } catch {
    /* Not in a request scope. The cron drain delivers it. */
  }
}

/* ──────────────────────────────────────────────────────────── auth mail ── */

/**
 * Sends one auth email now and records that it was sent — without its body.
 *
 * Returns `{ sent: false }` when the provider refused or is not configured, or
 * when dedupeKey matches an earlier send. Callers of the reset flow must show
 * the same neutral message either way; nothing here distinguishes "no such
 * account" from "sent".
 *
 * Not retried: the row holds no body to retry with, by design. A customer
 * whose reset email failed asks again, and gets a fresh token.
 *
 * Never call it inside a transaction: it makes a network call of up to ten
 * seconds, and it writes through the global `db`.
 */
export async function sendAuthEmail(input: SendAuthEmailInput): Promise<{ sent: boolean; outboxId: number | null }> {
  const email = clean("sendAuthEmail", { ...input, category: "auth" });
  if (categoryOf(email.kind) !== "auth") {
    throw new Error(`sendAuthEmail: "${email.kind}" is not auth mail. Queue it with queueEmail.`);
  }
  // A customer placeholder (a walk-in with no address, a closed account's tombstone) is never sent a credential.
  if (/@(counter|account)\.invalid$/i.test(email.toAddress)) {
    log.warn("email.placeholder_recipient_refused", { kind: email.kind, userId: input.userId ?? undefined });
    return { sent: false, outboxId: null };
  }

  const now = Date.now();
  // The row is written first, as a claimed send, so the dedupe key is taken atomically before anything goes out.
  const [row] = await db
    .insert(emailOutbox)
    .values({
      kind: email.kind,
      category: "auth",
      toAddress: email.toAddress,
      subject: email.subject,
      /* Never stored, except in a demo, where /demo/inbox is the only way a
         visitor can follow the link (./demo-inbox.ts). */
      bodyText: keepsAuthBodies() ? email.bodyText : AUTH_BODY_PLACEHOLDER,
      orderId: email.orderId,
      relatedRef: email.relatedRef,
      dedupeKey: email.dedupeKey,
      status: "sending",
      attempts: 1,
      claimedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: emailOutbox.dedupeKey })
    .returning({ id: emailOutbox.id });

  if (!row) {
    log.info("email.auth_duplicate", { kind: email.kind, userId: input.userId ?? undefined });
    return { sent: false, outboxId: null };
  }

  const provider = emailProvider();
  const result: SendResult = provider
    ? await sendSafely(provider, {
        outboxId: row.id,
        kind: email.kind,
        category: "auth",
        to: email.toAddress,
        subject: email.subject,
        text: email.bodyText,
      })
    : { ok: false, permanent: false, error: "no email provider is configured" };

  const done = Date.now();
  if (result.ok) {
    await db
      .update(emailOutbox)
      .set({
        status: "sent",
        sentAt: done,
        provider: provider?.name ?? null,
        providerMessageId: result.messageId ? oneLine(result.messageId, MAX.messageId) : null,
        claimedAt: null,
        lastError: null,
        updatedAt: done,
      })
      .where(eq(emailOutbox.id, row.id));
    log.info("email.auth_sent", { outboxId: row.id, kind: email.kind, userId: input.userId ?? undefined });
    return { sent: true, outboxId: row.id };
  }

  await db
    .update(emailOutbox)
    .set({
      /* `failed` with no nextAttemptAt, and the drain never claims auth rows:
         there is no body to send, and sending the placeholder would be worse
         than sending nothing. */
      status: "failed",
      provider: provider?.name ?? null,
      claimedAt: null,
      lastError: oneLine(result.error, MAX.error),
      updatedAt: done,
    })
    .where(eq(emailOutbox.id, row.id));
  log.error("email.auth_failed", undefined, {
    outboxId: row.id,
    kind: email.kind,
    userId: input.userId ?? undefined,
    reason: result.error,
  });
  if (result.setup) reportSetupRejected(provider?.name ?? "none", result.error);
  return { sent: false, outboxId: row.id };
}

/* ─────────────────────────────────────────────────────────────── delivery ── */

/** A provider call that cannot throw, and whose failure text is already safe to store. */
async function sendSafely(provider: EmailProvider, email: Parameters<EmailProvider["send"]>[0]): Promise<SendResult> {
  try {
    return await provider.send(email);
  } catch (error) {
    // Only the error's class name: a provider's thrown message could quote the request.
    const name = error instanceof Error ? error.name : "NonError";
    return { ok: false, permanent: false, error: `${provider.name}: threw ${name}` };
  }
}

/**
 * The provider refused the shop's own configuration. One line an operator's
 * log alerting can match; emailBacklog() carries the same fact for a health
 * check.
 */
function reportSetupRejected(provider: string, reason: string): void {
  log.error("email.provider_setup_rejected", undefined, {
    provider,
    reason,
    action: "Check the sending identity, SES_REGION, sandbox status and keys. Mail is held, not lost.",
  });
}

/** How long to wait after the given (1-based) failed attempt. */
export function backoffAfter(attempts: number): number {
  const table = DELIVERY_POLICY.backoffMs;
  return table[Math.min(Math.max(attempts, 1), table.length) - 1];
}

/** Due: queued or failed and past its backoff, or a `sending` claim a dead process left behind. Never auth. */
function dueWhere(now: number): SQL {
  return and(
    ne(emailOutbox.category, "auth"),
    or(
      and(
        inArray(emailOutbox.status, ["queued", "failed"]),
        or(isNull(emailOutbox.nextAttemptAt), lte(emailOutbox.nextAttemptAt, now)),
      ),
      and(
        eq(emailOutbox.status, "sending"),
        lt(emailOutbox.claimedAt, now - DELIVERY_POLICY.staleClaimMs),
        lt(emailOutbox.attempts, DELIVERY_POLICY.maxAttempts),
      ),
    ),
  ) as SQL;
}

/** One specific row, only if it is still freshly queued. The after() kick uses this. */
function freshWhere(id: number, now: number): SQL {
  return and(
    eq(emailOutbox.id, id),
    eq(emailOutbox.status, "queued"),
    ne(emailOutbox.category, "auth"),
    or(isNull(emailOutbox.nextAttemptAt), lte(emailOutbox.nextAttemptAt, now)),
  ) as SQL;
}

type Claimed = {
  id: number;
  kind: string;
  category: string;
  toAddress: string;
  subject: string;
  bodyText: string;
  relatedRef: string | null;
  orderId: number | null;
  attempts: number;
  claimedAt: number | null;
};

/**
 * Take up to `limit` rows matching `where`, atomically.
 *
 * The subquery locks candidate rows FOR UPDATE SKIP LOCKED, so a concurrent
 * drain skips them rather than waiting; the outer UPDATE repeats the
 * condition, so a row that stopped matching between the two (claimed and
 * committed by another drain under READ COMMITTED) is not taken twice. What
 * RETURNING hands back is this drain's, exclusively.
 *
 * `id = any(array(subquery))`, NOT `id in (subquery)`: with IN, Postgres may
 * plan the subquery as the inner side of a join and re-scan it, and every
 * re-scan finds a fresh `limit` rows — the test suite caught one "batch of 5"
 * claiming all 20 queued rows. ARRAY() evaluates the subquery exactly once.
 */
async function claim(where: SQL, now: number, limit: number): Promise<Claimed[]> {
  const candidates = db
    .select({ id: emailOutbox.id })
    .from(emailOutbox)
    .where(where)
    .orderBy(sql`coalesce(${emailOutbox.nextAttemptAt}, ${emailOutbox.createdAt}) asc`, asc(emailOutbox.id))
    .limit(limit)
    .for("update", { skipLocked: true });

  return await db
    .update(emailOutbox)
    .set({
      status: "sending",
      claimedAt: now,
      attempts: sql`${emailOutbox.attempts} + 1`,
      updatedAt: now,
    })
    .where(and(sql`${emailOutbox.id} = any(array(${candidates}))`, where))
    .returning({
      id: emailOutbox.id,
      kind: emailOutbox.kind,
      category: emailOutbox.category,
      toAddress: emailOutbox.toAddress,
      subject: emailOutbox.subject,
      bodyText: emailOutbox.bodyText,
      relatedRef: emailOutbox.relatedRef,
      orderId: emailOutbox.orderId,
      attempts: emailOutbox.attempts,
      claimedAt: emailOutbox.claimedAt,
    });
}

type Outcome = "sent" | "failed" | "dead" | "lost" | "held" | "cancelled";

/**
 * The kinds the recipient can turn off, and the consent purpose each answers
 * to. Every row of these kinds passes preflight() at send time.
 */
const OPT_OUT_KINDS: Partial<Record<EmailKind, ContactKind>> = {
  storage_reminder: "service_reminders",
};

type Preflight =
  /** `text`, when present, is the body to send in place of the stored one. */
  | { go: true; headers?: Record<string, string>; text?: string }
  /** The recipient has turned this mail off since it was queued. */
  | { go: false; cancel: string }
  /** Cannot be sent as it stands; recorded like a provider refusal. */
  | { go: false; refusal: SendResult & { ok: false } };

/**
 * The send-time checks for mail the recipient can turn off: consent now (not
 * when it was queued), the recipient's own unsubscribe link in the body, and
 * the one-click headers. Never throws.
 */
async function preflight(row: Claimed): Promise<Preflight> {
  const purpose = OPT_OUT_KINDS[row.kind as EmailKind];
  if (!purpose) return { go: true };
  const refuse = (error: string): Preflight => ({ go: false, refusal: { ok: false, permanent: true, error } });
  const hold = (error: string): Preflight => ({ go: false, refusal: { ok: false, permanent: false, error } });

  // Nothing can make "[erased]" or a typo deliverable, and it is not a missing key either.
  if (!isMailbox(row.toAddress)) return refuse("refused: the recipient is not an email address");
  try {
    if (!(await mayContact(row.toAddress, purpose))) {
      return { go: false, cancel: "cancelled: the recipient turned these emails off before it was sent" };
    }
    /* CASL s.11: the opt-out must be IN the message. Checked on the link's
       path, which is this address and purpose sealed with the server's key,
       not on the whole URL: a reminder queued before the site's origin
       changed (the planned domain move) is still the right message. Its link
       is rewritten to the CURRENT origin as it goes, so what the customer
       gets works today. A body without the path — queued by something that
       skipped the footer, or under a key since rotated — can never become
       sendable. */
    const path = `/unsubscribe/${unsubscribeToken(row.toAddress, purpose)}`;
    if (!row.bodyText.includes(path)) return refuse("refused: the body does not carry this recipient's unsubscribe link");
    const current = unsubscribeUrl(row.toAddress, purpose);
    // The token is base64url, so the path needs no escaping; \S* takes the origin in front of it, whatever it was.
    const text = row.bodyText.replace(new RegExp(String.raw`\S*${path}(?![A-Za-z0-9_-])`, "g"), current);
    return { go: true, headers: listUnsubscribeHeaders(row.toAddress, purpose), ...(text === row.bodyText ? {} : { text }) };
  } catch (error) {
    // A missing key or origin can be fixed, and a failed read can pass: both retry on the backoff.
    if (error instanceof UnsubscribeUnavailableError) {
      return /not an email address/.test(error.message)
        ? refuse("refused: the recipient is not an email address")
        : hold(`held: unsubscribe links cannot be made (${/SITE_ORIGIN/.test(error.message) ? "SITE_ORIGIN" : "APP_ENCRYPTION_KEY"} is not set)`);
    }
    return hold("held: the consent check failed");
  }
}

/**
 * A swap reminder cancelled at send time was never sent, so the contract it
 * was for must not go on saying the customer was reminded: the rack, the
 * admin and the customer's own storage page all read reminder_sent_at. The
 * stamp is only ever set together with a queued reminder or a logged phone
 * call, and staff cannot log a call over an existing stamp, so a stamp found
 * here is the one this message set.
 */
async function forgetUnsentReminder(tx: Tx, row: Claimed, at: number): Promise<void> {
  if (row.kind !== "storage_reminder" || !row.relatedRef) return;
  await tx
    .update(storageContracts)
    .set({ reminderSentAt: null, updatedAt: at })
    .where(and(eq(storageContracts.reference, row.relatedRef), sql`${storageContracts.reminderSentAt} is not null`));
}

/** Send one claimed row and record what happened, guarded by the claim so a reclaimed row is not overwritten. */
async function deliverClaimed(provider: EmailProvider, row: Claimed, now: () => number): Promise<Outcome> {
  const checked = await preflight(row);
  const ours = and(
    eq(emailOutbox.id, row.id),
    eq(emailOutbox.status, "sending"),
    row.claimedAt === null ? isNull(emailOutbox.claimedAt) : eq(emailOutbox.claimedAt, row.claimedAt),
  );

  if (!checked.go && "cancel" in checked) {
    const at = now();
    const cancelled = await db.transaction(async (tx) => {
      const moved = await tx
        .update(emailOutbox)
        .set({
          status: "dead",
          nextAttemptAt: null,
          claimedAt: null,
          lastError: oneLine(checked.cancel, MAX.error),
          /* The dedupe key is released (kept readable, made unique by the row
             id): this message was never sent, so it must not count as the
             season's one reminder if the customer turns reminders back on. */
          dedupeKey: sql`case when ${emailOutbox.dedupeKey} is null then null else ${emailOutbox.dedupeKey} || ${":cancelled:"} || ${emailOutbox.id} end`,
          updatedAt: at,
        })
        .where(ours)
        .returning({ id: emailOutbox.id });
      if (affected(moved) === 0) return false;
      await forgetUnsentReminder(tx, row, at);
      return true;
    });
    if (!cancelled) {
      log.warn("email.claim_lost", { outboxId: row.id, kind: row.kind, outcome: "cancelled" });
      return "lost";
    }
    log.info("email.cancelled_opted_out", { outboxId: row.id, kind: row.kind });
    return "cancelled";
  }

  const result: SendResult = checked.go
    ? await sendSafely(provider, {
        outboxId: row.id,
        kind: row.kind as EmailKind,
        category: row.category as EmailCategory,
        to: row.toAddress,
        subject: row.subject,
        text: checked.text ?? row.bodyText,
        ...(checked.headers ? { headers: checked.headers } : {}),
      })
    : checked.refusal;

  const at = now();

  if (result.ok) {
    const updated = await db
      .update(emailOutbox)
      .set({
        status: "sent",
        sentAt: at,
        provider: provider.name,
        providerMessageId: result.messageId ? oneLine(result.messageId, MAX.messageId) : null,
        claimedAt: null,
        nextAttemptAt: null,
        lastError: null,
        updatedAt: at,
      })
      .where(ours)
      .returning({ id: emailOutbox.id });
    if (affected(updated) === 0) {
      log.warn("email.claim_lost", { outboxId: row.id, kind: row.kind, outcome: "sent" });
      return "lost";
    }
    return "sent";
  }

  if (result.setup) {
    /* Not this message's fault and not its attempt: hand the attempt back and
       try again shortly. It can never go dead this way, so an operator who
       fixes the sender a day later still gets every queued email out. */
    const held = await db
      .update(emailOutbox)
      .set({
        status: "failed",
        attempts: Math.max(row.attempts - 1, 0),
        nextAttemptAt: at + DELIVERY_POLICY.setupRetryMs,
        provider: provider.name,
        claimedAt: null,
        lastError: oneLine(result.error, MAX.error),
        updatedAt: at,
      })
      .where(ours)
      .returning({ id: emailOutbox.id });
    if (affected(held) === 0) {
      log.warn("email.claim_lost", { outboxId: row.id, kind: row.kind, outcome: "held" });
      return "lost";
    }
    reportSetupRejected(provider.name, result.error);
    return "held";
  }

  const dead = result.permanent || row.attempts >= DELIVERY_POLICY.maxAttempts;
  const updated = await db
    .update(emailOutbox)
    .set({
      status: dead ? "dead" : "failed",
      nextAttemptAt: dead ? null : at + backoffAfter(row.attempts),
      provider: provider.name,
      claimedAt: null,
      lastError: oneLine(result.error, MAX.error),
      updatedAt: at,
    })
    .where(ours)
    .returning({ id: emailOutbox.id });
  if (affected(updated) === 0) {
    log.warn("email.claim_lost", { outboxId: row.id, kind: row.kind, outcome: dead ? "dead" : "failed" });
    return "lost";
  }

  if (!dead) {
    log.warn("email.send_failed", { outboxId: row.id, kind: row.kind, attempts: row.attempts, reason: result.error });
    return "failed";
  }
  log.error("email.dead", undefined, {
    outboxId: row.id,
    kind: row.kind,
    attempts: row.attempts,
    permanent: result.permanent,
    reason: result.error,
  });
  await alertDead(row, result.error);
  return "dead";
}

/**
 * Tell the shop that a customer's email will never arrive, so someone phones
 * them instead. Mail that was itself for the shop is only logged: if the
 * shop's inbox is what is failing, mailing it about that goes nowhere. Never
 * throws.
 */
async function alertDead(row: Pick<Claimed, "id" | "kind" | "category" | "relatedRef" | "orderId" | "attempts">, reason: string): Promise<void> {
  if (row.category === "operational") return;
  const to = shopAlertAddress();
  if (!to) return;
  try {
    await queueEmail({
      kind: "integration_alert",
      to,
      subject: `A customer email could not be delivered${row.relatedRef ? ` (${row.relatedRef})` : ""}`,
      text: [
        "An email to a customer has been given up on and will not be sent again.",
        "Please contact the customer another way.",
        "",
        `Email           #${row.id} (${row.kind})`,
        `Reference       ${row.relatedRef ?? "none"}`,
        `Attempts        ${row.attempts}`,
        `Last error      ${reason}`,
        "",
        `Open /admin/emails and search for #${row.id} to see who it was for.`,
      ].join("\n"),
      orderId: row.orderId,
      relatedRef: row.relatedRef,
      dedupeKey: `email_dead:${row.id}`,
    });
  } catch (error) {
    log.error("email.dead_alert_failed", error, { outboxId: row.id });
  }
}

/**
 * Clean up claims a dead process left behind that cannot simply be retried:
 * an auth row (its body was never stored) and a row that already used its
 * last attempt. Both become `dead`.
 */
async function retireStaleClaims(now: number): Promise<number> {
  const stale = and(eq(emailOutbox.status, "sending"), lt(emailOutbox.claimedAt, now - DELIVERY_POLICY.staleClaimMs));

  const auth = await db
    .update(emailOutbox)
    .set({
      status: "dead",
      claimedAt: null,
      lastError: "interrupted while sending; auth mail keeps no body, so it cannot be retried",
      updatedAt: now,
    })
    .where(and(stale, eq(emailOutbox.category, "auth")))
    .returning({ id: emailOutbox.id });

  const exhausted = await db
    .update(emailOutbox)
    .set({
      status: "dead",
      claimedAt: null,
      lastError: "interrupted while sending on the final attempt",
      updatedAt: now,
    })
    .where(and(stale, ne(emailOutbox.category, "auth"), sql`${emailOutbox.attempts} >= ${DELIVERY_POLICY.maxAttempts}`))
    .returning({
      id: emailOutbox.id,
      kind: emailOutbox.kind,
      category: emailOutbox.category,
      relatedRef: emailOutbox.relatedRef,
      orderId: emailOutbox.orderId,
      attempts: emailOutbox.attempts,
    });
  for (const row of exhausted) {
    log.error("email.dead", undefined, { outboxId: row.id, kind: row.kind, attempts: row.attempts, reason: "stale claim" });
    await alertDead(row, "interrupted while sending on the final attempt");
  }
  return affected(auth) + affected(exhausted);
}

/**
 * The drain: deliver everything that is due. Run it from the scheduler every
 * minute. Safe to run concurrently with itself and with the after() kicks.
 *
 * `now` pins the clock (tests); `limit` caps how many rows one run claims.
 */
export async function deliverDue(options: { limit?: number; now?: number } = {}): Promise<DeliveryReport> {
  const clock = () => options.now ?? Date.now();
  const limit = Math.min(Math.max(Math.floor(options.limit ?? 50), 1), 500);
  const report: DeliveryReport = { claimed: 0, sent: 0, failed: 0, dead: 0 };

  report.dead += await retireStaleClaims(clock());

  const provider = emailProvider();
  if (!provider) {
    /* Nothing is claimed, so no attempt is burned while email is unconfigured;
       the rows go out once it is. emailProblems() says what is missing. */
    log.warn("email.no_provider", {});
    return report;
  }

  const started = Date.now();
  while (report.claimed < limit && Date.now() - started < DELIVERY_POLICY.budgetMs) {
    const batch = await claim(dueWhere(clock()), clock(), Math.min(DELIVERY_POLICY.batchSize, limit - report.claimed));
    if (batch.length === 0) break;
    report.claimed += batch.length;

    const outcomes = await Promise.all(batch.map((row) => deliverClaimed(provider, row, clock)));
    for (const outcome of outcomes) {
      if (outcome === "sent") report.sent += 1;
      else if (outcome === "failed" || outcome === "held") report.failed += 1;
      else if (outcome === "dead") report.dead += 1;
      else if (outcome === "cancelled") report.cancelled = (report.cancelled ?? 0) + 1;
      if (outcome === "held") report.setupRejected = true;
    }
    /* Every other row would be refused the same way. Stop here: the held rows
       keep their attempts, and the next run probes with one batch again. */
    if (report.setupRejected) break;
  }

  if (report.claimed > 0 || report.dead > 0) log.info("email.drain", { ...report });
  return report;
}

/** Deliver one freshly queued row now, if nobody else has. The after() kick. */
async function deliverOne(id: number): Promise<void> {
  const provider = emailProvider();
  if (!provider) return;
  const now = Date.now();
  const [row] = await claim(freshWhere(id, now), now, 1);
  if (row) await deliverClaimed(provider, row, Date.now);
}

export type EmailBacklog = {
  /** Customer and shop mail not yet delivered and not given up on (queued, failed, sending). */
  waiting: number;
  /** created_at of the oldest of those, or null when nothing is waiting. */
  oldestWaitingSince: number | null;
  /**
   * The most recent time a waiting row was refused because of the shop's own
   * setup (unverified sender, SES sandbox, bad key), or null. Non-null means
   * mail is held until the operator fixes the provider.
   */
  setupRejectedAt: number | null;
};

/**
 * For a health check or the admin dashboard: is mail getting out? Reads only
 * counts and times, never an address or a body. Auth rows are left out; they
 * are never retried and so never wait.
 */
export async function emailBacklog(): Promise<EmailBacklog> {
  const waiting = and(ne(emailOutbox.category, "auth"), inArray(emailOutbox.status, ["queued", "failed", "sending"]));
  const [row] = await db
    .select({
      waiting: sql<number>`count(*)::int`.mapWith(Number),
      oldest: sql<number | null>`min(${emailOutbox.createdAt})`.mapWith((value: unknown) => (value == null ? null : Number(value))),
      setupAt: sql<number | null>`max(case when ${emailOutbox.status} = 'failed' and ${emailOutbox.lastError} like ${`%${SETUP_ERROR_SUFFIX}`} then ${emailOutbox.updatedAt} end)`.mapWith(
        (value: unknown) => (value == null ? null : Number(value)),
      ),
    })
    .from(emailOutbox)
    .where(waiting);
  return {
    waiting: row?.waiting ?? 0,
    oldestWaitingSince: row?.oldest ?? null,
    setupRejectedAt: row?.setupAt ?? null,
  };
}

/* ────────────────────────────────────────────────────────────── retention ── */

/**
 * Retention (P-058): once a message has been delivered or given up on and is
 * older than `olderThanDays`, its body is replaced with a placeholder. The row
 * itself stays — kind, recipient, subject, reference and dates are the record
 * that it went, which the shop needs for disputes. Returns rows changed.
 *
 * Auth rows are included: they normally hold AUTH_BODY_PLACEHOLDER already
 * and are skipped, but a demo keeps their bodies for /demo/inbox
 * (keepsAuthBodies), and a reset link must not outlive the retention period
 * there either. Such a body becomes the auth placeholder, not the purge one,
 * and a `failed` auth row (never retried) is purged like a sent one.
 */
export async function purgeSentBodies(options: { olderThanDays: number; now?: number }): Promise<number> {
  const days = options.olderThanDays;
  if (!Number.isFinite(days) || days <= 0) {
    throw new Error("purgeSentBodies: olderThanDays must be a positive number of days.");
  }
  const now = options.now ?? Date.now();
  const cutoff = now - Math.round(days * 86_400_000);

  const changed = await db
    .update(emailOutbox)
    .set({ bodyText: authAware(PURGED_BODY_PLACEHOLDER), updatedAt: now })
    .where(
      and(
        or(
          inArray(emailOutbox.status, ["sent", "dead"]),
          and(eq(emailOutbox.category, "auth"), eq(emailOutbox.status, "failed")),
        ),
        notInArray(emailOutbox.bodyText, [PURGED_BODY_PLACEHOLDER, ERASED_BODY_PLACEHOLDER, AUTH_BODY_PLACEHOLDER]),
        sql`coalesce(${emailOutbox.sentAt}, ${emailOutbox.updatedAt}) < ${cutoff}`,
      ),
    )
    .returning({ id: emailOutbox.id });
  return affected(changed);
}

/**
 * Account closure: every email to this address loses its body and its
 * recipient, and anything not yet sent is cancelled (`dead`, never sent).
 * Call it AFTER sending the account_closed notice, so that row is erased too.
 * Pass `tx` to make it part of the closure's own transaction. Returns rows
 * changed.
 *
 * Mail to the SHOP about this customer (an appointment request with their
 * phone number) is not addressed to them and is not found here; the retention
 * purge removes those bodies on schedule.
 */
/**
 * The body a row is given when its own is removed: the auth placeholder for
 * auth mail (whose real body exists only in a demo, and is a working reset or
 * sign-in link), `placeholder` for everything else.
 */
export function authAware(placeholder: string): SQL<string> {
  return sql<string>`case when ${emailOutbox.category} = 'auth' then ${AUTH_BODY_PLACEHOLDER} else ${placeholder} end`;
}

export async function eraseEmailsTo(address: string, options: { tx?: Tx; now?: number } = {}): Promise<number> {
  const target = oneLine(address ?? "", MAX.to).toLowerCase();
  if (target === "" || target === ERASED_ADDRESS_PLACEHOLDER) return 0;
  const executor = options.tx ?? db;
  const now = options.now ?? Date.now();
  const mine = sql`lower(${emailOutbox.toAddress}) = ${target}`;

  const cancelled = await executor
    .update(emailOutbox)
    .set({
      status: "dead",
      nextAttemptAt: null,
      lastError: "cancelled: the account was closed before it was sent",
      toAddress: ERASED_ADDRESS_PLACEHOLDER,
      bodyText: authAware(ERASED_BODY_PLACEHOLDER),
      updatedAt: now,
    })
    .where(and(mine, inArray(emailOutbox.status, ["queued", "failed"])))
    .returning({ id: emailOutbox.id });

  const erased = await executor
    .update(emailOutbox)
    .set({
      toAddress: ERASED_ADDRESS_PLACEHOLDER,
      /* Every body goes. An auth row's becomes the auth placeholder: it
         normally is that already, but a demo keeps the real one (a working
         reset link) for /demo/inbox. */
      bodyText: authAware(ERASED_BODY_PLACEHOLDER),
      updatedAt: now,
    })
    .where(mine)
    .returning({ id: emailOutbox.id });

  return affected(cancelled) + affected(erased);
}

/* ───────────────────────────────────────────────────────────── re-exports ── */

export { emailProblems, useEmailProvider, type EmailProvider, type OutgoingEmail, type SendResult } from "./providers";
export {
  AUTH_BODY_PLACEHOLDER,
  ERASED_BODY_PLACEHOLDER,
  KIND_CATEGORY,
  PURGED_BODY_PLACEHOLDER,
  categoryOf,
} from "./kinds";
export {
  customerOrderNotPlacedEmail,
  orderConfirmationEmail,
  sellerParticulars,
  type CustomerOrderNotPlacedInput,
  type OrderConfirmationAppointment,
  type OrderConfirmationInput,
  type OrderConfirmationLine,
  type OrderConfirmationPayment,
  type OrderNotPlacedReason,
  type SellerParticulars,
  type TemplatedEmail,
} from "./templates";
