"use server";

/**
 * Cart server actions.
 *
 * Every one of these is the only way the browser is allowed to change a
 * basket: validate with zod at the boundary, mutate through `cart.ts`,
 * revalidate, and hand back the freshly priced cart so the caller can render
 * without a second round trip.
 *
 * Each action comes in two shapes:
 *
 *   xAction(input)          — typed, for `useTransition` / `startTransition`
 *   xFormAction(formData)   — the same thing off a plain `<form action={…}>`,
 *                             so the cart still works with JavaScript off.
 *                             That is not a purity exercise: it is the shop's
 *                             own tablet on a bad LTE connection in the bay.
 */

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { FULFILMENT_MODES } from "@/db";

import {
  MAX_LINE_QTY,
  addToCart,
  applyCouponCode,
  clearCart,
  getCart,
  removeCouponCode,
  removeLine,
  setFulfilment,
  setLineQty,
  setVehicle,
  type CartMutationResult,
} from "./cart";

/* ────────────────────────────────────────────────────────────────────────────
   Input schemas
   ──────────────────────────────────────────────────────────────────────────*/

const skuSchema = z.string().trim().min(1).max(64);
const qtySchema = z.coerce.number().int().min(0).max(MAX_LINE_QTY);

const addSchema = z
  .object({
    productId: z.coerce.number().int().positive().optional(),
    sku: skuSchema.optional(),
    qty: z.coerce.number().int().min(1).max(MAX_LINE_QTY).default(1),
  })
  .refine((value) => value.productId != null || value.sku != null, {
    message: "Pass a productId or a sku.",
  });

const setQtySchema = z.object({ sku: skuSchema, qty: qtySchema });
const skuOnlySchema = z.object({ sku: skuSchema });
const codeSchema = z.object({ code: z.string().trim().min(1).max(32) });
const fulfilmentSchema = z.object({ fulfilment: z.enum(FULFILMENT_MODES) });
const vehicleSchema = z.object({
  vehicleId: z.union([z.coerce.number().int().positive(), z.null()]).optional(),
});

/**
 * Revalidate everything a cart change can be seen from: the cart page, the
 * checkout summary, and the count in the header, which sits in the layout.
 */
function revalidateCart(): void {
  revalidatePath("/", "layout");
}

async function failure(message: string): Promise<CartMutationResult> {
  return { ok: false, message, cart: await getCart() };
}

function firstIssue(error: z.ZodError): string {
  return error.issues[0]?.message ?? "That request did not look right.";
}

/* ────────────────────────────────────────────────────────────────────────────
   Actions
   ──────────────────────────────────────────────────────────────────────────*/

export async function addToCartAction(input: {
  productId?: number;
  sku?: string;
  qty?: number;
}): Promise<CartMutationResult> {
  const parsed = addSchema.safeParse(input);
  if (!parsed.success) return failure(firstIssue(parsed.error));

  const result = await addToCart(parsed.data);
  revalidateCart();
  return result;
}

export async function setLineQtyAction(input: {
  sku: string;
  qty: number;
}): Promise<CartMutationResult> {
  const parsed = setQtySchema.safeParse(input);
  if (!parsed.success) return failure(firstIssue(parsed.error));

  const result = await setLineQty(parsed.data.sku, parsed.data.qty);
  revalidateCart();
  return result;
}

export async function removeLineAction(input: { sku: string }): Promise<CartMutationResult> {
  const parsed = skuOnlySchema.safeParse(input);
  if (!parsed.success) return failure(firstIssue(parsed.error));

  const result = await removeLine(parsed.data.sku);
  revalidateCart();
  return result;
}

export async function applyCodeAction(input: { code: string }): Promise<CartMutationResult> {
  const parsed = codeSchema.safeParse(input);
  if (!parsed.success) return failure("Enter a promotion code.");

  const result = await applyCouponCode(parsed.data.code);
  revalidateCart();
  return result;
}

export async function removeCodeAction(input: { code: string }): Promise<CartMutationResult> {
  const parsed = codeSchema.safeParse(input);
  if (!parsed.success) return failure("Enter a promotion code.");

  const result = await removeCouponCode(parsed.data.code);
  revalidateCart();
  return result;
}

export async function setFulfilmentAction(input: {
  fulfilment: (typeof FULFILMENT_MODES)[number];
}): Promise<CartMutationResult> {
  const parsed = fulfilmentSchema.safeParse(input);
  if (!parsed.success) return failure("Pick a fulfilment option.");

  const result = await setFulfilment(parsed.data.fulfilment);
  revalidateCart();
  return result;
}

export async function setVehicleAction(input: {
  vehicleId?: number | null;
}): Promise<CartMutationResult> {
  const parsed = vehicleSchema.safeParse(input);
  if (!parsed.success) return failure("Pick a vehicle.");

  const result = await setVehicle(parsed.data.vehicleId ?? null);
  revalidateCart();
  return result;
}

export async function clearCartAction(): Promise<CartMutationResult> {
  const result = await clearCart();
  revalidateCart();
  return result;
}

/** Re-price without changing anything. Used after a sign-in or a tab refocus. */
export async function refreshCartAction(): Promise<CartMutationResult> {
  return { ok: true, message: null, cart: await getCart() };
}

/* ────────────────────────────────────────────────────────────────────────────
   FormData variants — no-JavaScript fallbacks
   ──────────────────────────────────────────────────────────────────────────*/

function field(formData: FormData, name: string): string | undefined {
  const value = formData.get(name);
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

export async function addToCartFormAction(formData: FormData): Promise<CartMutationResult> {
  return addToCartAction({
    productId: field(formData, "productId") ? Number(field(formData, "productId")) : undefined,
    sku: field(formData, "sku"),
    qty: field(formData, "qty") ? Number(field(formData, "qty")) : 1,
  });
}

export async function setLineQtyFormAction(formData: FormData): Promise<CartMutationResult> {
  return setLineQtyAction({
    sku: field(formData, "sku") ?? "",
    qty: Number(field(formData, "qty") ?? 0),
  });
}

export async function removeLineFormAction(formData: FormData): Promise<CartMutationResult> {
  return removeLineAction({ sku: field(formData, "sku") ?? "" });
}

export async function applyCodeFormAction(formData: FormData): Promise<CartMutationResult> {
  return applyCodeAction({ code: field(formData, "code") ?? "" });
}

export async function removeCodeFormAction(formData: FormData): Promise<CartMutationResult> {
  return removeCodeAction({ code: field(formData, "code") ?? "" });
}

export async function setFulfilmentFormAction(formData: FormData): Promise<CartMutationResult> {
  const value = field(formData, "fulfilment") ?? "install";
  return setFulfilmentAction({
    fulfilment: value as (typeof FULFILMENT_MODES)[number],
  });
}
