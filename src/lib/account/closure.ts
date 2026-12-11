import "server-only";

import { and, eq, gt, inArray, isNull, ne, or, sql, type AnyColumn, type SQL } from "drizzle-orm";

import { SHOP } from "@/components/shop/shop-info";
import {
  addresses,
  appointments,
  auditLog,
  authTokens,
  carts,
  chatConversations,
  consentEvents,
  db,
  emailOutbox,
  inventoryMovements,
  kaissaOrders,
  orders,
  refunds,
  sessions,
  storageContracts,
  users,
  vehicles,
  type Db,
  type Tx,
} from "@/db";
import { STORAGE_OCCUPYING_STATUSES } from "@/db/enums";
import { recordConsent, recordErasureSuppression } from "@/lib/compliance/consent";
import { ERASED_BODY_PLACEHOLDER, authAware, eraseEmailsTo, queueEmail } from "@/lib/email/outbox";
import { shopAlertAddress } from "@/lib/email/providers";
import { hashPassword } from "@/lib/auth/password";
import { log } from "@/lib/platform/log";
import { randomToken } from "@/lib/platform/tokens";

/**
 * Closing a customer account (PIPEDA erasure), as one transaction.
 *
 * ── WHAT IS ERASED, WHAT IS KEPT, AND WHY ────────────────────────────────────
 * The users row survives because the orders hanging off it are financial
 * records a Canadian business keeps for six years. Everything that identifies
 * the person is removed from it and from everything around it (P-022).
 * "The account's orders" means its own orders plus, when the account had
 * CONFIRMED its address (link + password, src/lib/auth/links.ts), the guest
 * orders placed under that address.
 *
 *   users              name, email (a random tombstone that cannot receive
 *                      mail), phone, city, staff notes, marketing consent,
 *                      password (unusable), second factor, verification
 *   addresses, vehicles, chat transcripts, emailed tokens, sessions   deleted
 *   orders             name -> "Closed account", email -> the tombstone, phone
 *                      and the customer's own notes -> null, and
 *                      personal_data_erased_at stamped. Lines, money, dates
 *                      and references are KEPT.
 *   appointments       the customer's note -> null
 *   the shop's notes   orders.staff_note, appointments.tech_note,
 *                      storage_contracts.notes, refunds.reason and the stock
 *                      ledger's notes on these orders are KEPT — they are the
 *                      record of the work and the money (a declined repair, a
 *                      torque check, why a refund was given) — with every form
 *                      of the customer's name, email address and phone number
 *                      cut out of them (`identifierPattern`). That is a
 *                      pattern match, not a reading of the sentence: it finds
 *                      the identifiers themselves, not a description of the
 *                      person ("her husband"), and the UI copy claims no more.
 *   consent events     kept as the record, with the address, IP and browser
 *                      replaced (a withdrawal is recorded first if consent was
 *                      live) — the account's own rows, and the guest rows
 *                      (an unsubscribe before the account existed) under the
 *                      address when the account had proved it. One row is
 *                      ADDED: a reminder withdrawal keyed on a keyed hash of
 *                      the address (recordErasureSuppression), so the opt-out
 *                      outlives the address and the reminder's opt-out default
 *                      does not come back. No marketing has ever been sent, so
 *                      there is no message this evidence would need to justify.
 *   email_outbox       every row TO the address loses its body and recipient
 *                      (eraseEmailsTo); every row ABOUT one of the orders or
 *                      appointments (by order id, or by the order, Kaissa or
 *                      appointment reference staff search by) — the shop's own
 *                      appointment requests and alerts, which quote the
 *                      customer's name, email, phone and note — loses its body
 *                      too, and has the identifiers cut out of its subject;
 *                      anything unsent is cancelled
 *   kaissa_orders      request_body (the bytes sent to the till, with the name
 *                      and email) replaced once the row is settled; a row still
 *                      being sent blocks the closure like an open order
 *   audit_log          existing rows about the account, its orders,
 *                      appointments and storage, or made BY the account, have
 *                      the same identifiers cut out of their summary and
 *                      before/after snapshots, and the account's own rows lose
 *                      its IP and address (the record of WHAT changed stays);
 *                      plus one new row: "customer closed their account", by
 *                      user id.
 *
 * NOT erased: audit or ledger rows about OTHER records that happen to quote
 * the customer (say, a promotion's audit note naming them), and anything the
 * identifiers do not literally appear in. A manual PIPEDA request covers
 * those; the closing copy does not promise them.
 *
 * NOT done here: Kaissa, the shop's till, holds its own copy of any order that
 * went through it. The website cannot erase a customer there, so the shop is
 * sent a task listing the Kaissa order ids to clean up by hand.
 *
 * ── WHAT BLOCKS IT ──────────────────────────────────────────────────────────
 * Tires in storage (closing would lose the only link between a rack and its
 * owner), and orders — own or guest — or appointments still in progress (the
 * shop would lose the phone number it needs to say the car is ready). Both
 * need a person.
 * ────────────────────────────────────────────────────────────────────────────
 */

/** Orders whose work is not finished yet. */
const OPEN_ORDER_STATUSES = ["pending", "paid", "scheduled", "in_service"] as const;
/** A set on a rack: the enum's own list, so the two cannot drift. */
const LIVE_STORAGE_STATUSES = STORAGE_OCCUPYING_STATUSES;
const LIVE_APPOINTMENT_STATUSES = ["booked", "confirmed", "in_service"] as const;

/** What the shop's notes and records show where an identifier was cut out. */
export const REMOVED_MARK = "[removed]";
/** What a settled kaissa_orders.request_body becomes. Still valid JSON. */
export const ERASED_REQUEST_BODY = JSON.stringify({ erased: "the customer closed their account" });

type Executor = Db | Tx;

/**
 * The orders a closure covers: the account's own, plus — only when the account
 * proved `guestEmail` — the guest orders placed under it.
 */
function ordersCovered(userId: number, guestEmail: string | null): SQL {
  const own = eq(orders.userId, userId);
  if (!guestEmail) return own;
  return or(own, and(isNull(orders.userId), eq(sql`lower(${orders.email})`, guestEmail)))!;
}

export type ClosureBlockers = {
  storageSets: number;
  openOrderReferences: string[];
  upcomingAppointments: number;
};

/** Sequential on purpose: inside a transaction every query shares one connection. */
async function findBlockers(
  executor: Executor,
  userId: number,
  guestEmail: string | null,
  now: number,
): Promise<ClosureBlockers> {
  const covered = ordersCovered(userId, guestEmail);
  const storage = await executor
    .select({ id: storageContracts.id })
    .from(storageContracts)
    .where(and(eq(storageContracts.userId, userId), inArray(storageContracts.status, [...LIVE_STORAGE_STATUSES])));
  const open = await executor
    .select({ reference: orders.reference })
    .from(orders)
    .where(and(covered, inArray(orders.status, [...OPEN_ORDER_STATUSES])));
  // An order still on its way to the till needs its saved body to be resent.
  const sending = await executor
    .select({ reference: orders.reference })
    .from(kaissaOrders)
    .innerJoin(orders, eq(orders.id, kaissaOrders.orderId))
    .where(and(covered, eq(kaissaOrders.state, "pending")));
  const upcoming = await executor
    .select({ id: appointments.id })
    .from(appointments)
    .where(
      and(
        or(
          eq(appointments.userId, userId),
          inArray(appointments.orderId, executor.select({ id: orders.id }).from(orders).where(covered)),
        ),
        inArray(appointments.status, [...LIVE_APPOINTMENT_STATUSES]),
        gt(appointments.endsAt, now),
      ),
    );
  return {
    storageSets: storage.length,
    openOrderReferences: [...new Set([...open, ...sending].map((row) => row.reference))],
    upcomingAppointments: upcoming.length,
  };
}

/** The address whose guest orders the account covers, or null if it never proved it. */
function provedAddress(account: { email: string; verified: number | null } | undefined): string | null {
  return account?.verified ? account.email.toLowerCase() : null;
}

export async function closureBlockers(userId: number, now = Date.now()): Promise<ClosureBlockers> {
  const [account] = await db
    .select({ email: users.email, verified: users.emailVerifiedAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return findBlockers(db, userId, provedAddress(account), now);
}

export function isBlocked(blockers: ClosureBlockers): boolean {
  return blockers.storageSets > 0 || blockers.openOrderReferences.length > 0 || blockers.upcomingAppointments > 0;
}

export type ClosureResult =
  | {
      ok: true;
      /** The address the account HAD, for the closing notice. Held in memory only. */
      formerEmail: string;
      formerName: string;
      erasedOrderIds: number[];
      kaissaOrderIds: string[];
    }
  | { ok: false; reason: "gone" | "blocked"; blockers?: ClosureBlockers };

/** The wording recorded with the consent withdrawal a closure implies. */
export const CLOSURE_WITHDRAWAL_WORDING = "Closed my account. Closing an account withdraws every marketing consent.";

/* ─────────────────────────────────────────────── cutting identifiers out ── */

/** Escape a literal for a Postgres regular expression (ARE). */
function literal(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

/** A phone number's digits, allowing whatever separators a person types between them. */
function digitRun(digits: string): string {
  return digits.split("").join("\\D{0,3}");
}

/**
 * One case-insensitive Postgres regular expression matching every form of
 * the customer's identifiers a note is likely to hold: each email address in
 * full; each name in full and each word of it (as a whole word, so "Pat" does
 * not eat "patched"); each phone number with any separators, with or without
 * the country code, and its last seven digits alone. Null when there is
 * nothing to look for. Exported for tests.
 */
export function identifierPattern(input: { names: string[]; emails: string[]; phones: string[] }): string | null {
  const literals = new Set<string>();
  const runs = new Set<string>();
  const words = new Set<string>();

  for (const email of input.emails) {
    const trimmed = email.trim();
    if (trimmed.includes("@")) literals.add(literal(trimmed));
  }
  for (const phone of input.phones) {
    let digits = phone.replace(/\D/g, "");
    if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
    if (digits.length < 7) continue;
    runs.add(digitRun(digits));
    if (digits.length > 7) runs.add(digitRun(digits.slice(-7)));
  }
  for (const name of input.names) {
    const trimmed = name.trim().replace(/\s+/g, " ");
    if (trimmed.length >= 2) words.add(literal(trimmed));
    // "Castellanos-Wright" whole (longest first, so it is cut as one), and each half on its own.
    for (const raw of [...trimmed.split(" "), ...trimmed.split(/[\s-]+/)]) {
      // "(Jr.)" -> "Jr": a word boundary cannot sit next to punctuation.
      const part = raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
      if (part.length >= 2) words.add(literal(part));
    }
  }

  const longestFirst = (a: string, b: string) => b.length - a.length;
  const alternatives = [
    ...[...literals].sort(longestFirst),
    ...[...runs].sort(longestFirst),
    ...[...words].sort(longestFirst).map((word) => `\\m${word}\\M`),
  ];
  return alternatives.length > 0 ? alternatives.join("|") : null;
}

/** `column` with every match of `pattern` cut out; NULL stays NULL. The pattern is a bound parameter. */
function redacted(column: AnyColumn, pattern: string): SQL {
  return sql`regexp_replace(${column}, ${pattern}, ${REMOVED_MARK}, 'gi')`;
}

const distinct = (values: (string | null | undefined)[]): string[] =>
  [...new Set(values.filter((value): value is string => typeof value === "string" && value.trim() !== ""))];

/* ─────────────────────────────────────────────────────────────── closure ── */

/** Who at the shop closed the account, when it was not the customer themselves. */
export type ClosedBy = { id: number; email: string; role: string };

export async function closeAccount(
  userId: number,
  now = Date.now(),
  options: { closedBy?: ClosedBy | null } = {},
): Promise<ClosureResult> {
  const closedBy = options.closedBy ?? null;
  // Outside the transaction: ~60 ms of CPU should not hold the connection.
  const unusable = await hashPassword(`closed:${randomToken()}`);
  const tombstone = `closed-${randomToken(12).toLowerCase().replace(/[^a-z0-9]/g, "x")}@account.invalid`;

  return db.transaction(async (tx) => {
    // Locked, so a concurrent profile save cannot write a name back in.
    const [account] = await tx
      .select({
        email: users.email,
        name: users.name,
        phone: users.phone,
        role: users.role,
        marketingOptIn: users.marketingOptIn,
        verified: users.emailVerifiedAt,
      })
      .from(users)
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .limit(1)
      .for("update");
    if (!account) return { ok: false, reason: "gone" } as const;
    // Customers only: an owner or staff login is the shop's (see closeAccountAction).
    if (account.role !== "customer") return { ok: false, reason: "blocked" } as const;

    const guestEmail = provedAddress(account);
    const covered = ordersCovered(userId, guestEmail);

    // Re-checked inside the lock, guest orders included: the page's check may be minutes old.
    const blockers = await findBlockers(tx, userId, guestEmail, now);
    if (isBlocked(blockers)) return { ok: false, reason: "blocked", blockers } as const;

    const formerEmail = account.email;

    /* Every form of who they were, read BEFORE anything is overwritten: the
       account's own details and whatever was typed at each checkout. */
    const typedAtCheckout = await tx
      .select({ name: orders.name, email: orders.email, phone: orders.phone })
      .from(orders)
      .where(covered);
    const pattern = identifierPattern({
      names: distinct([account.name, ...typedAtCheckout.map((row) => row.name)]),
      emails: distinct([formerEmail, ...typedAtCheckout.map((row) => row.email)]),
      phones: distinct([account.phone, ...typedAtCheckout.map((row) => row.phone)]),
    });

    if (account.marketingOptIn) {
      await recordConsent(
        {
          userId,
          email: formerEmail,
          kind: "marketing_email",
          action: "withdrawn",
          source: "account",
          wording: CLOSURE_WITHDRAWAL_WORDING,
        },
        tx,
      );
    }

    /* Before the address is replaced anywhere: every consent row is about to
       be re-keyed to the tombstone, which would leave mayContact() nothing to
       find under the real address — and the reminder is opt-out, so "nothing"
       reads as "allowed". The suppression row is keyed on a keyed hash of the
       address with no user id, so the re-keying below leaves it alone. Without
       APP_ENCRYPTION_KEY it cannot be written; production refuses to boot
       without the key, and elsewhere the closure is not held up for it. */
    if (!(await recordErasureSuppression(formerEmail, tx))) {
      log.warn("account.closure_suppression_unavailable", { userId, reason: "APP_ENCRYPTION_KEY is not set" });
    }

    await tx
      .update(users)
      .set({
        email: tombstone,
        name: "Closed account",
        phone: null,
        city: null,
        notes: null,
        marketingOptIn: false,
        passwordHash: unusable.passwordHash,
        passwordSalt: unusable.passwordSalt,
        emailVerifiedAt: null,
        totpSecretEnc: null,
        totpEnabledAt: null,
        totpRecoveryHashes: null,
        deletedAt: now,
        updatedAt: now,
      })
      .where(eq(users.id, userId));

    // Saved addresses and vehicles are personal and carry no accounting value.
    await tx.delete(addresses).where(eq(addresses.userId, userId));
    await tx.delete(vehicles).where(eq(vehicles.userId, userId));

    // An open basket is not a record of anything.
    await tx
      .update(carts)
      .set({ status: "abandoned", updatedAt: now })
      .where(and(eq(carts.userId, userId), eq(carts.status, "active")));

    /* The orders stay; who placed them does not. Guest orders placed under the
       same address are included only when the account had PROVED that address
       — otherwise closing an account could erase a stranger's orders. */
    const erased = await tx
      .update(orders)
      .set({
        name: "Closed account",
        email: tombstone,
        phone: null,
        notes: null,
        ...(pattern ? { staffNote: redacted(orders.staffNote, pattern) } : {}),
        personalDataErasedAt: now,
        updatedAt: now,
      })
      .where(covered)
      .returning({ id: orders.id, reference: orders.reference });
    const erasedOrderIds = erased.map((row) => row.id);

    const appointmentScope =
      erasedOrderIds.length > 0
        ? or(eq(appointments.userId, userId), inArray(appointments.orderId, erasedOrderIds))!
        : eq(appointments.userId, userId);
    const touchedAppointments = await tx
      .update(appointments)
      .set({
        customerNote: null,
        ...(pattern ? { techNote: redacted(appointments.techNote, pattern) } : {}),
        updatedAt: now,
      })
      .where(appointmentScope)
      .returning({ id: appointments.id, reference: appointments.reference });
    const appointmentIds = touchedAppointments.map((row) => row.id);

    const storageScope =
      erasedOrderIds.length > 0
        ? or(eq(storageContracts.userId, userId), inArray(storageContracts.orderId, erasedOrderIds))!
        : eq(storageContracts.userId, userId);
    const storageIds = (
      await tx.select({ id: storageContracts.id }).from(storageContracts).where(storageScope)
    ).map((row) => row.id);
    if (pattern && storageIds.length > 0) {
      await tx
        .update(storageContracts)
        .set({ notes: redacted(storageContracts.notes, pattern), updatedAt: now })
        .where(inArray(storageContracts.id, storageIds));
    }

    /* The money and stock records on these orders stay; a staff member's
       free-text reason or note on them may have quoted the customer. */
    if (pattern && erasedOrderIds.length > 0) {
      await tx
        .update(refunds)
        .set({ reason: redacted(refunds.reason, pattern), updatedAt: now })
        .where(inArray(refunds.orderId, erasedOrderIds));
      await tx
        .update(inventoryMovements)
        .set({ note: redacted(inventoryMovements.note, pattern), updatedAt: now })
        .where(inArray(inventoryMovements.orderId, erasedOrderIds));
    }

    // Transcripts go entirely; messages cascade.
    await tx.delete(chatConversations).where(eq(chatConversations.userId, userId));
    // Spent and unspent links alike: they hold the IP each was requested from.
    await tx.delete(authTokens).where(eq(authTokens.userId, userId));
    // Signed out everywhere, in the same commit (P-011).
    await tx.delete(sessions).where(eq(sessions.userId, userId));

    /* The account's own rows, and — under the same rule as guest orders — rows
       recorded against the address with no account (an unsubscribe link used
       before signing up) once the account had PROVED the address. Unproved,
       those rows may be a stranger's, and are left as they are. The
       suppression row above is keyed "erased:…", so neither branch reaches it. */
    await tx
      .update(consentEvents)
      .set({ email: tombstone, ip: null, userAgent: null, updatedAt: now })
      .where(
        guestEmail
          ? or(eq(consentEvents.userId, userId), and(isNull(consentEvents.userId), eq(sql`lower(${consentEvents.email})`, guestEmail)))
          : eq(consentEvents.userId, userId),
      );

    const kaissaRows =
      erasedOrderIds.length > 0
        ? await tx
            .select({ externalOrderId: kaissaOrders.externalOrderId, kaissaOrderNumber: kaissaOrders.kaissaOrderNumber })
            .from(kaissaOrders)
            .where(inArray(kaissaOrders.orderId, erasedOrderIds))
        : [];
    const kaissaOrderIds = kaissaRows.map((row) => row.kaissaOrderNumber ?? row.externalOrderId);
    if (erasedOrderIds.length > 0) {
      /* The exact bytes sent to the till carry the name and email. Only a
         `pending` row is ever read again (to resend), and a pending row
         blocked the closure above, so every row here is settled. */
      await tx
        .update(kaissaOrders)
        .set({
          requestBody: ERASED_REQUEST_BODY,
          ...(pattern
            ? {
                lastUserMessage: redacted(kaissaOrders.lastUserMessage, pattern),
                exceptions: redacted(kaissaOrders.exceptions, pattern),
              }
            : {}),
          updatedAt: now,
        })
        .where(and(inArray(kaissaOrders.orderId, erasedOrderIds), ne(kaissaOrders.state, "pending")));
    }

    // Mail TO the customer.
    await eraseEmailsTo(formerEmail, { tx, now });

    /* Mail ABOUT their orders and appointments, whoever it went to: the
       shop's own appointment requests and alerts quote the customer's name,
       email, phone and note (kaissa/notify.ts orderBlock). Found by order id,
       or by the reference staff search by when a row carries no order id. The
       body goes; the subject keeps the reference, minus any identifier.
       Anything unsent is cancelled — a placeholder is not worth delivering. */
    const references = distinct([
      ...erased.map((row) => row.reference),
      ...kaissaRows.map((row) => row.externalOrderId),
      ...kaissaOrderIds,
      ...touchedAppointments.map((row) => row.reference),
    ]);
    const aboutThem: SQL[] = [];
    if (erasedOrderIds.length > 0) aboutThem.push(inArray(emailOutbox.orderId, erasedOrderIds));
    if (references.length > 0) aboutThem.push(inArray(emailOutbox.relatedRef, references));
    if (aboutThem.length > 0) {
      const outboxScope = or(...aboutThem)!;
      await tx
        .update(emailOutbox)
        .set({
          status: "dead",
          nextAttemptAt: null,
          lastError: "cancelled: the customer closed their account before it was sent",
          updatedAt: now,
        })
        .where(and(outboxScope, inArray(emailOutbox.status, ["queued", "failed"])));
      await tx
        .update(emailOutbox)
        .set({
          // An auth row's body becomes the auth placeholder: in a demo it is a real, working link.
          bodyText: authAware(ERASED_BODY_PLACEHOLDER),
          ...(pattern ? { subject: redacted(emailOutbox.subject, pattern) } : {}),
          updatedAt: now,
        })
        .where(outboxScope);
    }

    /* The change log keeps WHAT changed and who changed it; a staff member's
       note edit or a status change may have quoted the customer, so the same
       identifiers are cut out of the rows about this account's records. */
    const about: SQL[] = [
      eq(auditLog.userId, userId),
      and(eq(auditLog.entity, "user"), eq(auditLog.entityId, userId))!,
    ];
    if (erasedOrderIds.length > 0) about.push(and(eq(auditLog.entity, "order"), inArray(auditLog.entityId, erasedOrderIds))!);
    if (appointmentIds.length > 0) about.push(and(eq(auditLog.entity, "appointment"), inArray(auditLog.entityId, appointmentIds))!);
    if (storageIds.length > 0) about.push(and(eq(auditLog.entity, "storage_contract"), inArray(auditLog.entityId, storageIds))!);
    if (pattern) {
      await tx
        .update(auditLog)
        .set({
          summary: redacted(auditLog.summary, pattern),
          before: redacted(auditLog.before, pattern),
          after: redacted(auditLog.after, pattern),
          updatedAt: now,
        })
        .where(or(...about));
    }
    /* What the customer did themselves was logged with their IP and a frozen
       copy of their address; staff rows keep the staff member's. */
    await tx.update(auditLog).set({ ip: null, actorEmail: null, updatedAt: now }).where(eq(auditLog.userId, userId));

    const [audit] = await tx
      .insert(auditLog)
      .values({
        /* The line that records the closure names whoever did it, inside the
           same transaction: the customer, or the owner acting at their request.
           Never the customer's details either way; they are erased now. */
        ...(closedBy
          ? {
              userId: closedBy.id,
              actorEmail: closedBy.email,
              actorRole: closedBy.role,
              action: "account.closed_by_shop",
              summary: `Closed customer account #${userId} at the customer's request; ${erasedOrderIds.length} order(s) de-identified`,
            }
          : {
              userId,
              actorEmail: null,
              actorRole: "customer",
              action: "account.closed",
              summary: `Customer closed their account; ${erasedOrderIds.length} order(s) de-identified`,
            }),
        entity: "user",
        entityId: userId,
        occurredAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: auditLog.id });

    /* The till keeps its own copy. Tell the shop, with nothing in the email
       that names the customer: the Kaissa order numbers are enough to find
       them. Queued in this transaction, so the task exists iff the closure
       does. */
    if (kaissaOrderIds.length > 0) {
      await queueEmail(
        {
          kind: "integration_alert",
          to: shopAlertAddress() ?? SHOP.email,
          subject: "A customer closed their account: erase their details in Kaissa",
          text: [
            "A customer closed their online account. The website has removed their name, email and",
            "phone number from its copy of their orders. Kaissa holds its own copy of these orders;",
            "remove the customer's personal details from them in Kaissa by hand:",
            "",
            ...kaissaOrderIds.map((id) => `  ${id}`),
            "",
            "Keep the sales records themselves — amounts, dates and items stay for six years.",
          ].join("\n"),
          dedupeKey: `account_closed_kaissa:${audit!.id}`,
        },
        { tx },
      );
    }

    return { ok: true, formerEmail, formerName: account.name, erasedOrderIds, kaissaOrderIds } as const;
  });
}
