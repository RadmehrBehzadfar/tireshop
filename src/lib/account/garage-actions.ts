"use server";

/**
 * The customer's own vehicles and addresses.
 *
 * ── THE OWNERSHIP RULE, APPLIED WITHOUT EXCEPTION ───────────────────────────
 * Every one of these takes a row id off a form, and every one puts the
 * caller's user id into the WHERE clause alongside it. A forged id therefore
 * matches zero rows and changes nothing — there is no path here that reads a
 * row, checks it, and then writes it, because that pattern has a race in it
 * and one day somebody edits only half of it.
 * ────────────────────────────────────────────────────────────────────────────
 */

import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import type { GarageFormState } from "@/components/account/garage-form-state";
import { normaliseSize } from "@/components/shop/size";
import { addresses, db, storageContracts, vehicles } from "@/db";
import { STORAGE_OCCUPYING_STATUSES } from "@/db/enums";
import { requireUser } from "@/lib/auth/session";

/* GarageFormState and EMPTY_GARAGE_STATE live in
   @/components/account/garage-form-state: a "use server" module may export
   nothing but async functions, and exporting the object from here broke every
   form that used it (P-012). */

function fail(
  formError: string | null,
  fieldErrors: Record<string, string[]>,
  values: Record<string, string> = {},
): GarageFormState {
  return { formError, fieldErrors, values };
}

function ok(notice: string): GarageFormState {
  return { formError: null, fieldErrors: {}, values: {}, notice };
}

function text(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
}

const id = z.coerce.number().int().positive();

/* ────────────────────────────────────────────────────────────── vehicles ── */

/** A year a tire shop could plausibly be asked about, with room to spare. */
const THIS_YEAR = new Date().getFullYear();

const vehicleSchema = z.object({
  year: z.coerce
    .number()
    .int()
    .min(1950, "That is older than we keep fitment for.")
    .max(THIS_YEAR + 2, "That year has not happened yet."),
  make: z.string().trim().min(1, "Which make?").max(60),
  model: z.string().trim().min(1, "Which model?").max(60),
  trim: z.string().trim().max(60),
  nickname: z.string().trim().max(60),
  plate: z.string().trim().max(15),
  /** Free text, normalised below. An unparseable size is kept rather than refused. */
  sizeCode: z.string().trim().max(30),
});

function vehicleEcho(formData: FormData): Record<string, string> {
  return {
    year: text(formData, "year"),
    make: text(formData, "make"),
    model: text(formData, "model"),
    trim: text(formData, "trim"),
    nickname: text(formData, "nickname"),
    plate: text(formData, "plate"),
    sizeCode: text(formData, "sizeCode"),
  };
}

export async function saveVehicleAction(
  _previous: GarageFormState,
  formData: FormData,
): Promise<GarageFormState> {
  const user = await requireUser();

  const parsed = vehicleSchema.safeParse({
    year: text(formData, "year"),
    make: text(formData, "make"),
    model: text(formData, "model"),
    trim: text(formData, "trim"),
    nickname: text(formData, "nickname"),
    plate: text(formData, "plate"),
    sizeCode: text(formData, "sizeCode"),
  });
  if (!parsed.success) {
    return fail(null, z.flattenError(parsed.error).fieldErrors, vehicleEcho(formData));
  }

  const data = parsed.data;
  const now = Date.now();

  /* A size typed off a sidewall arrives in every spelling there is. Normalise
     what can be normalised and keep the rest verbatim — the shop can read
     "205 55 16" perfectly well, and refusing the form over it helps nobody. */
  const size = data.sizeCode ? (normaliseSize(data.sizeCode) ?? data.sizeCode) : null;
  const plate = data.plate ? data.plate.toUpperCase().replace(/\s+/g, " ") : null;

  const row = {
    year: data.year,
    make: data.make,
    model: data.model,
    trim: data.trim || null,
    nickname: data.nickname || null,
    plate,
    sizeCode: size,
    updatedAt: now,
  };

  const editing = id.safeParse(text(formData, "vehicleId"));

  if (editing.success) {
    const changed = await db
      .update(vehicles)
      .set(row)
      // Ownership is part of the match, not a check before it.
      .where(and(eq(vehicles.id, editing.data), eq(vehicles.userId, user.id)))
      .returning({ id: vehicles.id });

    if (changed.length === 0) return fail("That vehicle is not on your account.", {});
    revalidatePath("/account/vehicles");
    return ok("Saved.");
  }

  const existing = await db
    .select({ id: vehicles.id })
    .from(vehicles)
    .where(eq(vehicles.userId, user.id));

  if (existing.length >= 12) {
    return fail("That is as many vehicles as an account can hold. Remove one first.", {});
  }

  await db.insert(vehicles).values({
    ...row,
    userId: user.id,
    // The first car on an account is the default, or nothing ever is.
    isDefault: existing.length === 0,
    createdAt: now,
  });

  revalidatePath("/account/vehicles");
  return ok("Added.");
}

/**
 * Remove a vehicle.
 *
 * Refused while the shop is holding that car's tires: the storage contract
 * points at the vehicle, and deleting it would leave a rack with no idea what
 * it belongs to.
 */
export async function deleteVehicleAction(formData: FormData): Promise<void> {
  const user = await requireUser();

  const parsed = id.safeParse(text(formData, "vehicleId"));
  if (!parsed.success) return;

  /* One transaction: the storage check, the delete and the default hand-over
     either all happen or none do, and the vehicle row is locked while the
     check runs so a storage intake cannot slip in between. */
  await db.transaction(async (tx) => {
    const [target] = await tx
      .select({ id: vehicles.id })
      .from(vehicles)
      .where(and(eq(vehicles.id, parsed.data), eq(vehicles.userId, user.id)))
      .limit(1)
      .for("update");
    if (!target) return;

    const [held] = await tx
      .select({ id: storageContracts.id })
      .from(storageContracts)
      .where(
        and(
          eq(storageContracts.userId, user.id),
          eq(storageContracts.vehicleId, parsed.data),
          /* Only a contract that has the tires on a rack blocks removal: a
             completed, expired or cancelled one keeps its record either way
             (its vehicle_id is ON DELETE SET NULL). */
          inArray(storageContracts.status, [...STORAGE_OCCUPYING_STATUSES]),
        ),
      )
      .limit(1);
    if (held) return;

    const [removed] = await tx
      .delete(vehicles)
      .where(and(eq(vehicles.id, parsed.data), eq(vehicles.userId, user.id)))
      .returning({ isDefault: vehicles.isDefault });

    /* Deleting the default would leave an account with vehicles and no default,
       which every screen that reads "the default" then has to special-case. */
    if (removed?.isDefault) {
      const [next] = await tx
        .select({ id: vehicles.id })
        .from(vehicles)
        .where(eq(vehicles.userId, user.id))
        .orderBy(desc(vehicles.updatedAt), desc(vehicles.id))
        .limit(1);
      if (next) {
        await tx
          .update(vehicles)
          .set({ isDefault: true, updatedAt: Date.now() })
          .where(and(eq(vehicles.id, next.id), eq(vehicles.userId, user.id)));
      }
    }
  });

  revalidatePath("/account/vehicles");
}

/* ───────────────────────────────────────────────────────────── addresses ── */

/** Ontario-shaped but not Ontario-only; the shop delivers nowhere yet. */
const POSTAL = /^[A-Za-z]\d[A-Za-z][ -]?\d[A-Za-z]\d$/;

const addressSchema = z.object({
  label: z.string().trim().max(40),
  line1: z.string().trim().min(3, "Street address?").max(120),
  line2: z.string().trim().max(120),
  city: z.string().trim().min(2, "Which city?").max(80),
  province: z.string().trim().min(2, "Which province?").max(30),
  postalCode: z
    .string()
    .trim()
    .refine((value) => POSTAL.test(value), "That does not look like a Canadian postal code."),
  phone: z.string().trim().max(40),
});

export async function saveAddressAction(
  _previous: GarageFormState,
  formData: FormData,
): Promise<GarageFormState> {
  const user = await requireUser();

  const echo = {
    label: text(formData, "label"),
    line1: text(formData, "line1"),
    line2: text(formData, "line2"),
    city: text(formData, "city"),
    province: text(formData, "province"),
    postalCode: text(formData, "postalCode"),
    phone: text(formData, "phone"),
  };

  const parsed = addressSchema.safeParse(echo);
  if (!parsed.success) {
    return fail(null, z.flattenError(parsed.error).fieldErrors, echo);
  }

  const data = parsed.data;
  const now = Date.now();
  const row = {
    label: data.label || null,
    line1: data.line1,
    line2: data.line2 || null,
    city: data.city,
    province: data.province.toUpperCase(),
    // Stored in the canonical "L3R 8E1" shape whatever was typed.
    postalCode: data.postalCode.toUpperCase().replace(/[ -]/g, "").replace(/^(.{3})(.{3})$/, "$1 $2"),
    phone: data.phone || null,
    updatedAt: now,
  };

  const editing = id.safeParse(text(formData, "addressId"));

  if (editing.success) {
    const changed = await db
      .update(addresses)
      .set(row)
      .where(and(eq(addresses.id, editing.data), eq(addresses.userId, user.id)))
      .returning({ id: addresses.id });
    if (changed.length === 0) return fail("That address is not on your account.", {});
    revalidatePath("/account/addresses");
    return ok("Saved.");
  }

  const existing = await db
    .select({ id: addresses.id })
    .from(addresses)
    .where(eq(addresses.userId, user.id));

  if (existing.length >= 8) {
    return fail("That is as many addresses as an account can hold. Remove one first.", {});
  }

  await db.insert(addresses).values({
    ...row,
    userId: user.id,
    isDefault: existing.length === 0,
    createdAt: now,
  });

  revalidatePath("/account/addresses");
  return ok("Added.");
}

export async function deleteAddressAction(formData: FormData): Promise<void> {
  const user = await requireUser();

  const parsed = id.safeParse(text(formData, "addressId"));
  if (!parsed.success) return;

  await db.transaction(async (tx) => {
    const [removed] = await tx
      .delete(addresses)
      .where(and(eq(addresses.id, parsed.data), eq(addresses.userId, user.id)))
      .returning({ isDefault: addresses.isDefault });

    if (removed?.isDefault) {
      const [next] = await tx
        .select({ id: addresses.id })
        .from(addresses)
        .where(eq(addresses.userId, user.id))
        .orderBy(desc(addresses.updatedAt), desc(addresses.id))
        .limit(1);
      if (next) {
        await tx
          .update(addresses)
          .set({ isDefault: true, updatedAt: Date.now() })
          .where(and(eq(addresses.id, next.id), eq(addresses.userId, user.id)));
      }
    }
  });

  revalidatePath("/account/addresses");
}

/** Exactly one default, changed in a transaction so there is never none or two. */
export async function setDefaultAddressAction(formData: FormData): Promise<void> {
  const user = await requireUser();

  const parsed = id.safeParse(text(formData, "addressId"));
  if (!parsed.success) return;

  const now = Date.now();
  await db.transaction(async (tx) => {
    const changed = await tx
      .update(addresses)
      .set({ isDefault: true, updatedAt: now })
      .where(and(eq(addresses.id, parsed.data), eq(addresses.userId, user.id)))
      .returning({ id: addresses.id });

    // Only clear the others once the intended row is known to be ours.
    if (changed.length > 0) {
      await tx
        .update(addresses)
        .set({ isDefault: false, updatedAt: now })
        .where(and(eq(addresses.userId, user.id), ne(addresses.id, parsed.data)));
    }
  });

  revalidatePath("/account/addresses");
}
