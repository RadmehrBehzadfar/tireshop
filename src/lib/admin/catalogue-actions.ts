"use server";

/**
 * Editing the catalogue from the back office (P-028).
 *
 * Who owns which number decides everything here:
 *
 *   price, stock     the sale's system of record. In SALES_MODE=standalone
 *                    (and the demo) that is this website, so they are
 *                    edited here. In SALES_MODE=kaissa they are Kaissa's:
 *                    the catalogue sync mirrors them and checkout re-reads
 *                    them live, so a local edit would be overwritten on the
 *                    next sync and would never have been charged anyway.
 *                    Both actions refuse in Kaissa mode, and with no working
 *                    sales mode at all.
 *   everything else  the website's own, in every mode: compare-at price,
 *                    listed / featured, the blurb and features, the tread
 *                    programme, UTQG, the snow and run-flat marks and the
 *                    warranty. catalog-sync.ts never writes these.
 *
 * Who may do what (decided here, enforced here, tested):
 *   owner            price, compare-at, listed/featured, enrichment — what
 *                    the shop sells and how it is described is the owner's
 *                    call, and a price is money.
 *   owner or staff   stock movements — receiving a delivery, writing off a
 *                    damaged tire and correcting a count are counter work.
 *
 * Stock is never written as an absolute number taken from a page that may be
 * minutes old. A receipt or a write-off is `stock = stock + delta` with a
 * `stock + delta >= 0` guard, in one statement, so two movements at once are
 * both counted and the shelf can never go negative. Each movement writes its
 * inventory_movements row — the ledger of record — in the same transaction,
 * with the balance the update actually produced.
 *
 * A count is the subtle one. `products.stock` is what the website may still
 * SELL, and checkout takes a reservation's tires off it the moment the order
 * is placed — but in pay-in-store those tires stay on the rack (or in a bay)
 * until the customer collects them or drives away on them. So the building
 * holds `stock + reserved` (queries.ts reservedOnShelf), the form shows that
 * figure, and a count of N physical tires sets stock to N − reserved. Counting
 * fewer than are reserved is refused: some reservation is short, and that is a
 * conversation, not a stock edit. The count is also a compare-and-set against
 * the building figure the counter saw (`seen`): if anything was received,
 * written off, collected or restocked meanwhile, it is refused — and the page
 * is refreshed so the next attempt starts from the current figure — rather
 * than silently undoing the other movement.
 */

import { and, eq, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { db, inventoryMovements, products } from "@/db";
import { TREAD_PATTERNS } from "@/db/enums";
import { log } from "@/lib/platform/log";
import { salesMode } from "@/lib/platform/settings";

import { adminActor, ownerActor } from "./access";
import { diffFields, recordAudit } from "./audit";
import { reservedOnShelf } from "./queries";
import { nowMs } from "./time";
import type { ActionState } from "./types";

/* ────────────────────────────────────────────────────────────────────────────
   Helpers (not exported: every export of this file is an endpoint)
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
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647 ? parsed : null;
}

function text(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
}

function checked(formData: FormData, key: string): boolean {
  return formData.get(key) === "1";
}

const MISSING = "That product no longer exists.";
const THREW = "That did not go through, and nothing was changed. Try again; if it keeps failing, check the server log.";

/** A price above this is a typo (a misplaced decimal), not a tire. Well inside a Postgres integer. */
const MAX_PRICE_CENTS = 10_000_000;
/** The most a single movement may move. A container is a few hundred tires, not tens of thousands. */
const MAX_MOVEMENT = 10_000;

/**
 * "199.95" or "199" -> 19995. Null for blank; NaN for anything else. Parsed as
 * text, never through a float, so "0.29" is 29 cents and not 28.999….
 */
function dollarsToCents(raw: string): number | null {
  const value = raw.trim().replace(/^\$/, "").replace(/,/g, "");
  if (value === "") return null;
  const match = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(value);
  if (!match) return Number.NaN;
  return Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
}

/** Whether the website, rather than Kaissa, holds price and stock right now. Null means it cannot tell. */
function websiteOwnsPriceAndStock(): boolean | null {
  const mode = salesMode();
  if (mode === null) return null;
  return mode !== "kaissa";
}

const KAISSA_OWNS =
  "Kaissa holds price and stock in this shop. Change them in Kaissa; the next catalogue sync brings them here.";
const NO_MODE =
  "SALES_MODE is not set to a working value, so it is not clear whether this website or Kaissa holds price and stock. Nothing was changed.";

function revalidateProduct(sku: string): void {
  revalidatePath(`/admin/products/${encodeURIComponent(sku)}`);
  revalidatePath("/admin/products");
}

/* ────────────────────────────────────────────────────────────────────────────
   Listing: price, compare-at, listed, featured (owner)
   ──────────────────────────────────────────────────────────────────────────*/

/**
 * The money and visibility of one listing. In Kaissa mode the price field is
 * not rendered and a submitted one is refused; compare-at, listed and
 * featured stay editable. A compare-at price must be higher than the price —
 * a struck-through "was" price below the price is a false claim.
 */
export async function saveProductListingAction(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await ownerActor();
  const productId = readId(formData, "productId");
  if (productId === null) return failure("No product was named.");

  const ownsPrice = websiteOwnsPriceAndStock();
  const priceRaw = text(formData, "price");
  let price: number | null = null;
  if (ownsPrice === true) {
    price = dollarsToCents(priceRaw);
    if (price === null || Number.isNaN(price)) return failure("Give the price in dollars, like 189.99.");
    // A $0.00 listing is a typo that would put the line in carts for nothing.
    if (price < 1) return failure("A price has to be at least $0.01.");
    if (price > MAX_PRICE_CENTS) return failure("That price is over $100,000. Check the decimal point.");
  } else if (priceRaw.trim() !== "") {
    return failure(ownsPrice === null ? NO_MODE : KAISSA_OWNS);
  }

  const compareAt = dollarsToCents(text(formData, "compareAt"));
  if (compareAt !== null && (Number.isNaN(compareAt) || compareAt > MAX_PRICE_CENTS)) {
    return failure("Give the compare-at price in dollars, or leave it blank.");
  }

  const now = nowMs();
  let outcome: { sku: string; changed: string[] } | { refused: string };
  try {
    outcome = await db.transaction(async (tx) => {
      const [current] = await tx
        .select({
          sku: products.sku,
          priceCents: products.priceCents,
          compareAtCents: products.compareAtCents,
          active: products.active,
          featured: products.featured,
        })
        .from(products)
        .where(eq(products.id, productId))
        .limit(1)
        .for("update");
      if (!current) return { refused: MISSING };

      const next = {
        priceCents: price ?? current.priceCents,
        compareAtCents: compareAt,
        active: checked(formData, "active"),
        featured: checked(formData, "featured"),
      };
      if (next.compareAtCents !== null && next.compareAtCents <= next.priceCents) {
        return { refused: "A compare-at price has to be higher than the price, or blank." };
      }

      const { sku, ...before } = current;
      const diff = diffFields(before, next);
      if (diff.changed.length === 0) return { sku, changed: [] };

      await tx.update(products).set({ ...next, updatedAt: now }).where(eq(products.id, productId));
      await recordAudit(
        tx,
        actor,
        {
          action: "product.listing_updated",
          entity: "product",
          entityId: productId,
          summary: `Updated ${sku}: ${diff.changed.join(", ")}`,
          before: diff.before,
          after: diff.after,
        },
        now,
      );
      return { sku, changed: diff.changed };
    });
  } catch (error) {
    log.error("admin.product_listing_failed", error, { actorId: actor.user.id, productId });
    return failure(THREW);
  }

  if ("refused" in outcome) return failure(outcome.refused);
  if (outcome.changed.length === 0) return success("Nothing had changed.");
  revalidateProduct(outcome.sku);
  return success("Saved. The storefront shows it from the next page load.");
}

/* ────────────────────────────────────────────────────────────────────────────
   Enrichment: description and specification (owner)
   ──────────────────────────────────────────────────────────────────────────*/

const optionalInt = (max: number, label: string) =>
  z
    .string()
    .trim()
    .refine((value) => value === "" || (/^\d+$/.test(value) && Number(value) <= max), `${label}: a whole number up to ${max.toLocaleString("en-CA")}, or blank.`)
    .transform((value) => (value === "" ? null : Number(value)));

const optionalGrade = (grades: readonly string[], label: string) =>
  z
    .string()
    .trim()
    .toUpperCase()
    .refine((value) => value === "" || grades.includes(value), `${label}: one of ${grades.join(", ")}, or blank.`)
    .transform((value) => (value === "" ? null : value));

const enrichmentSchema = z.object({
  blurb: z.string().trim().max(600, "Keep the description under 600 characters."),
  features: z
    .string()
    .transform((value) =>
      value
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== ""),
    )
    .refine((lines) => lines.length <= 8, "At most eight feature lines.")
    .refine((lines) => lines.every((line) => line.length <= 120), "Keep each feature line under 120 characters."),
  treadPattern: z
    .string()
    .trim()
    .refine((value) => value === "" || (TREAD_PATTERNS as readonly string[]).includes(value), "Choose a tread programme."),
  utqgTreadwear: optionalInt(2000, "Treadwear"),
  utqgTraction: optionalGrade(["AA", "A", "B", "C"], "Traction"),
  utqgTemperature: optionalGrade(["A", "B", "C"], "Temperature"),
  warrantyKm: optionalInt(500_000, "Warranty"),
});

/**
 * The words and the specification the storefront shows — exactly the fields
 * the Kaissa sync leaves alone, so this works the same in every sales mode.
 * A service has no tire specification; only its blurb and features are read.
 */
export async function saveProductEnrichmentAction(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await ownerActor();
  const productId = readId(formData, "productId");
  if (productId === null) return failure("No product was named.");

  const parsed = enrichmentSchema.safeParse({
    blurb: text(formData, "blurb"),
    features: text(formData, "features"),
    treadPattern: text(formData, "treadPattern"),
    utqgTreadwear: text(formData, "utqgTreadwear"),
    utqgTraction: text(formData, "utqgTraction"),
    utqgTemperature: text(formData, "utqgTemperature"),
    warrantyKm: text(formData, "warrantyKm"),
  });
  if (!parsed.success) return failure(parsed.error.issues[0]?.message ?? "Check the fields.");
  const input = parsed.data;

  const now = nowMs();
  let outcome: { sku: string; changed: string[] } | { refused: string };
  try {
    outcome = await db.transaction(async (tx) => {
      const [current] = await tx
        .select({
          sku: products.sku,
          kind: products.kind,
          blurb: products.blurb,
          features: products.features,
          treadPattern: products.treadPattern,
          severeSnow: products.severeSnow,
          mudSnow: products.mudSnow,
          runFlat: products.runFlat,
          utqgTreadwear: products.utqgTreadwear,
          utqgTraction: products.utqgTraction,
          utqgTemperature: products.utqgTemperature,
          warrantyKm: products.warrantyKm,
        })
        .from(products)
        .where(eq(products.id, productId))
        .limit(1)
        .for("update");
      if (!current) return { refused: MISSING };

      const { sku, kind, ...before } = current;
      const words = {
        blurb: input.blurb === "" ? null : input.blurb,
        features: input.features.length === 0 ? null : JSON.stringify(input.features),
      };
      const next =
        kind === "tire"
          ? {
              ...words,
              treadPattern: input.treadPattern === "" ? null : input.treadPattern,
              severeSnow: checked(formData, "severeSnow"),
              mudSnow: checked(formData, "mudSnow"),
              runFlat: checked(formData, "runFlat"),
              utqgTreadwear: input.utqgTreadwear,
              utqgTraction: input.utqgTraction,
              utqgTemperature: input.utqgTemperature,
              warrantyKm: input.warrantyKm,
            }
          : words;

      const diff = diffFields(before, next);
      if (diff.changed.length === 0) return { sku, changed: [] };

      await tx.update(products).set({ ...next, updatedAt: now }).where(eq(products.id, productId));
      await recordAudit(
        tx,
        actor,
        {
          action: "product.enrichment_updated",
          entity: "product",
          entityId: productId,
          summary: `Updated ${sku}: ${diff.changed.join(", ")}`,
          before: diff.before,
          after: diff.after,
        },
        now,
      );
      return { sku, changed: diff.changed };
    });
  } catch (error) {
    log.error("admin.product_enrichment_failed", error, { actorId: actor.user.id, productId });
    return failure(THREW);
  }

  if ("refused" in outcome) return failure(outcome.refused);
  if (outcome.changed.length === 0) return success("Nothing had changed.");
  revalidateProduct(outcome.sku);
  return success("Saved. The storefront shows it from the next page load.");
}

/* ────────────────────────────────────────────────────────────────────────────
   Stock movements (owner or staff)
   ──────────────────────────────────────────────────────────────────────────*/

const STOCK_REASONS = ["receive", "damage", "count"] as const;
type StockReason = (typeof STOCK_REASONS)[number];

const REASON_WORDS: Record<StockReason, string> = {
  receive: "Received",
  damage: "Wrote off",
  count: "Count corrected",
};

const wholeNumber = (min: number, max: number, message: string) =>
  z
    .string()
    .trim()
    .refine((value) => /^\d+$/.test(value) && Number(value) >= min && Number(value) <= max, message)
    .transform(Number);

const movementSchema = z.object({
  reason: z.enum(STOCK_REASONS, "Choose what happened: received, damaged or a count."),
  reference: z.string().trim().max(80, "Keep the reference under 80 characters."),
  note: z.string().trim().max(300, "Keep the note under 300 characters."),
});

/**
 * Record a stock movement on a tire:
 *   receive   `qty` tires came in (a delivery, a transfer in)
 *   damage    `qty` tires written off (damaged, defective, lost)
 *   count     every tire of this line in the building was counted: `counted`;
 *             `seen` is the in-the-building figure (stock + reserved) the page
 *             showed when the count started
 * Tires only: a service is booked into a bay, not stocked.
 */
export async function adjustStockAction(_previous: ActionState, formData: FormData): Promise<ActionState> {
  const actor = await adminActor();
  const productId = readId(formData, "productId");
  if (productId === null) return failure("No product was named.");

  const owns = websiteOwnsPriceAndStock();
  if (owns !== true) return failure(owns === null ? NO_MODE : KAISSA_OWNS);

  const parsed = movementSchema.safeParse({
    reason: text(formData, "reason"),
    reference: text(formData, "reference"),
    note: text(formData, "note"),
  });
  if (!parsed.success) return failure(parsed.error.issues[0]?.message ?? "Check the movement.");
  const { reason, reference, note } = parsed.data;

  let delta = 0;
  let counted = 0;
  let seen = 0;
  if (reason === "count") {
    const countedParsed = wholeNumber(0, 100_000, "Give the number of tires counted.").safeParse(text(formData, "counted"));
    const seenParsed = wholeNumber(0, 2_147_483_647, "Reload the page and count again.").safeParse(text(formData, "seen"));
    if (!countedParsed.success) return failure(countedParsed.error.issues[0]?.message ?? "Give the count.");
    if (!seenParsed.success) return failure(seenParsed.error.issues[0]?.message ?? "Reload the page and count again.");
    counted = countedParsed.data;
    seen = seenParsed.data;
  } else {
    const qtyParsed = wholeNumber(1, MAX_MOVEMENT, `Give a number of tires from 1 to ${MAX_MOVEMENT.toLocaleString("en-CA")}.`).safeParse(text(formData, "qty"));
    if (!qtyParsed.success) return failure(qtyParsed.error.issues[0]?.message ?? "Give a number of tires.");
    delta = reason === "receive" ? qtyParsed.data : -qtyParsed.data;
  }

  type Moved = { sku: string; delta: number; balance: number; reserved: number };
  type Refused = { refused: string; sku: string | null; stale?: boolean };
  type Unchanged = { unchanged: true; sku: string };

  const now = nowMs();
  let outcome: Moved | Refused | Unchanged;
  try {
    outcome = await db.transaction(async (tx): Promise<Moved | Refused | Unchanged> => {
      /* The product row first, FOR UPDATE: checkout's decrement, a restock and
         another movement all take this lock, so the reserved figure read next
         cannot move under the count, and every movement on a SKU queues. */
      const [product] = await tx
        .select({ sku: products.sku, kind: products.kind, stock: products.stock })
        .from(products)
        .where(eq(products.id, productId))
        .limit(1)
        .for("update");
      if (!product) return { refused: MISSING, sku: null };
      if (product.kind !== "tire") return { refused: "A service is not stocked; it is booked into a bay.", sku: product.sku };

      const reserved = await reservedOnShelf(productId, tx);
      let applied: number;

      if (reason === "count") {
        const inBuilding = product.stock + reserved;
        if (inBuilding !== seen) {
          return {
            refused: `The figure changed while you were counting: the system now expects ${inBuilding} in the building, not ${seen}. Something was received, written off, collected or restocked meanwhile. The page has been refreshed; count again.`,
            sku: product.sku,
            stale: true,
          };
        }
        if (counted < reserved) {
          return {
            refused: `You counted ${counted}, but ${reserved} ${reserved === 1 ? "is" : "are"} set aside for open orders. One of those reservations is short: sort it out on the order before correcting the count.`,
            sku: product.sku,
          };
        }
        applied = counted - inBuilding;
        if (applied === 0) return { unchanged: true, sku: product.sku };
      } else {
        if (product.stock + delta < 0) {
          return {
            refused: `Only ${product.stock} available${
              reserved > 0 ? ` (besides the ${reserved} set aside for open orders)` : ""
            }, so ${-delta} cannot be written off. Correct the count first if the shelf disagrees.`,
            sku: product.sku,
          };
        }
        applied = delta;
      }

      // Relative, and still guarded at zero: the row is locked, so this is belt and braces.
      const [moved] = await tx
        .update(products)
        .set({ stock: sql`${products.stock} + ${applied}`, updatedAt: now })
        .where(and(eq(products.id, productId), sql`${products.stock} + ${applied} >= 0`))
        .returning({ sku: products.sku, stock: products.stock });
      if (!moved) return { refused: "The shelf cannot go below zero. Nothing was changed.", sku: product.sku };

      const [movement] = await tx
        .insert(inventoryMovements)
        .values({
          productId,
          sku: moved.sku,
          delta: applied,
          reason,
          balanceAfter: moved.stock,
          reference: reference === "" ? null : reference,
          userId: actor.user.id,
          note: note === "" ? null : note,
          occurredAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: inventoryMovements.id });

      await recordAudit(
        tx,
        actor,
        {
          action: "product.stock_adjusted",
          entity: "product",
          entityId: productId,
          summary: `${REASON_WORDS[reason]} ${moved.sku}: ${applied > 0 ? "+" : "−"}${Math.abs(applied)}, now ${moved.stock}`,
          before: { stock: moved.stock - applied },
          after:
            reason === "count"
              ? { stock: moved.stock, reason, counted, reserved, movementId: movement!.id }
              : { stock: moved.stock, reason, movementId: movement!.id },
        },
        now,
      );
      return { sku: moved.sku, delta: applied, balance: moved.stock, reserved };
    });
  } catch (error) {
    log.error("admin.stock_adjust_failed", error, { actorId: actor.user.id, productId });
    return failure(THREW);
  }

  if ("refused" in outcome) {
    // A stale count must not leave the stale figure on the page, or every retry fails the same way.
    if (outcome.stale && outcome.sku !== null) revalidateProduct(outcome.sku);
    return failure(outcome.refused);
  }
  if ("unchanged" in outcome) return success("The count matches what the system expects. Nothing to record.");
  revalidateProduct(outcome.sku);
  return success(
    `${REASON_WORDS[reason]}: ${outcome.delta > 0 ? "+" : "−"}${Math.abs(outcome.delta)}. ${outcome.balance} available to sell now${
      outcome.reserved > 0 ? `, plus ${outcome.reserved} set aside for open orders` : ""
    }.`,
  );
}
