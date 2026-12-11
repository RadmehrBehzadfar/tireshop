/**
 * The customer's own account: closing it, exporting it, and the vehicle and
 * address forms (src/lib/account/*, src/lib/auth/account-actions.ts).
 *
 * P-011  closure is one transaction that ends every session
 * P-022  closure erases the person everywhere the website holds them, and
 *        keeps the financial record
 * P-063  the export includes everything, bearer secrets excepted
 * P-012  the garage actions load and work
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import "../../../test/setup.mjs";
import {
  CART_COOKIE,
  createUser,
  outcome,
  runAs,
  seedAddress,
  seedAppointment,
  seedOrder,
  seedProduct,
  seedStorageContract,
  seedVehicle,
  SESSION_COOKIE,
  setupTestDatabase,
  signInAs,
  snapshotTables,
  withEnv,
} from "../../../test/index.mjs";
import { EMPTY, fakeMail, form } from "../../auth/__tests__/helpers.mjs";

setupTestDatabase();

process.env.SHOP_NOTIFY_EMAIL = "shop-alerts@example.test";

const { and, eq, isNull, sql } = await import("drizzle-orm");
const schema = await import("@/db");
const {
  db,
  addresses,
  appointments,
  auditLog,
  authTokens,
  chatConversations,
  chatMessages,
  consentEvents,
  emailOutbox,
  inventoryMovements,
  kaissaOrders,
  orderLines,
  orders,
  refunds,
  sessions,
  storageContracts,
  users,
  vehicles,
} = schema;
const { closeAccountAction } = await import("@/lib/auth/account-actions");
const { buildAccountExport } = await import("@/lib/account/export");
const {
  recordConsent,
  mayContact,
  erasedAddressKey,
  ERASURE_SUPPRESSION_WORDING,
  MARKETING_CONSENT_WORDING_V1,
  SERVICE_REMINDER_WORDING_V1,
  UNSUBSCRIBE_WORDING,
} = await import("@/lib/compliance/consent");
const { issueAuthToken } = await import("@/lib/auth/tokens");
const { queueEmail } = await import("@/lib/email/outbox");
const { getSession } = await import("@/lib/auth/session");
const garage = await import("@/lib/account/garage-actions");

const NAME = "Imogen Castellanos-Wright";
const EMAIL = "imogen.cw@example.test";
const PHONE = "905-555-0177";

/** A customer with something in every table closure has to reach, the shop's own records about them included. */
async function aLivedInAccount() {
  const customer = await createUser({ name: NAME, email: EMAIL, phone: PHONE, city: "Markham", notes: "Prefers mornings", emailVerifiedAt: Date.now() });
  await recordConsent({
    userId: customer.id,
    email: EMAIL,
    kind: "marketing_email",
    action: "granted",
    source: "register",
    wording: MARKETING_CONSENT_WORDING_V1,
    ip: "198.51.100.77",
    userAgent: "Firefox",
  });
  await seedAddress({ userId: customer.id });
  const vehicle = await seedVehicle({ userId: customer.id, isDefault: true });
  const order = await seedOrder({
    userId: customer.id,
    name: NAME,
    email: EMAIL,
    phone: PHONE,
    notes: `Call ${PHONE} first`,
    staffNote: `Rang ${PHONE}; ${NAME} will pay cash. Imogen wants the old set back.`,
    status: "fulfilled",
    vehicleId: vehicle.id,
    lines: [{ sku: "T-1", name: "Winter set", qty: 4, unitPriceCents: 20000 }],
  });
  const guestOrder = await seedOrder({ userId: null, name: NAME, email: EMAIL.toUpperCase(), phone: PHONE, status: "fulfilled" });
  const appointment = await seedAppointment({
    userId: customer.id,
    orderId: order.id,
    status: "completed",
    customerNote: `It's the ${NAME} car`,
    techNote: `Castellanos-Wright asked for a torque check; reach her on 905 555 0177 or ${EMAIL.toUpperCase()}`,
    startsAt: Date.now() - 86_400_000 * 30,
  });
  await seedStorageContract({ userId: customer.id, orderId: order.id, status: "completed", notes: `Set labelled ${NAME}` });
  const [conversation] = await db
    .insert(chatConversations)
    .values({ token: "conv-token-123456", userId: customer.id, provider: "scripted", startedAt: Date.now(), lastMessageAt: Date.now() })
    .returning();
  await db.insert(chatMessages).values({ conversationId: conversation.id, role: "user", content: `I am ${NAME}, call ${PHONE}` });
  await issueAuthToken({ userId: customer.id, purpose: "password_reset", ip: "198.51.100.78" });
  await queueEmail({ kind: "order_confirmation", to: EMAIL, subject: "Your order", text: `Hello ${NAME}` });
  await db.insert(kaissaOrders).values({
    orderId: order.id,
    externalOrderId: `web-${order.reference}`,
    requestBody: JSON.stringify({ customer: { name: NAME, email: EMAIL, phone: PHONE } }),
    state: "sent",
    kaissaOrderNumber: "OC-WEB-77",
    lastUserMessage: `Thanks ${NAME}, we have your order`,
  });

  // What the shop is sent ABOUT the customer (kaissa/notify.ts orderBlock): to the shop, not to them.
  await queueEmail({
    kind: "appointment_request",
    to: "shop@example.test",
    subject: `Install time requested by ${NAME} for ${order.reference}`,
    text: `Customer  ${NAME}\nEmail  ${EMAIL}\nPhone  ${PHONE}\nNote  Call ${PHONE} first`,
    orderId: order.id,
    dedupeKey: `test:appointment_request:${order.id}`,
  });
  // One that carries only the appointment's reference, still waiting to go: cancelled as well as emptied.
  await queueEmail({
    kind: "order_exception",
    to: "shop@example.test",
    subject: `Appointment ${appointment.reference} needs a call`,
    text: `Ring ${NAME} on ${PHONE}`,
    relatedRef: appointment.reference,
    dedupeKey: `test:order_exception:${appointment.id}`,
  });

  // The change log and the money and stock records, written by staff, quoting the customer.
  await db.insert(auditLog).values([
    { userId: null, actorEmail: "staff@example.test", actorRole: "staff", action: "order.note", entity: "order", entityId: order.id,
      summary: `Noted on ${order.reference}: ${NAME} called`, before: JSON.stringify({ staffNote: null }), after: JSON.stringify({ staffNote: `Rang ${PHONE}` }),
      ip: "192.0.2.9", occurredAt: Date.now() },
    { userId: customer.id, actorEmail: EMAIL, actorRole: "customer", action: "order.cancel_request", entity: "order", entityId: order.id,
      summary: `Cancellation asked for ${order.reference}`, ip: "198.51.100.79", occurredAt: Date.now() },
  ]);
  await db.insert(refunds).values({ orderId: order.id, amountCents: 1000, method: "in_store", reason: `Goodwill for ${NAME}` });
  const product = await seedProduct();
  await db.insert(inventoryMovements).values({
    productId: product.id, sku: product.sku, delta: -4, reason: "sale", balanceAfter: 4, orderId: order.id,
    reference: order.reference, note: `Picked up by ${NAME.split(" ")[0]}`, occurredAt: Date.now(),
  });
  return { customer, order, guestOrder, vehicle, appointment };
}

test("closing an account: one redirect, zero sessions, the person gone from every table, the sales record kept", async () => {
  const sent = await fakeMail();
  const { customer, order, guestOrder } = await aLivedInAccount();
  const laptop = await signInAs(customer);
  const browser = await signInAs(customer);
  browser.setCookie(CART_COOKIE, "cart-of-this-customer");

  const result = await runAs(browser, () =>
    outcome(() => closeAccountAction(EMPTY, form({ password: customer.password, confirm: "CLOSE" }))),
  );
  assert.equal(result.redirect, "/?closed=1");

  // Sessions: all gone, both cookies cleared, the old cookie resolves nothing.
  assert.equal((await db.select().from(sessions).where(eq(sessions.userId, customer.id))).length, 0);
  assert.equal(browser.cookie(SESSION_COOKIE), null);
  assert.equal(browser.cookie(CART_COOKIE), null);
  assert.equal(await runAs(laptop, () => getSession()), null);

  // The one closing notice went to the address the account HAD.
  const closing = sent.filter((email) => email.kind === "account_closed");
  assert.equal(closing.length, 1);
  assert.equal(closing[0].to, EMAIL);
  assert.match(closing[0].text, /six years/);

  // Nothing left anywhere in the database names or reaches them.
  const everything = JSON.stringify(await snapshotTables());
  for (const needle of [
    NAME, EMAIL, EMAIL.toUpperCase(), PHONE, "905 555 0177", "Imogen", "Castellanos", "Wright",
    "Prefers mornings", "198.51.100.77", "198.51.100.78", "198.51.100.79",
  ]) {
    assert.ok(!everything.includes(needle), `"${needle}" is still in the database`);
  }

  const [row] = await db.select().from(users).where(eq(users.id, customer.id));
  assert.equal(row.name, "Closed account");
  // Sixteen random characters: nothing in the tombstone is derived from the user id or the old address.
  assert.match(row.email, /^closed-[a-z0-9x]{16}@account\.invalid$/);
  assert.notEqual(row.email, `closed-${customer.id}@account.invalid`);
  assert.notEqual(row.deletedAt, null);
  assert.equal(row.marketingOptIn, false);

  // The sale is kept, without the person.
  const [kept] = await db.select().from(orders).where(eq(orders.id, order.id));
  assert.equal(kept.totalCents, order.row.totalCents);
  assert.equal(kept.reference, order.reference);
  assert.equal(kept.name, "Closed account");
  assert.equal(kept.phone, null);
  assert.equal(kept.notes, null);
  assert.notEqual(kept.personalDataErasedAt, null);
  assert.equal((await db.select().from(orderLines).where(eq(orderLines.orderId, order.id))).length, 1);
  const [guest] = await db.select().from(orders).where(eq(orders.id, guestOrder.id));
  assert.notEqual(guest.personalDataErasedAt, null, "a guest order under the PROVEN address is included");

  // Everything else that held them.
  assert.equal((await db.select().from(addresses).where(eq(addresses.userId, customer.id))).length, 0);
  assert.equal((await db.select().from(vehicles).where(eq(vehicles.userId, customer.id))).length, 0);
  assert.equal((await db.select().from(chatConversations)).length, 0);
  assert.equal((await db.select().from(chatMessages)).length, 0);
  assert.equal((await db.select().from(authTokens)).length, 0);
  const [appointment] = await db.select().from(appointments);
  assert.equal(appointment.customerNote, null);
  const consent = await db.select().from(consentEvents).where(eq(consentEvents.userId, customer.id)).orderBy(consentEvents.id);
  assert.deepEqual(consent.map((event) => event.action), ["granted", "withdrawn"], "the record of consent survives, anonymised");

  const [audit] = await db.select().from(auditLog).where(eq(auditLog.action, "account.closed"));
  assert.equal(audit.entityId, customer.id);

  // Kaissa keeps its own copy: the shop is told which orders to clean by hand, without naming the customer.
  const task = (await db.select().from(emailOutbox)).find((email) => email.kind === "integration_alert");
  assert.equal(task.toAddress, "shop-alerts@example.test");
  assert.match(task.bodyText, /OC-WEB-77/);

  // The shop's own records stay, minus the identifiers (P-022, second pass).
  assert.equal(kept.staffNote, "Rang [removed]; [removed] will pay cash. [removed] wants the old set back.");
  assert.equal(appointment.techNote, "[removed] asked for a torque check; reach her on [removed] or [removed]");
  const [storage] = await db.select().from(storageContracts).where(eq(storageContracts.orderId, order.id));
  assert.equal(storage.notes, "Set labelled [removed]");
  const [refund] = await db.select().from(refunds).where(eq(refunds.orderId, order.id));
  assert.equal(refund.reason, "Goodwill for [removed]");
  assert.equal(refund.amountCents, 1000, "the money is kept");
  const [movement] = await db.select().from(inventoryMovements).where(eq(inventoryMovements.orderId, order.id));
  assert.equal(movement.note, "Picked up by [removed]");

  const [kaissa] = await db.select().from(kaissaOrders).where(eq(kaissaOrders.orderId, order.id));
  assert.deepEqual(JSON.parse(kaissa.requestBody), { erased: "the customer closed their account" });
  assert.equal(kaissa.lastUserMessage, "Thanks [removed], we have your order");
  assert.equal(kaissa.kaissaOrderNumber, "OC-WEB-77");

  const shopMail = await db.select().from(emailOutbox).where(eq(emailOutbox.toAddress, "shop@example.test")).orderBy(emailOutbox.id);
  assert.equal(shopMail.length, 2);
  for (const row of shopMail) assert.match(row.bodyText, /removed/);
  assert.equal(shopMail[0].subject, `Install time requested by [removed] for ${order.reference}`);
  assert.equal(shopMail[1].status, "dead", "not sent after the closure");

  const noted = (await db.select().from(auditLog).where(eq(auditLog.action, "order.note")))[0];
  assert.equal(noted.summary, `Noted on ${order.reference}: [removed] called`);
  assert.equal(noted.ip, "192.0.2.9", "a staff member's own IP is the staff member's");
  const byThem = (await db.select().from(auditLog).where(eq(auditLog.action, "order.cancel_request")))[0];
  assert.equal(byThem.ip, null);
  assert.equal(byThem.actorEmail, null);
});

test("closure is refused while tires are in storage, and while an order is in progress; nothing changes", async () => {
  const customer = await createUser();
  const browser = await signInAs(customer);
  await seedStorageContract({ userId: customer.id });
  const before = await snapshotTables(["users", "orders", "sessions", "addresses", "vehicles"]);
  const stored = await runAs(browser, () => closeAccountAction(EMPTY, form({ password: customer.password, confirm: "CLOSE" })));
  assert.match(stored.formError, /holding a set of your tires/);
  assert.deepEqual(await snapshotTables(["users", "orders", "sessions", "addresses", "vehicles"]), before);

  const other = await createUser();
  const otherBrowser = await signInAs(other);
  const open = await seedOrder({ userId: other.id, status: "scheduled" });
  const inProgress = await runAs(otherBrowser, () => closeAccountAction(EMPTY, form({ password: other.password, confirm: "CLOSE" })));
  assert.match(inProgress.formError, new RegExp(`Order ${open.reference} is still in progress`));
  assert.equal((await runAs(otherBrowser, () => getSession()))?.id, other.id);
});

test("an upcoming appointment blocks closure, re-checked inside the closing transaction too", async () => {
  const { closeAccount } = await import("@/lib/account/closure");
  const customer = await createUser();
  const browser = await signInAs(customer);
  await seedAppointment({ userId: customer.id, status: "booked", startsAt: Date.now() + 86_400_000 });

  const refused = await runAs(browser, () => closeAccountAction(EMPTY, form({ password: customer.password, confirm: "CLOSE" })));
  assert.match(refused.formError, /appointment is still in progress/);
  // The action's check can be minutes old by the time the lock is taken; the transaction checks again.
  const inside = await closeAccount(customer.id);
  assert.equal(inside.ok, false);
  assert.equal(inside.reason, "blocked");
  assert.equal(inside.blockers.upcomingAppointments, 1);
  const [row] = await db.select().from(users).where(eq(users.id, customer.id));
  assert.equal(row.deletedAt, null);
});

test("an open GUEST order under the confirmed address blocks closure too, and keeps its details", async () => {
  await fakeMail();
  const customer = await createUser({ email: "gus@example.test", name: "Gus Guest", emailVerifiedAt: Date.now() });
  const open = await seedOrder({ userId: null, email: "gus@example.test", name: "Gus Guest", phone: "416-555-0101", status: "scheduled" });
  const browser = await signInAs(customer);
  const refused = await runAs(browser, () => outcome(() => closeAccountAction(EMPTY, form({ password: customer.password, confirm: "CLOSE" }))));
  assert.equal(refused.redirect, null);
  assert.match(refused.value.formError, new RegExp(`Order ${open.reference} is still in progress`));
  const [row] = await db.select().from(orders).where(eq(orders.id, open.id));
  assert.equal(row.phone, "416-555-0101");
  assert.equal(row.personalDataErasedAt, null);
  assert.equal((await db.select().from(users).where(eq(users.id, customer.id)))[0].deletedAt, null);
});

test("a Kaissa order still being sent blocks closure: its saved body is what a retry resends", async () => {
  const customer = await createUser({ emailVerifiedAt: Date.now() });
  const order = await seedOrder({ userId: customer.id, status: "fulfilled" });
  await db.insert(kaissaOrders).values({ orderId: order.id, externalOrderId: `web-${order.reference}`, requestBody: "{}", state: "pending" });
  const browser = await signInAs(customer);
  const refused = await runAs(browser, () => closeAccountAction(EMPTY, form({ password: customer.password, confirm: "CLOSE" })));
  assert.match(refused.formError, new RegExp(`Order ${order.reference} is still in progress`));
});

test("identifierPattern: whole words, any phone separators, regex characters escaped", async () => {
  const { identifierPattern } = await import("@/lib/account/closure");
  const pattern = identifierPattern({ names: ["Pat O'Neil (Jr.)"], emails: ["p.o+x@example.test"], phones: ["+1 (416) 555-0101"] });
  const cut = async (text) => (await db.execute(sql`select regexp_replace(${text}, ${pattern}, '[removed]', 'gi') as out`)).rows[0].out;
  assert.equal(await cut("Pat patched the tire"), "[removed] patched the tire");
  assert.equal(await cut("mail P.O+X@EXAMPLE.TEST now"), "mail [removed] now");
  assert.equal(await cut("call 416.555.0101 or 5550101"), "call [removed] or [removed]");
  assert.equal(await cut("Mrs O'Neil called"), "Mrs [removed] called");
  // The brackets and dot in "(Jr.)" are escaped, not read as regex syntax: nothing else is eaten.
  assert.equal(await cut("Jr fitted it (Jrx)"), "[removed] fitted it (Jrx)");
  assert.equal(identifierPattern({ names: [""], emails: [], phones: ["12"] }), null);
});

test("an owner or staff login cannot be closed from the customer form", async () => {
  const { closeAccount } = await import("@/lib/account/closure");
  const owner = await createUser({ role: "owner", totpEnabledAt: Date.now() });
  const browser = await signInAs(owner);
  const refused = await runAs(browser, () => closeAccountAction(EMPTY, form({ password: owner.password, confirm: "CLOSE" })));
  assert.match(refused.formError, /not closed from here/);
  assert.deepEqual(await closeAccount(owner.id), { ok: false, reason: "blocked" });
  const [row] = await db.select().from(users).where(eq(users.id, owner.id));
  assert.equal(row.deletedAt, null);
  assert.equal(row.email, owner.email);
});

test("closure needs the password and the typed word", async () => {
  const customer = await createUser();
  const browser = await signInAs(customer);
  const wrong = await runAs(browser, () => closeAccountAction(EMPTY, form({ password: "nope", confirm: "CLOSE" })));
  assert.ok(wrong.fieldErrors.password);
  const lower = await runAs(browser, () => closeAccountAction(EMPTY, form({ password: customer.password, confirm: "close" })));
  assert.ok(lower.fieldErrors.confirm);
  const [row] = await db.select().from(users).where(eq(users.id, customer.id));
  assert.equal(row.deletedAt, null);
});

test("a guest order under an UNPROVEN address is not erased with the account", async () => {
  await fakeMail();
  const customer = await createUser({ email: "unproven@example.test" });
  const stranger = await seedOrder({ userId: null, email: "unproven@example.test", status: "fulfilled" });
  const browser = await signInAs(customer);
  await runAs(browser, () => outcome(() => closeAccountAction(EMPTY, form({ password: customer.password, confirm: "CLOSE" }))));
  const [row] = await db.select().from(orders).where(eq(orders.id, stranger.id));
  assert.equal(row.personalDataErasedAt, null);
});

/* ── consent outlives the address (P-062, COMP's review finding 2) ── */

const LINK_KEY = { APP_ENCRYPTION_KEY: "cd".repeat(32) };

/** An unsubscribe made from an email link before the account existed: no user id, the address, an IP. */
async function guestUnsubscribe(email, ip) {
  await recordConsent({
    userId: null,
    email,
    kind: "service_reminders",
    action: "withdrawn",
    source: "unsubscribe_link",
    wording: UNSUBSCRIBE_WORDING.service_reminders,
    ip,
    userAgent: "Mail client",
  });
}

test("closure keeps the address's reminder opt-out as a keyed suppression, and anonymises guest consent rows under a PROVED address", () =>
  withEnv(LINK_KEY, async () => {
    await fakeMail();
    const customer = await createUser({ email: "quinn@example.test", name: "Quinn Proven", emailVerifiedAt: Date.now(), marketingOptIn: true });
    await guestUnsubscribe("QUINN@example.test", "198.51.100.90");
    await recordConsent({ userId: customer.id, email: customer.email, kind: "service_reminders", action: "granted", source: "account", wording: SERVICE_REMINDER_WORDING_V1 });
    assert.equal(await mayContact("quinn@example.test", "service_reminders"), true, "the newer grant wins while the account is open");

    const browser = await signInAs(customer);
    const result = await runAs(browser, () => outcome(() => closeAccountAction(EMPTY, form({ password: customer.password, confirm: "CLOSE" }))));
    assert.equal(result.redirect, "/?closed=1");

    // Without the suppression the address would read "never asked", which for an opt-out purpose means "send".
    assert.equal(await mayContact("quinn@example.test", "service_reminders"), false, "the opt-out outlives the address");
    assert.equal(await mayContact("quinn@example.test", "marketing_email"), false);

    const rows = await db.select().from(consentEvents).orderBy(consentEvents.id);
    const text = JSON.stringify(rows);
    assert.ok(!/quinn@example\.test/i.test(text) && !text.includes("198.51.100.90") && !text.includes("Mail client"), "nothing names or locates them");
    const guestRow = rows.find((row) => row.source === "unsubscribe_link");
    assert.equal(guestRow.userId, null);
    assert.match(guestRow.email, /^closed-[a-z0-9x]{16}@account\.invalid$/, "re-keyed to the account's tombstone");
    const suppressions = rows.filter((row) => row.wording === ERASURE_SUPPRESSION_WORDING);
    assert.equal(suppressions.length, 1);
    assert.equal(suppressions[0].email, erasedAddressKey("quinn@example.test"));
    assert.equal(suppressions[0].userId, null);
  }));

test("an UNPROVED address: a guest's consent rows under it are not the account's to erase; closure without the key still closes", async () => {
  // No APP_ENCRYPTION_KEY here: the suppression cannot be written, and the closure must not be held up for it.
  const customer = await createUser({ email: "maybe-theirs@example.test" });
  await guestUnsubscribe("maybe-theirs@example.test", "198.51.100.91");
  const { closeAccount } = await import("@/lib/account/closure");
  assert.equal((await closeAccount(customer.id)).ok, true);

  const [guestRow] = await db.select().from(consentEvents).where(isNull(consentEvents.userId));
  assert.equal(guestRow.email, "maybe-theirs@example.test", "the mailbox owner's own unsubscribe stays theirs");
  assert.equal(guestRow.ip, "198.51.100.91");
  assert.equal(await mayContact("maybe-theirs@example.test", "service_reminders"), false, "and it still stops the reminder");
  assert.equal((await db.select().from(users).where(eq(users.id, customer.id)))[0].deletedAt !== null, true);
});

test("the export's consent history includes guest rows under the address only once the account has proved it", async () => {
  const proved = await createUser({ email: "proved@example.test", emailVerifiedAt: Date.now() });
  const unproved = await createUser({ email: "unproved-consent@example.test" });
  await guestUnsubscribe("Proved@example.test", "198.51.100.92");
  await guestUnsubscribe("unproved-consent@example.test", "198.51.100.93");

  const mine = await buildAccountExport(proved.id);
  assert.equal(mine.consent.length, 1);
  assert.equal(mine.consent[0].source, "unsubscribe_link");
  assert.equal((await buildAccountExport(unproved.id)).consent.length, 0, "a stranger's unsubscribe is not shown to whoever registered the address");
});

/* ────────────────────────────────────────────────────────────────────────────
   Export (P-063)
   ──────────────────────────────────────────────────────────────────────────*/

test("the export holds everything about the person and no bearer secret", async () => {
  const { customer } = await aLivedInAccount();
  const browser = await signInAs(customer);
  const data = await runAs(browser, () => buildAccountExport(customer.id));

  assert.equal(data.account.email, EMAIL);
  assert.equal(data.account.shopNotesAboutYou, "Prefers mornings");
  assert.equal(data.addresses.length, 1);
  assert.equal(data.vehicles.length, 1);
  assert.equal(data.orders.length, 2, "own order plus the guest order under the confirmed address");
  assert.equal(data.orders[0].lines.length, 1);
  assert.equal(data.orders[0].contact.phone, PHONE);
  // PIPEDA access covers what staff wrote about the account's own orders...
  assert.match(data.orders[0].shopNote, /will pay cash/);
  // ...but not on a guest order: whoever came to the counter may not be the account holder.
  assert.equal(data.orders[1].placedAs, "guest");
  assert.equal(data.orders[1].shopNote, null);
  assert.equal(data.appointments.length, 1);
  assert.equal(data.consent.length, 1);
  assert.equal(data.devicesSignedIn.length, 1);
  assert.deepEqual(Object.keys(data.devicesSignedIn[0]).sort(), ["expiresAt", "ip", "signedInAt", "userAgent"]);
  assert.equal(data.emailsSent.length, 1);
  assert.equal(data.emailsSent[0].subject, "Your order");
  assert.equal(data.emailLinksRequested[0].requestedIp, "198.51.100.78");
  assert.equal(data.chat[0].messages[0].content, `I am ${NAME}, call ${PHONE}`);

  const text = JSON.stringify(data);
  const [sessionRow] = await db.select().from(sessions).where(eq(sessions.userId, customer.id));
  const [tokenRow] = await db.select().from(authTokens);
  assert.ok(!text.includes(sessionRow.tokenHash) && !text.includes(tokenRow.tokenHash), "no hashes");
  assert.ok(!text.includes("passwordHash") && !text.includes(customer.password));
});

test("an unconfirmed address: guest orders under it are counted, not shown", async () => {
  const customer = await createUser({ email: "maybe@example.test" });
  await seedOrder({ userId: null, email: "maybe@example.test" });
  const data = await buildAccountExport(customer.id);
  assert.equal(data.orders.length, 0);
  assert.deepEqual(data.guestOrdersUnderThisEmail, { included: false, count: 1 });
});

test("GET /account/data: the file for the signed-in customer, 404 for anyone else", async () => {
  const { GET } = await import("@/app/account/data/route");
  const customer = await createUser({ password: null });
  const response = await runAs(customer, () => GET(), { mode: "component" });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-disposition"), /attachment/);
  assert.equal(response.headers.get("cache-control"), "no-store, private");
  assert.equal((await runAs(null, () => GET())).status, 404);
});

/* ────────────────────────────────────────────────────────────────────────────
   Vehicles and addresses (P-012)
   ──────────────────────────────────────────────────────────────────────────*/

test("garage actions: edits are owner-scoped, deleting the default hands it on, one default always", async () => {
  const alice = await createUser({ password: null });
  const bob = await createUser({ password: null });
  const browser = await signInAs(alice);
  const bobsCar = await seedVehicle({ userId: bob.id });

  const vehicle = { year: "2019", make: "Mazda", model: "CX-5", trim: "", nickname: "", plate: "", sizeCode: "225/65r17" };
  const forged = await runAs(browser, () => garage.saveVehicleAction(EMPTY, form({ ...vehicle, vehicleId: String(bobsCar.id) })));
  assert.match(forged.formError, /not on your account/);

  assert.match((await runAs(browser, () => garage.saveVehicleAction(EMPTY, form(vehicle)))).notice, /Added/);
  assert.match((await runAs(browser, () => garage.saveVehicleAction(EMPTY, form({ ...vehicle, model: "CX-30" })))).notice, /Added/);
  const mine = await db.select().from(vehicles).where(eq(vehicles.userId, alice.id)).orderBy(vehicles.id);
  assert.deepEqual(mine.map((row) => row.isDefault), [true, false]);
  assert.equal(mine[0].sizeCode, "225/65R17");

  await runAs(browser, () => garage.deleteVehicleAction(form({ vehicleId: String(mine[0].id) })));
  const left = await db.select().from(vehicles).where(eq(vehicles.userId, alice.id));
  assert.deepEqual(left.map((row) => [row.id, row.isDefault]), [[mine[1].id, true]]);

  await runAs(browser, () => garage.deleteVehicleAction(form({ vehicleId: String(bobsCar.id) })));
  assert.equal((await db.select().from(vehicles).where(eq(vehicles.userId, bob.id))).length, 1, "Bob's car survives");

  const address = { label: "Home", line1: "12 Main St", line2: "", city: "Markham", province: "on", postalCode: "l3r8e1", phone: "" };
  await runAs(browser, () => garage.saveAddressAction(EMPTY, form(address)));
  await runAs(browser, () => garage.saveAddressAction(EMPTY, form({ ...address, label: "Work" })));
  const places = await db.select().from(addresses).where(eq(addresses.userId, alice.id)).orderBy(addresses.id);
  assert.equal(places[0].postalCode, "L3R 8E1");
  await runAs(browser, () => garage.setDefaultAddressAction(form({ addressId: String(places[1].id) })));
  const defaults = await db.select().from(addresses).where(and(eq(addresses.userId, alice.id), eq(addresses.isDefault, true)));
  assert.deepEqual(defaults.map((row) => row.id), [places[1].id]);
  await runAs(browser, () => garage.deleteAddressAction(form({ addressId: String(places[1].id) })));
  const [remaining] = await db.select().from(addresses).where(eq(addresses.userId, alice.id));
  assert.equal(remaining.isDefault, true);
});

test("a vehicle whose tires are in storage cannot be deleted", async () => {
  const customer = await createUser({ password: null });
  const car = await seedVehicle({ userId: customer.id, isDefault: true });
  await seedStorageContract({ userId: customer.id, vehicleId: car.id });
  await runAs(customer, () => garage.deleteVehicleAction(form({ vehicleId: String(car.id) })));
  assert.equal((await db.select().from(vehicles).where(eq(vehicles.id, car.id))).length, 1);
});
