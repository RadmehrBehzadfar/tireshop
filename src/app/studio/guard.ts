import "server-only";

import { notFound } from "next/navigation";

import { requireRole } from "@/lib/auth/session";
import { isProduction } from "@/lib/platform/settings";

/**
 * The studio is developer tooling: it renders tire specs off the local disk
 * against `npm run dev`. On a live shop it has no job, and its output (off-rig
 * renders, arbitrary specs from the query string) is not something a customer
 * should be able to reach on the shop's own domain.
 *
 * So in any production-like build (`next start`, Vercel production) it does
 * not exist — a 404, exactly like a URL that was never there — unless
 * ENABLE_STUDIO=1 is set for a deliberate session, and even then only for the
 * owner. In development it is open, as before.
 */
export async function guardStudio(): Promise<void> {
  const productionBuild = process.env.NODE_ENV === "production" || isProduction();
  if (!productionBuild) return;
  if (process.env.ENABLE_STUDIO !== "1") notFound();
  await requireRole("owner");
}
