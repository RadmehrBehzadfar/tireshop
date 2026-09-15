"use server";

/**
 * Every write the admin makes.
 *
 * Three things hold for all of them:
 *
 *  1. **The role is re-checked here.** Every export of a "use server" module is
 *     a live HTTP endpoint that anyone can POST to. Hiding a button changes
 *     nothing. So each action starts by calling `adminActor()` or
 *     `ownerActor()` — a customer session, or none, never gets past line one.
 *
 *  2. **State machines are enforced server-side.** The transition maps in
 *     `./status` are the whole set of legal moves. A request to jump an order
 *     from `pending` straight to `refunded` is rejected even though the UI
 *     would never offer it.
 *
 *  3. **Every change writes an audit line, in the same transaction as the
 *     change.** better-sqlite3 transactions are synchronous, so the callbacks
 *     below are sync and use `.run()` / `.get()` rather than `await`.
 */

import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import {
  appointments,
  coupons,
  db,
  inventoryMovements,
  orderLines,
  orders,
  products,
  promotionRules,
  promotions,
  storageContracts,
  type AppointmentStatus,
  type OrderStatus,
  type StorageStatus,
} from "@/db";
import { priceCart, type CartLineInput } from "@/lib/promotions/engine";

import { adminActor, ownerActor } from "./access";
import { recordAudit } from "./audit";
import { describeDraft, draftToRules } from "./describe";
import { formDataToValues, valuesToDraft } from "./promotion-form";
import { kaissaOrderFor } from "./queries";
import {
  APPOINTMENT_STATUS_LABELS,
  APPOINTMENT_TRANSITIONS,
  ORDER_STATUS_LABELS,
  ORDER_TRANSITIONS,
  STORAGE_STATUS_LABELS,
  STORAGE_TRANSITIONS,
} from "./status";
import { nowMs, parseDayEnd, parseDayStart } from "./time";
import type { ActionState, PromotionDraft, PromotionFormState, SimulatorResult } from "./types";

/* ────────────────────────────────────────────────────────────────────────────
   Helpers
   ──────────────────────────────────────────────────────────────────────────*/

function failure(error: string): ActionState {
  return { ok: false, message: null, error };
}

function success(message: string): ActionState {
  return { ok: true, message, error: null };
}

function readId(formData: FormData, key: string): number | null {
  const raw = formData.get(key);
  if (typeof raw !== "string") return null;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/* ════════════════════════════════════════════════════════════════════════════
   ORDERS
   ══════════════════════════════════════════════════════════════════════════*/

/**
 * Move an order along its state machine.
 *
 * Cancelling or refunding also puts the tires back on the shelf: a compensating
 * `return` movement per line, the running balance recomputed, and
 * `products.stock` updated in the same transaction. The ledger is the source of
 * truth and it is append-only — a cancelled sale is a second movement, never an
 * edited first one.
 */
export async function advanceOrderStatus(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const actor = await adminActor();

  const orderId = readId(formData, "orderId");
  const next = String(formData.get("status") ?? "") as OrderStatus;
  if (orderId == null) return failure("No order was named.");

  const order = db.select().from(orders).where(eq(orders.id, orderId)).get();
  if (!order) return failure("That order no longer exists.");

  // Kaissa owns the status of any order it holds (Kaissa spec section 1: "the
  // website cannot change an order's status"). The detail page hides the
  // buttons, but hiding a button is not enforcement — a replayed POST to this
  // action has to be refused here, before anything is written.
  const kaissa = kaissaOrderFor(orderId);
  if (kaissa != null) {
    return failure(
      `${order.reference} is a Kaissa order${
        kaissa.orderNumber == null ? "" : ` (${kaissa.orderNumber})`
      }. Its status is changed in Kaissa, not here.`,
    );
  }

  const current = order.status as OrderStatus;
  const allowed = ORDER_TRANSITIONS[current] ?? [];
  if (!allowed.includes(next)) {
    return failure(
      `An order that is ${ORDER_STATUS_LABELS[current].toLowerCase()} cannot move to ${
        ORDER_STATUS_LABELS[next]?.toLowerCase() ?? next
      }.`,
    );
  }

  const now = nowMs();
  const restocking = next === "cancelled" || next === "refunded";

  db.transaction((tx) => {
    const patch: Record<string, unknown> = { status: next, updatedAt: now };
    if (next === "paid" && order.paidAt == null) patch.paidAt = now;
    if (next === "fulfilled") patch.fulfilledAt = now;
    if (restocking) patch.cancelledAt = now;

    tx.update(orders).set(patch).where(eq(orders.id, orderId)).run();

    if (restocking) {
      const alreadyReturned = tx
        .select({ id: inventoryMovements.id })
        .from(inventoryMovements)
        .where(
          and(eq(inventoryMovements.orderId, orderId), eq(inventoryMovements.reason, "return")),
        )
        .get();

      if (!alreadyReturned) {
        const lines = tx
          .select()
          .from(orderLines)
          .where(eq(orderLines.orderId, orderId))
          .all();

        for (const line of lines) {
          if (line.kind !== "tire" || line.productId == null) continue;
          const product = tx
            .select({ stock: products.stock })
            .from(products)
            .where(eq(products.id, line.productId))
            .get();
          if (!product) continue;

          const balanceAfter = product.stock + line.qty;
          tx.insert(inventoryMovements)
            .values({
              productId: line.productId,
              sku: line.sku,
              delta: line.qty,
              reason: "return",
              balanceAfter,
              orderId,
              reference: order.reference,
              userId: actor.user.id,
              unitCostCents: line.unitCostCents,
              note: `Order ${next}`,
              occurredAt: now,
              createdAt: now,
              updatedAt: now,
            })
            .run();
          tx.update(products)
            .set({ stock: balanceAfter, updatedAt: now })
            .where(eq(products.id, line.productId))
            .run();
        }
      }
    }

    recordAudit(
      tx,
      actor,
      {
        action: "update",
        entity: "order",
        entityId: orderId,
        summary: `Marked ${order.reference} ${ORDER_STATUS_LABELS[next].toLowerCase()}`,
        before: { status: current },
        after: { status: next },
      },
      now,
    );
  });

  revalidatePath("/admin");
  revalidatePath("/admin/orders");
  revalidatePath(`/admin/orders/${orderId}`);

  return success(
    restocking
      ? `${order.reference} is ${ORDER_STATUS_LABELS[next].toLowerCase()}. Tires returned to stock.`
      : `${order.reference} is now ${ORDER_STATUS_LABELS[next].toLowerCase()}.`,
  );
}

/** The counter note on an order. Staff may write it; it is audited like anything else. */
export async function updateOrderNotes(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const actor = await adminActor();

  const orderId = readId(formData, "orderId");
  if (orderId == null) return failure("No order was named.");

  const note = String(formData.get("notes") ?? "").slice(0, 500).trim();
  const order = db.select().from(orders).where(eq(orders.id, orderId)).get();
  if (!order) return failure("That order no longer exists.");
  if ((order.notes ?? "") === note) return success("Nothing changed.");

  const now = nowMs();
  db.transaction((tx) => {
    tx.update(orders)
      .set({ notes: note === "" ? null : note, updatedAt: now })
      .where(eq(orders.id, orderId))
      .run();
    recordAudit(
      tx,
      actor,
      {
        action: "update",
        entity: "order",
        entityId: orderId,
        summary: `Updated the counter note on ${order.reference}`,
        before: { notes: order.notes },
        after: { notes: note === "" ? null : note },
      },
      now,
    );
  });

  revalidatePath(`/admin/orders/${orderId}`);
  return success("Note saved.");
}

/* ════════════════════════════════════════════════════════════════════════════
   SHOP FLOOR
   ══════════════════════════════════════════════════════════════════════════*/

export async function updateAppointmentStatus(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const actor = await adminActor();

  const appointmentId = readId(formData, "appointmentId");
  const next = String(formData.get("status") ?? "") as AppointmentStatus;
  if (appointmentId == null) return failure("No appointment was named.");

  const appointment = db
    .select()
    .from(appointments)
    .where(eq(appointments.id, appointmentId))
    .get();
  if (!appointment) return failure("That appointment no longer exists.");

  const current = appointment.status as AppointmentStatus;
  if (!(APPOINTMENT_TRANSITIONS[current] ?? []).includes(next)) {
    return failure(`${APPOINTMENT_STATUS_LABELS[current]} cannot move to that state.`);
  }

  const now = nowMs();
  db.transaction((tx) => {
    tx.update(appointments)
      .set({ status: next, updatedAt: now })
      .where(eq(appointments.id, appointmentId))
      .run();
    recordAudit(
      tx,
      actor,
      {
        action: "update",
        entity: "appointment",
        entityId: appointmentId,
        summary: `${appointment.reference} → ${APPOINTMENT_STATUS_LABELS[next].toLowerCase()}`,
        before: { status: current },
        after: { status: next },
      },
      now,
    );
  });

  revalidatePath("/admin");
  revalidatePath("/admin/appointments");
  return success(`${appointment.reference} is ${APPOINTMENT_STATUS_LABELS[next].toLowerCase()}.`);
}

export async function updateStorageStatus(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const actor = await adminActor();

  const contractId = readId(formData, "contractId");
  const next = String(formData.get("status") ?? "") as StorageStatus;
  if (contractId == null) return failure("No contract was named.");

  const contract = db
    .select()
    .from(storageContracts)
    .where(eq(storageContracts.id, contractId))
    .get();
  if (!contract) return failure("That contract no longer exists.");

  const current = contract.status as StorageStatus;
  if (!(STORAGE_TRANSITIONS[current] ?? []).includes(next)) {
    return failure(`${STORAGE_STATUS_LABELS[current]} cannot move to that state.`);
  }

  const now = nowMs();
  db.transaction((tx) => {
    tx.update(storageContracts)
      .set({ status: next, updatedAt: now })
      .where(eq(storageContracts.id, contractId))
      .run();
    recordAudit(
      tx,
      actor,
      {
        action: "update",
        entity: "storage_contract",
        entityId: contractId,
        summary: `Bay ${contract.bay} (${contract.reference}) → ${STORAGE_STATUS_LABELS[
          next
        ].toLowerCase()}`,
        before: { status: current },
        after: { status: next },
      },
      now,
    );
  });

  revalidatePath("/admin");
  revalidatePath("/admin/storage");
  return success(`${contract.reference} is ${STORAGE_STATUS_LABELS[next].toLowerCase()}.`);
}

/** Marks the swap reminder as sent, so the same customer is not chased twice. */
export async function markStorageReminderSent(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const actor = await adminActor();

  const contractId = readId(formData, "contractId");
  if (contractId == null) return failure("No contract was named.");

  const contract = db
    .select()
    .from(storageContracts)
    .where(eq(storageContracts.id, contractId))
    .get();
  if (!contract) return failure("That contract no longer exists.");

  const now = nowMs();
  db.transaction((tx) => {
    tx.update(storageContracts)
      .set({ reminderSentAt: now, updatedAt: now })
      .where(eq(storageContracts.id, contractId))
      .run();
    recordAudit(
      tx,
      actor,
      {
        action: "update",
        entity: "storage_contract",
        entityId: contractId,
        summary: `Logged a swap reminder for ${contract.reference}`,
        before: { reminderSentAt: contract.reminderSentAt },
        after: { reminderSentAt: now },
      },
      now,
    );
  });

  revalidatePath("/admin/storage");
  return success(`Reminder logged against ${contract.reference}.`);
}

/* ════════════════════════════════════════════════════════════════════════════
   PROMOTIONS — owner only
   ══════════════════════════════════════════════════════════════════════════*/

const CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{2,23}$/;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{2,59}$/;

function validateDraft(
  draft: PromotionDraft,
  promotionId: number | null,
): Record<string, string> {
  const errors: Record<string, string> = {};

  if (draft.name === "") errors.name = "Give it a name the counter will recognise.";
  if (!SLUG_PATTERN.test(draft.slug)) {
    errors.slug = "Lower case letters, digits and hyphens, three characters or more.";
  } else {
    const clash = db
      .select({ id: promotions.id })
      .from(promotions)
      .where(
        promotionId == null
          ? eq(promotions.slug, draft.slug)
          : and(eq(promotions.slug, draft.slug), ne(promotions.id, promotionId)),
      )
      .get();
    if (clash) errors.slug = "Another promotion already uses that slug.";
  }

  if (draft.priority < 0 || draft.priority > 9999) {
    errors.priority = "Priority runs 0 (first) to 9999 (last).";
  }

  if (draft.requiresCode) {
    if (!CODE_PATTERN.test(draft.couponCode)) {
      errors.couponCode = "Three to twenty-four characters: A–Z, 0–9, hyphen or underscore.";
    } else {
      const clash = db
        .select({ id: coupons.id, promotionId: coupons.promotionId })
        .from(coupons)
        .where(eq(coupons.code, draft.couponCode))
        .get();
      if (clash && clash.promotionId !== promotionId) {
        errors.couponCode = "That code already belongs to another promotion.";
      }
    }
  }

  if (draft.targetScope !== "order") {
    if (draft.targetValue === "") {
      errors.targetValue = "Choose what this applies to.";
    } else if (draft.targetScope === "kind") {
      if (draft.targetValue !== "tire" && draft.targetValue !== "service") {
        errors.targetValue = "Products are either tires or services.";
      }
    } else if (draft.targetScope === "category") {
      const found = db
        .select({ category: products.category })
        .from(products)
        .where(eq(products.category, draft.targetValue))
        .get();
      if (!found) errors.targetValue = "Nothing in the catalogue sits in that category.";
    } else if (draft.targetScope === "brand") {
      const found = db.get<{ slug: string }>(
        sql`select slug as slug from brands where slug = ${draft.targetValue}`,
      );
      if (!found) errors.targetValue = "No such brand.";
    } else if (draft.targetScope === "product") {
      const found = db
        .select({ sku: products.sku })
        .from(products)
        .where(eq(products.sku, draft.targetValue))
        .get();
      if (!found) errors.targetValue = "No such SKU.";
    }
  }

  switch (draft.type) {
    case "percent_off":
      if (draft.percentBps == null || draft.percentBps <= 0) {
        errors.percent = "A percentage above zero.";
      } else if (draft.percentBps > 10_000) {
        errors.percent = "More than 100% would pay the customer to shop here.";
      }
      break;
    case "amount_off":
      if (draft.amountCents == null || draft.amountCents <= 0) {
        errors.amountDollars = "An amount above zero.";
      }
      break;
    case "bogo":
      if (draft.buyQty == null || draft.buyQty < 1) errors.buyQty = "Buy at least one.";
      if (draft.getQty == null || draft.getQty < 1) errors.getQty = "Get at least one.";
      if (
        draft.buyQty != null &&
        draft.getQty != null &&
        (draft.minQty ?? 0) < draft.buyQty + draft.getQty
      ) {
        errors.minQty = `The basket needs at least ${draft.buyQty + draft.getQty} for this to fire.`;
      }
      if (
        draft.benefitKind === "percent" &&
        (draft.percentBps == null || draft.percentBps <= 0)
      ) {
        errors.percent = "A percentage above zero, or set the benefit to free.";
      }
      break;
    case "quantity_tier":
      if (draft.minQty == null || draft.minQty < 1) errors.minQty = "How many buys the discount?";
      if (draft.amountCents == null || draft.amountCents <= 0) {
        errors.amountDollars = "An amount above zero.";
      }
      if (draft.tier2Enabled) {
        if (draft.tier2MinQty == null || draft.tier2MinQty <= (draft.minQty ?? 0)) {
          errors.tier2MinQty = "The second rung needs a higher quantity than the first.";
        }
        if (draft.tier2AmountCents == null || draft.tier2AmountCents <= 0) {
          errors.tier2AmountDollars = "An amount above zero.";
        }
      }
      break;
    case "bundle":
      if (draft.fixedPriceCents == null || draft.fixedPriceCents <= 0) {
        errors.fixedPriceDollars = "What does the set cost?";
      }
      if (draft.minQty == null || draft.minQty < 1) {
        errors.minQty = "How many of the target make up the set?";
      }
      if (draft.bundleSku !== "") {
        const found = db
          .select({ sku: products.sku })
          .from(products)
          .where(eq(products.sku, draft.bundleSku))
          .get();
        if (!found) errors.bundleSku = "No such SKU.";
      }
      break;
    case "threshold_reward":
      if (draft.minSubtotalCents == null || draft.minSubtotalCents <= 0) {
        errors.minSubtotalDollars = "What has to be spent?";
      }
      if (draft.benefitKind === "free_service") {
        if (draft.freeSku === "") {
          errors.freeSku = "Choose what is handed over.";
        } else {
          const found = db
            .select({ sku: products.sku })
            .from(products)
            .where(eq(products.sku, draft.freeSku))
            .get();
          if (!found) errors.freeSku = "No such SKU.";
        }
      }
      break;
  }

  if (draft.startsOn !== "" && parseDayStart(draft.startsOn) == null) {
    errors.startsOn = "Use a real date.";
  }
  if (draft.endsOn !== "" && parseDayStart(draft.endsOn) == null) {
    errors.endsOn = "Use a real date.";
  }
  if (draft.startsOn !== "" && draft.endsOn !== "" && draft.endsOn < draft.startsOn) {
    errors.endsOn = "It cannot end before it starts.";
  }

  return errors;
}

/**
 * Create or update a promotion, its rules and its coupon, in one transaction.
 *
 * The rule rows are rewritten wholesale rather than diffed: they are derived
 * data with nothing pointing at them, and a rebuild cannot leave a stale
 * condition behind. Coupons are *not* rewritten — a code carries redemption
 * history and a `usage_count` that caps it, so an existing code is renamed or
 * deactivated in place, never dropped and recreated.
 */
export async function savePromotion(
  _previous: PromotionFormState,
  formData: FormData,
): Promise<PromotionFormState> {
  const actor = await ownerActor();

  const values = formDataToValues(formData);
  const draft = valuesToDraft(values);
  const promotionId = readId(formData, "promotionId");

  const errors = validateDraft(draft, promotionId);
  if (Object.keys(errors).length > 0) {
    return { ok: false, errors, message: "Nothing was saved — see the fields below." };
  }

  const now = nowMs();
  const startsAt = draft.startsOn === "" ? null : parseDayStart(draft.startsOn);
  // Inclusive end: the last millisecond of the chosen day.
  const endEx = draft.endsOn === "" ? null : parseDayEnd(draft.endsOn);
  const endsAt = endEx == null ? null : endEx - 1;

  const header = {
    slug: draft.slug,
    name: draft.name,
    description: draft.description === "" ? null : draft.description,
    type: draft.type,
    requiresCode: draft.requiresCode,
    stackable: draft.stackable,
    exclusive: draft.exclusive,
    priority: draft.priority,
    startsAt,
    endsAt,
    status: draft.status,
    audience: draft.audience,
    usageLimit: draft.usageLimit,
    perCustomerLimit: draft.perCustomerLimit,
    badgeLabel: draft.badgeLabel === "" ? null : draft.badgeLabel,
    termsText: draft.termsText === "" ? null : draft.termsText,
    updatedAt: now,
  };

  const description = describeDraft(draft);

  const savedId = db.transaction((tx) => {
    let id = promotionId;

    if (id == null) {
      const inserted = tx
        .insert(promotions)
        .values({ ...header, usageCount: 0, createdAt: now })
        .returning({ id: promotions.id })
        .get();
      id = inserted.id;
    } else {
      tx.update(promotions).set(header).where(eq(promotions.id, id)).run();
    }

    tx.delete(promotionRules).where(eq(promotionRules.promotionId, id)).run();
    for (const rule of draftToRules(draft)) {
      tx.insert(promotionRules)
        .values({ ...rule, promotionId: id, createdAt: now, updatedAt: now })
        .run();
    }

    const existing = tx.select().from(coupons).where(eq(coupons.promotionId, id)).all();
    if (draft.requiresCode) {
      const match = existing.find((coupon) => coupon.code === draft.couponCode);
      const target = match ?? existing[0];
      if (target) {
        tx.update(coupons)
          .set({
            code: draft.couponCode,
            active: true,
            usageLimit: draft.couponUsageLimit,
            perCustomerLimit: draft.couponPerCustomerLimit,
            startsAt,
            endsAt,
            updatedAt: now,
          })
          .where(eq(coupons.id, target.id))
          .run();
      } else {
        tx.insert(coupons)
          .values({
            code: draft.couponCode,
            promotionId: id,
            usageLimit: draft.couponUsageLimit,
            perCustomerLimit: draft.couponPerCustomerLimit,
            usageCount: 0,
            active: true,
            startsAt,
            endsAt,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }
    } else if (existing.length > 0) {
      tx.update(coupons)
        .set({ active: false, updatedAt: now })
        .where(
          inArray(
            coupons.id,
            existing.map((coupon) => coupon.id),
          ),
        )
        .run();
    }

    recordAudit(
      tx,
      actor,
      {
        action: promotionId == null ? "create" : "update",
        entity: "promotion",
        entityId: id,
        summary:
          promotionId == null
            ? `Created "${draft.name}" — ${description.headline}`
            : `Updated "${draft.name}" — ${description.headline}`,
        after: {
          type: draft.type,
          status: draft.status,
          audience: draft.audience,
          headline: description.headline,
        },
      },
      now,
    );

    return id;
  });

  revalidatePath("/admin/promotions");
  revalidatePath(`/admin/promotions/${savedId}`);
  revalidatePath("/admin/reports");

  if (promotionId == null) redirect(`/admin/promotions/${savedId}?created=1`);

  return { ok: true, errors: {}, message: "Saved." };
}

export async function setPromotionStatus(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const actor = await ownerActor();

  const promotionId = readId(formData, "promotionId");
  const next = String(formData.get("status") ?? "");
  if (promotionId == null) return failure("No promotion was named.");
  if (next !== "active" && next !== "paused" && next !== "archived") {
    return failure("A promotion is active, paused or archived.");
  }

  const promotion = db.select().from(promotions).where(eq(promotions.id, promotionId)).get();
  if (!promotion) return failure("That promotion no longer exists.");
  if (promotion.status === next) return success("Already in that state.");

  const now = nowMs();
  db.transaction((tx) => {
    tx.update(promotions)
      .set({ status: next, updatedAt: now })
      .where(eq(promotions.id, promotionId))
      .run();
    recordAudit(
      tx,
      actor,
      {
        action: "update",
        entity: "promotion",
        entityId: promotionId,
        summary: `"${promotion.name}" is now ${next}`,
        before: { status: promotion.status },
        after: { status: next },
      },
      now,
    );
  });

  revalidatePath("/admin/promotions");
  revalidatePath(`/admin/promotions/${promotionId}`);
  return success(`"${promotion.name}" is ${next}.`);
}

/**
 * Delete a promotion that never ran. One that has been redeemed is refused:
 * the redemption ledger and the discount report point at it, and a report with
 * a hole in it is worse than a tidy promotions list.
 */
export async function deletePromotion(
  _previous: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const actor = await ownerActor();

  const promotionId = readId(formData, "promotionId");
  if (promotionId == null) return failure("No promotion was named.");

  const promotion = db.select().from(promotions).where(eq(promotions.id, promotionId)).get();
  if (!promotion) return failure("That promotion no longer exists.");

  const used = db.get<{ count: number }>(
    sql`select count(*) as count from promotion_redemptions where promotion_id = ${promotionId}`,
  );
  if ((used?.count ?? 0) > 0) {
    return failure(
      `"${promotion.name}" has been redeemed ${used?.count} times. Archive it instead — deleting it would blank those rows in the discount report.`,
    );
  }

  const now = nowMs();
  db.transaction((tx) => {
    recordAudit(
      tx,
      actor,
      {
        action: "delete",
        entity: "promotion",
        entityId: promotionId,
        summary: `Deleted "${promotion.name}" (never redeemed)`,
        before: { name: promotion.name, type: promotion.type, status: promotion.status },
      },
      now,
    );
    tx.delete(promotions).where(eq(promotions.id, promotionId)).run();
  });

  revalidatePath("/admin/promotions");
  redirect("/admin/promotions?deleted=1");
}

/* ════════════════════════════════════════════════════════════════════════════
   THE SIMULATOR
   ══════════════════════════════════════════════════════════════════════════*/

const EMPTY_SIMULATION: Omit<SimulatorResult, "ok" | "error" | "shopperLabel"> = {
  lines: [],
  orderDiscounts: [],
  subtotalCents: 0,
  discountTotalCents: 0,
  ecoFeeCents: 0,
  installationCents: 0,
  taxCents: 0,
  totalCents: 0,
  rejectedCodes: [],
};

/**
 * Price a hypothetical basket through the real engine.
 *
 * Deliberately no shortcuts: this builds the same `CartLineInput[]` checkout
 * builds and calls the same `priceCart`. What the owner sees here is what a
 * customer would be charged, to the cent — which is the only reason a
 * simulator is worth having.
 */
export async function simulateCart(
  _previous: SimulatorResult,
  formData: FormData,
): Promise<SimulatorResult> {
  await adminActor();

  const skus = formData.getAll("sku").map((value) => String(value).trim().toUpperCase());
  const quantities = formData.getAll("qty").map((value) => Number(value));
  const codes = String(formData.get("codes") ?? "")
    .split(/[\s,]+/)
    .map((code) => code.trim().toUpperCase())
    .filter((code) => code !== "");
  const customerId = readId(formData, "customerId");

  const wanted: { sku: string; qty: number }[] = [];
  for (let index = 0; index < skus.length; index += 1) {
    const sku = skus[index];
    const qty = Number.isFinite(quantities[index]) ? Math.trunc(quantities[index]) : 0;
    if (sku === "" || qty <= 0) continue;
    wanted.push({ sku, qty: Math.min(qty, 99) });
  }

  const shopper = customerId == null ? null : describeShopper(customerId);
  const shopperLabel = shopper ?? "Signed-out shopper";

  if (wanted.length === 0) {
    return {
      ...EMPTY_SIMULATION,
      ok: false,
      error: "Add at least one line to price.",
      shopperLabel,
    };
  }

  const found = db.all<{
    id: number;
    sku: string;
    name: string;
    kind: string;
    category: string;
    brandSlug: string | null;
    priceCents: number;
  }>(sql`
    select p.id as id, p.sku as sku, p.name as name, p.kind as kind, p.category as category,
           b.slug as brandSlug, p.price_cents as priceCents
    from products p
    left join brands b on b.id = p.brand_id
    where p.sku in (${sql.join(
      wanted.map((line) => sql`${line.sku}`),
      sql`, `,
    )})
  `);

  const bySku = new Map(found.map((row) => [row.sku, row]));
  const missing = wanted.filter((line) => !bySku.has(line.sku));
  if (missing.length > 0) {
    return {
      ...EMPTY_SIMULATION,
      ok: false,
      error: `Not in the catalogue: ${missing.map((line) => line.sku).join(", ")}.`,
      shopperLabel,
    };
  }

  const lines: CartLineInput[] = wanted.map((line) => {
    const product = bySku.get(line.sku)!;
    return {
      productId: product.id,
      sku: product.sku,
      qty: line.qty,
      unitPriceCents: product.priceCents,
      category: product.category,
      brand: product.brandSlug ?? "",
      kind: product.kind === "service" ? "service" : "tire",
    };
  });

  try {
    const priced = await priceCart({ lines, couponCodes: codes, customerId });

    return {
      ok: true,
      error: null,
      shopperLabel,
      lines: priced.lines.map((line) => ({
        sku: line.sku,
        name: bySku.get(line.sku)?.name ?? line.sku,
        kind: line.kind,
        qty: line.qty,
        unitPriceCents: line.unitPriceCents,
        lineSubtotalCents: line.lineSubtotalCents,
        lineTotalCents: line.lineTotalCents,
        discounts: line.discounts.map((discount) => ({
          label: discount.label,
          code: discount.code,
          amountCents: discount.amountCents,
        })),
      })),
      orderDiscounts: priced.discounts
        .filter((discount) => discount.scope === "order")
        .map((discount) => ({
          label: discount.label,
          code: discount.code,
          amountCents: discount.amountCents,
        })),
      subtotalCents: priced.subtotalCents,
      discountTotalCents: priced.discountTotalCents,
      ecoFeeCents: priced.ecoFeeCents,
      installationCents: priced.installationCents,
      taxCents: priced.taxCents,
      totalCents: priced.totalCents,
      rejectedCodes: priced.rejectedCodes,
    };
  } catch (error) {
    return {
      ...EMPTY_SIMULATION,
      ok: false,
      error: error instanceof Error ? error.message : "The pricing engine refused that basket.",
      shopperLabel,
    };
  }
}

function describeShopper(customerId: number): string | null {
  const row = db.get<{ name: string; accountType: string; orders: number }>(sql`
    select u.name as name, u.account_type as accountType,
           (select count(*) from orders o
             where o.user_id = u.id and o.status not in ('cancelled', 'refunded')) as orders
    from users u where u.id = ${customerId}
  `);
  if (!row) return null;
  const history =
    row.orders === 0
      ? "no previous orders"
      : row.orders === 1
        ? "1 previous order"
        : `${row.orders} previous orders`;
  return `${row.name} · ${row.accountType} account · ${history}`;
}
