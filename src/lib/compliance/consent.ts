import "server-only";

import { createHmac } from "node:crypto";

import { and, desc, eq, isNull, like, not, notInArray, or, sql, type SQL } from "drizzle-orm";

import { consentEvents, db, users, type Db, type Tx } from "@/db";
import type { ConsentAction, ConsentKind, ConsentSource } from "@/db/enums";
import { SHOP_IDENTITY_LINE } from "@/components/shop/shop-info";

import { deriveAppKey } from "./app-key";

/**
 * Recording consent — the evidence CASL asks for.
 *
 * ── WHY AN EVENT LOG AND NOT A CHECKBOX ─────────────────────────────────────
 * Under CASL the sender carries the burden of PROVING express consent: when it
 * was given, how, and what the person was shown. `users.marketingOptIn = true`
 * proves none of that. So every grant and withdrawal is an append-only row
 * here, with the exact wording, and `users.marketingOptIn` is kept as the
 * current state of the swap REMINDER (it was the launch checkbox, and the
 * reminder job selects on it) for fast reads. The two are written in the same
 * transaction, so they cannot disagree.
 *
 * ── TWO PURPOSES, TWO RULES ─────────────────────────────────────────────────
 *   service_reminders  The swap-season reminder for tires the customer already
 *                      has in storage. Transactional under CASL s.6(6) (see
 *                      src/lib/email/kinds.ts), so it needs no consent — but
 *                      the customer can always stop it. OPT-OUT: allowed until
 *                      a `withdrawn` event says otherwise.
 *   marketing_email    Promotions. Needs express consent. OPT-IN: allowed only
 *                      while the latest event is a `granted` one under wording
 *                      on the approved allowlist (APPROVED_PROMOTIONS_TAGS,
 *                      empty until the lawyer approves a wording).
 *
 * Consent follows the ADDRESS, not the account: CASL is about an electronic
 * address, an unsubscribe link carries no account, and a guest who never
 * registered must be able to opt out too. Lookups are on lower(email).
 * ────────────────────────────────────────────────────────────────────────────
 */

export type ConsentInput = {
  userId: number | null;
  email: string;
  kind: ConsentKind;
  action: ConsentAction;
  source: ConsentSource;
  /** The exact words or the document version the person saw. Required: it IS the proof. */
  wording: string;
  ip?: string | null;
  userAgent?: string | null;
  /** The staff member recording a consent given in person or by phone. */
  recordedBy?: number | null;
};

/** The purposes a person can opt in to or out of by email. */
export type ContactKind = Extract<ConsentKind, "service_reminders" | "marketing_email">;

export const CONTACT_KINDS: readonly ContactKind[] = ["service_reminders", "marketing_email"];

/* ─────────────────────────────────────────────────────────────── wording ── */

/**
 * The wording shown beside the single opt-in checkbox the site launched with,
 * at sign-up and in the account. Kept byte-for-byte: rows already recorded
 * under it (the seed, any early registrations) must still match it.
 *
 * Its scope is the swap reminder and "Nothing else", so a `marketing_email`
 * grant under THIS wording is not consent to promotions — see
 * wordingCoversPromotions().
 */
export const MARKETING_CONSENT_WORDING_V1 =
  "Send me the changeover reminder: one message before the weather turns, and one in spring. " +
  "Nothing else, and I can turn it off at any time. (marketing-consent v1)";

/**
 * Who is asking, in the words beside every consent checkbox. CASL wants the
 * person seeking consent identified, with a way to reach them, at the moment
 * consent is sought.
 */
/* One definition, shared with the client-side forms that show it beside the
   checkbox (src/components/shop/shop-info.ts), so the words recorded as
   evidence and the words on screen cannot drift apart. */
export const CONSENT_IDENTITY = SHOP_IDENTITY_LINE;

/**
 * The swap-reminder checkbox (kind `service_reminders`). Bump the version tag
 * whenever the words change, including the identity line. Record `granted` when
 * it is ticked and `withdrawn` when it is left clear or cleared: the reminder
 * is opt-out, so "left clear" is the one answer that has to be written down.
 */
export const SERVICE_REMINDER_WORDING_V1 =
  "Email me the changeover reminder for tires I store with the shop: one message before winter and one in spring. " +
  `Nothing else. I can turn it off at any time from the link in the email or from my account. ${CONSENT_IDENTITY} ` +
  "(service-reminders v1)";

/**
 * The promotions checkbox (kind `marketing_email`). A PROPOSAL: the owner has
 * not decided to send promotional email at all, and the lawyer must approve
 * the wording before a form shows it. Until then no form should offer it, and
 * mayContact(…, "marketing_email") is false for everyone.
 */
export const PROMOTIONS_WORDING_DRAFT =
  "Email me offers and news from the shop, at most once a month. " +
  `I can unsubscribe at any time from the link in every email or from my account. ${CONSENT_IDENTITY} ` +
  "(promotions draft - not approved)";

/**
 * Grants recorded under these wordings are consent to the swap reminder only,
 * whatever `kind` they were filed under. The launch checkbox was stored as
 * `marketing_email` with a "Nothing else" scope; honouring it as consent to
 * promotions would be exactly the over-reach CASL penalises.
 *
 * Matched on the version tag at the end rather than the whole text, because
 * the identity line inside a wording changes with the shop's particulars (the
 * business is being renamed) and a row recorded before that change must still
 * be recognised for what it was.
 */
const REMINDER_ONLY_TAGS = ["(marketing-consent v1)", "(service-reminders v"] as const;

/**
 * The version tags of promotions wording the shop's lawyer has APPROVED. A
 * `marketing_email` grant counts as consent to promotions only when its
 * wording carries one of these tags.
 *
 * This is an allowlist on purpose, and it is EMPTY today: the owner has not
 * decided to send promotional email and no wording has been approved, so
 * mayContact(…, "marketing_email") is false for everyone. Any wording nobody
 * listed here (a mistyped tag, the unapproved draft, a new reminder wording
 * such as "(marketing-consent v2)") therefore never counts as promotions
 * consent. To approve a wording: add it as a constant beside
 * PROMOTIONS_WORDING_DRAFT with its own tag, e.g. "(promotions v1)", and put
 * that tag here in the same reviewed change.
 */
const APPROVED_PROMOTIONS_TAGS: readonly string[] = [];

/** Test-only override of APPROVED_PROMOTIONS_TAGS; null means "use the real list". */
let approvedPromotionsOverride: readonly string[] | null = null;

/**
 * For tests only: pretend these promotions tags are approved (null resets).
 * Refused in production, so it can never widen what the live shop mails under.
 */
export function approvePromotionsTagsForTests(tags: readonly string[] | null): void {
  if (process.env.NODE_ENV === "production") {
    throw new Error("approvePromotionsTagsForTests is not available in production.");
  }
  approvedPromotionsOverride = tags;
}

function isReminderOnlyWording(wording: string): boolean {
  return REMINDER_ONLY_TAGS.some((tag) => wording.includes(tag));
}

/** Whether a recorded wording was APPROVED promotions wording. Unknown wording never is. */
export function wordingCoversPromotions(wording: string): boolean {
  if (isReminderOnlyWording(wording)) return false;
  const approved = approvedPromotionsOverride ?? APPROVED_PROMOTIONS_TAGS;
  return approved.some((tag) => wording.includes(tag));
}

/** What the unsubscribe page records as the words the person acted on. */
export const UNSUBSCRIBE_WORDING = {
  service_reminders: "Unsubscribe page: stop the swap-season reminder emails. (unsubscribe v1)",
  marketing_email: "Unsubscribe page: stop offers and news emails. (unsubscribe v1)",
} as const satisfies Record<ContactKind, string>;

/** What a staff member records when a customer asks, in person or by phone, to stop. */
export const STAFF_OPT_OUT_WORDING = {
  service_reminders: "Customer asked the shop in person or by phone to stop the swap-season reminders. (staff opt-out v1)",
  marketing_email: "Customer asked the shop in person or by phone to stop offers and news. (staff opt-out v1)",
} as const satisfies Record<ContactKind, string>;

/**
 * The `marketing_email` WITHDRAWAL wordings that are known to be about
 * promotions only, so they leave the swap reminder alone. Matched exactly.
 *
 * Grants are read narrowly and withdrawals broadly. A `marketing_email`
 * withdrawal under any OTHER wording (account closure's "withdraws every
 * marketing consent", an import, a wording nobody listed) also stops the
 * reminder: when it is unclear what a person asked to stop, the shop stops
 * more, never less. A withdrawal under approved promotions wording (unticking
 * the promotions box) is promotions-only too; see isReminderEvent(). If one of
 * these strings is ever edited, rows recorded under the old text fall back to
 * the broad reading, which is the safe direction.
 */
const PROMOTIONS_ONLY_WITHDRAWALS: readonly string[] = [UNSUBSCRIBE_WORDING.marketing_email, STAFF_OPT_OUT_WORDING.marketing_email];

/** Whether an event decides the swap reminder (see latestReminderConsent). */
function isReminderEvent(kind: ConsentKind, action: ConsentAction, wording: string): boolean {
  if (kind === "service_reminders") return true;
  if (kind !== "marketing_email") return false;
  if (isReminderOnlyWording(wording)) return true;
  return action === "withdrawn" && !PROMOTIONS_ONLY_WITHDRAWALS.includes(wording) && !wordingCoversPromotions(wording);
}

/** The same rule as isReminderEvent(), as a WHERE clause over consent_events. */
function reminderEventClause(): SQL {
  const reminderOnlyWording = or(...REMINDER_ONLY_TAGS.map((tag) => like(consentEvents.wording, `%${tag}%`)));
  const approved = approvedPromotionsOverride ?? APPROVED_PROMOTIONS_TAGS;
  const broadWithdrawal = and(
    eq(consentEvents.action, "withdrawn"),
    notInArray(consentEvents.wording, [...PROMOTIONS_ONLY_WITHDRAWALS]),
    ...approved.map((tag) => not(like(consentEvents.wording, `%${tag}%`))),
  );
  return or(
    eq(consentEvents.kind, "service_reminders"),
    and(eq(consentEvents.kind, "marketing_email"), or(reminderOnlyWording, broadWithdrawal)),
  )!;
}

/* ───────────────────────────────────────────────── erased-address suppression ── */

/**
 * The wording of the suppression row an account closure leaves behind. Bump
 * the tag if the words change.
 */
export const ERASURE_SUPPRESSION_WORDING =
  "Account closed and the address erased. Kept only as a keyed hash, so the swap-reminder opt-out " +
  "survives the erasure. (erasure suppression v1)";

const ERASED_PREFIX = "erased:";

/**
 * The stand-in for an erased address in consent_events.email: a keyed HMAC of
 * the normalised address, so the row cannot be read back to the address (an
 * unkeyed hash of an email is reversible by guessing) yet the shop can still
 * tell "this address asked to stop". Null without APP_ENCRYPTION_KEY.
 *
 * Rotating APP_ENCRYPTION_KEY orphans these rows, as it does unsubscribe
 * links: an erased address would then read as "never asked", which for the
 * reminder means "allowed" again.
 */
export function erasedAddressKey(email: string): string | null {
  const key = deriveAppKey("erased-address/v1", 32);
  if (!key) return null;
  return ERASED_PREFIX + createHmac("sha256", key).update(normaliseEmail(email)).digest("hex");
}

/**
 * Keep a closed account's opt-out after its address is erased.
 *
 * Account closure re-keys every consent_events row to a tombstone address,
 * which is right for erasure but leaves nothing for mayContact() to find under
 * the real address, so the opt-out default ("reminders allowed") would come
 * back. This writes one `service_reminders` withdrawal keyed on
 * erasedAddressKey() with no userId (so the closure's re-keying, which is by
 * userId, leaves it alone). A later grant at the same address — the person
 * signs up again and ticks the box — is newer, and wins.
 *
 * Call it inside the closure's transaction, with the address as it was before
 * it was replaced. Returns false, writing nothing, when APP_ENCRYPTION_KEY is
 * not configured (production refuses to boot without it).
 */
export async function recordErasureSuppression(email: string, tx?: Tx): Promise<boolean> {
  const key = erasedAddressKey(email);
  if (!key) return false;
  const input: ConsentInput = {
    userId: null,
    email: key,
    kind: "service_reminders",
    action: "withdrawn",
    source: "account",
    wording: ERASURE_SUPPRESSION_WORDING,
  };
  if (tx) await write(tx, input, Date.now());
  else await db.transaction((inner) => write(inner, input, Date.now()));
  return true;
}

/** consent_events rows about this address: under it, or under its erased-address key. */
function aboutAddress(email: string): SQL {
  const byAddress = sql`lower(${consentEvents.email}) = ${normaliseEmail(email)}`;
  const key = erasedAddressKey(email);
  return key ? or(byAddress, eq(consentEvents.email, key))! : byAddress;
}

/* ──────────────────────────────────────────────────────────────── writing ── */

export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

async function write(executor: Tx | Db, input: ConsentInput, now: number): Promise<void> {
  const wording = input.wording.trim();
  if (!wording) throw new Error("recordConsent: wording is required; it is the proof.");
  const email = normaliseEmail(input.email);
  if (!email) throw new Error("recordConsent: email is required.");

  await executor.insert(consentEvents).values({
    userId: input.userId,
    email,
    kind: input.kind,
    action: input.action,
    source: input.source,
    wording,
    ip: input.ip ? input.ip.slice(0, 64) : null,
    userAgent: input.userAgent ? input.userAgent.slice(0, 300) : null,
    recordedBy: input.recordedBy ?? null,
    occurredAt: now,
    createdAt: now,
    updatedAt: now,
  });

  /* users.marketingOptIn is, despite its name, the cache of the SWAP
     REMINDER: it was the launch checkbox ("Send me the changeover reminder
     … Nothing else"), the account page shows it as that, and the reminder job
     selects on it. So it follows reminder events only (isReminderEvent): any
     service_reminders event, a marketing_email event under reminder-only
     wording (the launch checkbox), and a marketing_email withdrawal not known
     to be promotions-only. A promotions event never touches it, so a
     promotions grant cannot switch a withdrawn reminder back on, and a
     promotions-only withdrawal does not stop the reminder. Terms and privacy
     rows are evidence with no flag of their own. */
  if (input.userId !== null && isReminderEvent(input.kind, input.action, wording)) {
    await executor
      .update(users)
      .set({ marketingOptIn: input.action === "granted", updatedAt: now })
      .where(eq(users.id, input.userId));
  }
}


/**
 * Record one consent event. Pass `tx` when the caller is already inside a
 * transaction (registration creates the user and records consent together).
 */
export async function recordConsent(input: ConsentInput, tx?: Tx): Promise<void> {
  const now = Date.now();
  if (tx) {
    await write(tx, input, now);
    return;
  }
  await db.transaction(async (inner) => {
    await write(inner, input, now);
  });
}

/* ──────────────────────────────────────────────────────────────── reading ── */

export type ConsentRecord = {
  id: number;
  kind: ConsentKind;
  action: ConsentAction;
  source: ConsentSource;
  wording: string;
  occurredAt: number;
};

/** The most recent event for an address and purpose, or null if none was ever recorded. */
export async function latestConsent(
  email: string,
  kind: ConsentKind,
  executor: Tx | Db = db,
): Promise<ConsentRecord | null> {
  const [row] = await executor
    .select({
      id: consentEvents.id,
      kind: consentEvents.kind,
      action: consentEvents.action,
      source: consentEvents.source,
      wording: consentEvents.wording,
      occurredAt: consentEvents.occurredAt,
    })
    .from(consentEvents)
    .where(and(aboutAddress(email), eq(consentEvents.kind, kind)))
    // Same-millisecond events (an unsubscribe double-click) resolve by insertion order.
    .orderBy(desc(consentEvents.occurredAt), desc(consentEvents.id))
    .limit(1);
  return row ? (row as ConsentRecord) : null;
}

/**
 * The latest event that decides the swap reminder for an address.
 *
 * ── WHY TWO KINDS ───────────────────────────────────────────────────────────
 * The site launched with ONE checkbox, at sign-up and in the account, whose
 * words are the reminder ("Nothing else") but whose events are filed as
 * `marketing_email` under MARKETING_CONSENT_WORDING_V1, with
 * users.marketingOptIn as its cache. Until the forms record the reminder as
 * `service_reminders` (SERVICE_REMINDER_WORDING_V1), unticking that box in the
 * account is a reminder withdrawal and must stop the reminder, and ticking it
 * again after an unsubscribe must restart it. So the reminder's state is the
 * latest of: any `service_reminders` event; any `marketing_email` event whose
 * wording was reminder-only; and any `marketing_email` WITHDRAWAL not known to
 * be about promotions only (PROMOTIONS_ONLY_WITHDRAWALS, or approved
 * promotions wording). Grants narrowly, withdrawals broadly.
 *
 * Rows under the address's erased-address key (recordErasureSuppression) count
 * too, so a closed account's opt-out outlives the erasure of its address.
 * ────────────────────────────────────────────────────────────────────────────
 */
export async function latestReminderConsent(email: string, executor: Tx | Db = db): Promise<ConsentRecord | null> {
  const [row] = await executor
    .select({
      id: consentEvents.id,
      kind: consentEvents.kind,
      action: consentEvents.action,
      source: consentEvents.source,
      wording: consentEvents.wording,
      occurredAt: consentEvents.occurredAt,
    })
    .from(consentEvents)
    .where(and(aboutAddress(email), reminderEventClause()))
    .orderBy(desc(consentEvents.occurredAt), desc(consentEvents.id))
    .limit(1);
  return row ? (row as ConsentRecord) : null;
}

/**
 * May the shop email this address for this purpose right now?
 *
 *   service_reminders  yes, unless the latest reminder event (see
 *                      latestReminderConsent) is a withdrawal. A withdrawal
 *                      known to be of PROMOTIONS only does not stop the
 *                      reminder: they are different purposes, and the page
 *                      that stops one says so. Any other marketing withdrawal
 *                      does, as does a closed account's erasure suppression.
 *   marketing_email    only if the latest promotions event is a grant, under
 *                      wording that covered promotions and was approved.
 *
 * The jobs unit calls this immediately before queueing each reminder, and the
 * commercial-send guard calls it again before anything promotional goes out.
 */
export async function mayContact(email: string, kind: ContactKind, executor: Tx | Db = db): Promise<boolean> {
  if (kind === "service_reminders") {
    return (await latestReminderConsent(email, executor))?.action !== "withdrawn";
  }
  const latest = await latestConsent(email, kind, executor);
  return latest !== null && latest.action === "granted" && wordingCoversPromotions(latest.wording);
}

/**
 * Every consent event for an account's address(es), oldest first — for the
 * customer's data export and the admin customer page. Includes rows recorded
 * against the address before the account existed (an unsubscribe as a guest).
 */
export async function consentHistory(
  subject: { userId: number | null; email: string },
  executor: Tx | Db = db,
): Promise<(ConsentRecord & { email: string; recordedBy: number | null })[]> {
  const byEmail = aboutAddress(subject.email);
  const where = subject.userId === null ? byEmail : sql`(${byEmail} or ${consentEvents.userId} = ${subject.userId})`;
  const rows = await executor
    .select({
      id: consentEvents.id,
      email: consentEvents.email,
      kind: consentEvents.kind,
      action: consentEvents.action,
      source: consentEvents.source,
      wording: consentEvents.wording,
      recordedBy: consentEvents.recordedBy,
      occurredAt: consentEvents.occurredAt,
    })
    .from(consentEvents)
    .where(where)
    .orderBy(consentEvents.occurredAt, consentEvents.id);
  return rows as (ConsentRecord & { email: string; recordedBy: number | null })[];
}

/**
 * Withdraw one or more purposes for an address, writing a row only where the
 * current state is not already "withdrawn" — so a replayed unsubscribe or a
 * second click adds nothing. Links the event to the live account at that
 * address, if there is one. Returns the kinds that actually changed.
 */
export async function withdrawConsent(input: {
  email: string;
  kinds: readonly ContactKind[];
  source: ConsentSource;
  wording: Record<ContactKind, string>;
  ip?: string | null;
  userAgent?: string | null;
  recordedBy?: number | null;
}): Promise<ContactKind[]> {
  const email = normaliseEmail(input.email);
  return db.transaction(async (tx) => {
    /* One withdrawal per address at a time. Without this, a double-click (or
       a mail client's one-click racing the page's button) has both
       transactions read "not withdrawn yet" and write two rows. Transaction-
       scoped, so it is released at commit and is safe on the pooler. */
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`consent:${email}`}))`);

    const [account] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(sql`lower(${users.email}) = ${email}`, isNull(users.deletedAt)))
      .limit(1);

    const changed: ContactKind[] = [];
    for (const kind of input.kinds) {
      const latest = kind === "service_reminders" ? await latestReminderConsent(email, tx) : await latestConsent(email, kind, tx);
      if (latest?.action === "withdrawn") continue;
      await write(
        tx,
        {
          userId: account?.id ?? null,
          email,
          kind,
          action: "withdrawn",
          source: input.source,
          wording: input.wording[kind],
          ip: input.ip,
          userAgent: input.userAgent,
          recordedBy: input.recordedBy,
        },
        Date.now(),
      );
      changed.push(kind);
    }

    /* The flag (the reminder job's selector, see write()) must agree with
       the evidence even when there was no new event to write: an account
       whose flag drifted to true while its latest reminder event is a
       withdrawal would otherwise stay "on" on the account page and keep
       getting reminders. So a reminder withdrawal ALWAYS clears it, whatever
       else the address has consented to. A promotions-only withdrawal leaves
       it alone: it is not the promotions switch. */
    if (account && input.kinds.includes("service_reminders")) {
      await tx.update(users).set({ marketingOptIn: false, updatedAt: Date.now() }).where(eq(users.id, account.id));
    }
    return changed;
  });
}
