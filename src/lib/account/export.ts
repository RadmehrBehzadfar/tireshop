import "server-only";

import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";

import {
  addresses,
  appointments,
  authTokens,
  chatConversations,
  chatMessages,
  consentEvents,
  db,
  emailOutbox,
  orderDiscounts,
  orderLines,
  orders,
  promotionRedemptions,
  sessions,
  storageContracts,
  users,
  vehicles,
} from "@/db";

/**
 * Everything the shop holds about one customer, as plain data (P-063).
 *
 * PIPEDA principle 4.9 gives an individual access to the personal information
 * an organisation holds about them — all of it, including what staff wrote.
 * This file is that, self-served at /account/data. A manual request (30 days)
 * starts from the same file.
 *
 * Scoped by the user id throughout; there is no parameter that could widen it.
 * Bearer secrets are the one exclusion: session tokens and emailed links are
 * stored only as hashes, and even those are left out. Email BODIES are left
 * out too — auth mail bodies are never stored, and the rest can carry links;
 * each email is listed by what it was, when and whether it went.
 *
 * Guest orders placed under the same address are included only when the
 * account has confirmed that address — and "confirmed" means the link AND the
 * account's password together (src/lib/auth/links.ts), so an account somebody
 * else registered under this address cannot confirm it by the mailbox owner
 * (or their mail scanner) opening the link. Until then they are counted, not
 * shown. Even then the shop's internal note on a GUEST order is withheld: the
 * guest who typed this address at checkout may not be the account holder, and
 * the note was written about whoever came to the counter. It stays available
 * through a request to the shop.
 */

/** A row without the internal ids that mean nothing outside this database. */
function withoutIds<T extends { id: number; userId: number }>(row: T): Omit<T, "id" | "userId"> {
  const copy: Partial<T> = { ...row };
  delete copy.id;
  delete copy.userId;
  return copy as Omit<T, "id" | "userId">;
}

const asDate = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

export type AccountExport = {
  generatedAt: string;
  about: string;
  account: Record<string, unknown>;
  addresses: unknown[];
  vehicles: unknown[];
  orders: unknown[];
  guestOrdersUnderThisEmail: { included: boolean; count: number };
  appointments: unknown[];
  storage: unknown[];
  promotionsUsed: unknown[];
  consent: unknown[];
  devicesSignedIn: unknown[];
  emailsSent: unknown[];
  emailLinksRequested: unknown[];
  chat: unknown[];
};

export async function buildAccountExport(userId: number, now = Date.now()): Promise<AccountExport> {
  const [account] = await db
    .select({
      name: users.name,
      email: users.email,
      emailVerifiedAt: users.emailVerifiedAt,
      phone: users.phone,
      city: users.city,
      accountType: users.accountType,
      role: users.role,
      marketingOptIn: users.marketingOptIn,
      twoStepSignInSince: users.totpEnabledAt,
      notes: users.notes,
      createdAt: users.createdAt,
      lastLoginAt: users.lastLoginAt,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  const email = (account?.email ?? "").toLowerCase();
  const verified = Boolean(account?.emailVerifiedAt);
  const guestWhere = and(isNull(orders.userId), eq(sql`lower(${orders.email})`, email));

  const [addressRows, vehicleRows, ownOrders, guestCount, appointmentRows, storageRows, redemptionRows, consentRows, sessionRows, outboxRows, tokenRows, conversationRows] =
    await Promise.all([
      db.select().from(addresses).where(eq(addresses.userId, userId)).orderBy(asc(addresses.id)),
      db.select().from(vehicles).where(eq(vehicles.userId, userId)).orderBy(asc(vehicles.id)),
      db.select().from(orders).where(eq(orders.userId, userId)).orderBy(asc(orders.placedAt)),
      db.select({ count: sql<number>`count(*)::int` }).from(orders).where(guestWhere),
      db
        .select({
          reference: appointments.reference,
          type: appointments.type,
          status: appointments.status,
          startsAt: appointments.startsAt,
          endsAt: appointments.endsAt,
          customerNote: appointments.customerNote,
          techNote: appointments.techNote,
        })
        .from(appointments)
        .where(eq(appointments.userId, userId))
        .orderBy(asc(appointments.startsAt)),
      db.select().from(storageContracts).where(eq(storageContracts.userId, userId)).orderBy(asc(storageContracts.startsAt)),
      db
        .select({
          code: promotionRedemptions.code,
          amountCents: promotionRedemptions.amountCents,
          redeemedAt: promotionRedemptions.redeemedAt,
          orderId: promotionRedemptions.orderId,
        })
        .from(promotionRedemptions)
        .where(eq(promotionRedemptions.userId, userId)),
      db
        .select({
          kind: consentEvents.kind,
          action: consentEvents.action,
          source: consentEvents.source,
          wording: consentEvents.wording,
          email: consentEvents.email,
          ip: consentEvents.ip,
          occurredAt: consentEvents.occurredAt,
        })
        .from(consentEvents)
        /* Rows recorded against the address with no account behind them (an
           unsubscribe link used before signing up) are this person's only
           once the account has proved the address — the guest-order rule. */
        .where(
          verified && email
            ? or(eq(consentEvents.userId, userId), and(isNull(consentEvents.userId), eq(sql`lower(${consentEvents.email})`, email)))
            : eq(consentEvents.userId, userId),
        )
        .orderBy(asc(consentEvents.occurredAt), asc(consentEvents.id)),
      db
        .select({
          userAgent: sessions.userAgent,
          ip: sessions.ip,
          signedInAt: sessions.createdAt,
          expiresAt: sessions.expiresAt,
        })
        .from(sessions)
        .where(and(eq(sessions.userId, userId), sql`${sessions.expiresAt} > ${now}`))
        .orderBy(asc(sessions.createdAt)),
      email
        ? db
            .select({
              kind: emailOutbox.kind,
              subject: emailOutbox.subject,
              status: emailOutbox.status,
              queuedAt: emailOutbox.createdAt,
              sentAt: emailOutbox.sentAt,
            })
            .from(emailOutbox)
            .where(eq(sql`lower(${emailOutbox.toAddress})`, email))
            .orderBy(asc(emailOutbox.createdAt))
        : Promise.resolve([]),
      db
        .select({
          purpose: authTokens.purpose,
          requestedAt: authTokens.createdAt,
          requestedIp: authTokens.requestedIp,
          expiresAt: authTokens.expiresAt,
          usedAt: authTokens.usedAt,
        })
        .from(authTokens)
        .where(eq(authTokens.userId, userId))
        .orderBy(asc(authTokens.createdAt)),
      db
        .select({ id: chatConversations.id, startedAt: chatConversations.startedAt, provider: chatConversations.provider })
        .from(chatConversations)
        .where(eq(chatConversations.userId, userId))
        .orderBy(asc(chatConversations.startedAt)),
    ]);

  const guestOrders = verified && email ? await db.select().from(orders).where(guestWhere).orderBy(asc(orders.placedAt)) : [];
  const orderRows = [...ownOrders, ...guestOrders];
  const orderIds = orderRows.map((order) => order.id);

  const [lineRows, discountRows] =
    orderIds.length > 0
      ? await Promise.all([
          db.select().from(orderLines).where(inArray(orderLines.orderId, orderIds)).orderBy(asc(orderLines.id)),
          db.select().from(orderDiscounts).where(inArray(orderDiscounts.orderId, orderIds)).orderBy(asc(orderDiscounts.id)),
        ])
      : [[], []];

  const conversationIds = conversationRows.map((row) => row.id);
  const messageRows =
    conversationIds.length > 0
      ? await db
          .select({
            conversationId: chatMessages.conversationId,
            role: chatMessages.role,
            content: chatMessages.content,
            at: chatMessages.createdAt,
          })
          .from(chatMessages)
          .where(inArray(chatMessages.conversationId, conversationIds))
          .orderBy(asc(chatMessages.id))
      : [];

  const referenceById = new Map(orderRows.map((order) => [order.id, order.reference]));

  return {
    generatedAt: new Date(now).toISOString(),
    about:
      "Everything the shop's website holds about you. Money is in cents (CAD). Times are UTC. " +
      "Passwords, session tokens and emailed links are stored only as one-way hashes and are not included. " +
      "Email bodies are not included; each email is listed by subject, status and date. " +
      "The shop's internal notes on guest orders are not included; ask the shop for them.",
    account: account
      ? {
          name: account.name,
          email: account.email,
          emailConfirmedAt: asDate(account.emailVerifiedAt),
          phone: account.phone,
          city: account.city,
          accountType: account.accountType,
          role: account.role,
          marketingOptIn: account.marketingOptIn,
          twoStepSignInSince: asDate(account.twoStepSignInSince),
          shopNotesAboutYou: account.notes,
          createdAt: asDate(account.createdAt),
          lastSignInAt: asDate(account.lastLoginAt),
        }
      : {},
    addresses: addressRows.map(withoutIds).map((rest) => ({
      ...rest,
      createdAt: asDate(rest.createdAt),
      updatedAt: asDate(rest.updatedAt),
    })),
    vehicles: vehicleRows.map(withoutIds).map((rest) => ({
      ...rest,
      createdAt: asDate(rest.createdAt),
      updatedAt: asDate(rest.updatedAt),
    })),
    orders: orderRows.map((order) => ({
      reference: order.reference,
      placedAs: order.userId === null ? "guest" : "account",
      status: order.status,
      paymentStatus: order.paymentStatus,
      fulfilment: order.fulfilment,
      contact: { name: order.name, email: order.email, phone: order.phone },
      yourNotes: order.notes,
      shopNote: order.userId === null ? null : order.staffNote,
      paymentMethod: order.paymentMethod,
      cardLast4: order.paymentLast4,
      subtotalCents: order.subtotalCents,
      discountTotalCents: order.discountTotalCents,
      ecoFeeCents: order.ecoFeeCents,
      installationCents: order.installationCents,
      taxCents: order.taxCents,
      totalCents: order.totalCents,
      refundedCents: order.refundedCents,
      termsVersion: order.termsVersion,
      termsAcceptedAt: asDate(order.termsAcceptedAt),
      placedAt: asDate(order.placedAt),
      paidAt: asDate(order.paidAt),
      fulfilledAt: asDate(order.fulfilledAt),
      cancelledAt: asDate(order.cancelledAt),
      lines: lineRows
        .filter((line) => line.orderId === order.id)
        .map((line) => ({
          sku: line.sku,
          name: line.name,
          kind: line.kind,
          sizeCode: line.sizeCode,
          loadIndex: line.loadIndex,
          speedRating: line.speedRating,
          qty: line.qty,
          unitPriceCents: line.unitPriceCents,
          lineDiscountCents: line.lineDiscountCents,
          lineTotalCents: line.lineTotalCents,
        })),
      discounts: discountRows
        .filter((discount) => discount.orderId === order.id)
        .map((discount) => ({ label: discount.label, code: discount.code, amountCents: discount.amountCents })),
    })),
    guestOrdersUnderThisEmail: { included: verified, count: guestCount[0]?.count ?? 0 },
    appointments: appointmentRows.map((row) => ({
      ...row,
      startsAt: asDate(row.startsAt),
      endsAt: asDate(row.endsAt),
    })),
    storage: storageRows.map(withoutIds).map((rest) => ({
      ...rest,
      startsAt: asDate(rest.startsAt),
      endsAt: asDate(rest.endsAt),
      reminderSentAt: asDate(rest.reminderSentAt),
      createdAt: asDate(rest.createdAt),
      updatedAt: asDate(rest.updatedAt),
    })),
    promotionsUsed: redemptionRows.map((row) => ({
      code: row.code,
      amountCents: row.amountCents,
      redeemedAt: asDate(row.redeemedAt),
      order: row.orderId === null ? null : (referenceById.get(row.orderId) ?? null),
    })),
    consent: consentRows.map((row) => ({ ...row, occurredAt: asDate(row.occurredAt) })),
    devicesSignedIn: sessionRows.map((row) => ({
      ...row,
      signedInAt: asDate(row.signedInAt),
      expiresAt: asDate(row.expiresAt),
    })),
    emailsSent: outboxRows.map((row) => ({ ...row, queuedAt: asDate(row.queuedAt), sentAt: asDate(row.sentAt) })),
    emailLinksRequested: tokenRows.map((row) => ({
      ...row,
      requestedAt: asDate(row.requestedAt),
      expiresAt: asDate(row.expiresAt),
      usedAt: asDate(row.usedAt),
    })),
    chat: conversationRows.map((conversation) => ({
      startedAt: asDate(conversation.startedAt),
      answeredBy: conversation.provider,
      messages: messageRows
        .filter((message) => message.conversationId === conversation.id)
        .map((message) => ({ role: message.role, content: message.content, at: asDate(message.at) })),
    })),
  };
}
