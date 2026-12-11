import "server-only";

import { and, eq, inArray, isNotNull, lt, ne, or, sql } from "drizzle-orm";

import {
  affected,
  authTokens,
  cartLines,
  carts,
  chatConversations,
  db,
  jobRuns,
  kaissaSyncRuns,
  orders,
  sessions,
} from "@/db";
import { purgeSentBodies } from "@/lib/email/outbox";
import { log } from "@/lib/platform/log";
import { purgeExpired } from "@/lib/platform/rate-limit";

import { daysAgo, retentionPolicy } from "./retention-policy";
import type { JobContext, JobResult } from "./run";

/**
 * The nightly retention pass (P-058). Every period comes from
 * ./retention-policy; nothing here decides how long anything is kept.
 *
 * Each step is independent and idempotent: one that fails is logged and
 * counted, the rest still run, and the run is recorded `failed` so the
 * heartbeat shows it. Running twice deletes nothing twice.
 *
 * What it does, in order:
 *   1. carts stuck in `checking_out` by a checkout that died -> released
 *   2. active carts idle past the limit -> `abandoned`
 *   3. abandoned and converted carts past the limit -> deleted (lines cascade)
 *   4. assistant conversations past the limit -> deleted (messages cascade)
 *   5. sent and given-up email bodies past the limit -> placeholder
 *   6. spent or expired one-time tokens past the limit -> deleted
 *   7. expired sessions -> deleted
 *   8. rate-limit windows that have ended -> deleted
 *   9. old job and sync run rows -> deleted
 */

export type RetentionReport = {
  cartsReleased: number;
  cartsConvertedOnRelease: number;
  cartsAbandoned: number;
  cartsDeleted: number;
  chatConversationsDeleted: number;
  emailBodiesPurged: number;
  authTokensDeleted: number;
  sessionsDeleted: number;
  rateLimitsDeleted: number;
  jobRunsDeleted: number;
  syncRunsDeleted: number;
  /** Names of steps that threw. */
  failedSteps: string[];
  /** Steps not reached before the deadline. */
  skippedSteps: string[];
};

export async function runRetention(options: { now?: number; deadline?: number } = {}): Promise<RetentionReport> {
  const now = options.now ?? Date.now();
  const deadline = options.deadline ?? Number.POSITIVE_INFINITY;
  const policy = retentionPolicy();
  const report: RetentionReport = {
    cartsReleased: 0,
    cartsConvertedOnRelease: 0,
    cartsAbandoned: 0,
    cartsDeleted: 0,
    chatConversationsDeleted: 0,
    emailBodiesPurged: 0,
    authTokensDeleted: 0,
    sessionsDeleted: 0,
    rateLimitsDeleted: 0,
    jobRunsDeleted: 0,
    syncRunsDeleted: 0,
    failedSteps: [],
    skippedSteps: [],
  };

  const step = async (name: string, work: () => Promise<void>): Promise<void> => {
    if (Date.now() >= deadline) {
      report.skippedSteps.push(name);
      return;
    }
    try {
      await work();
    } catch (error) {
      report.failedSteps.push(name);
      log.error("retention.step_failed", error, { step: name });
    }
  };

  /* 1. A checkout claims its cart (`checking_out`) so two tabs cannot place it
     twice, and releases it when it ends. A checkout killed mid-flight never
     releases it, and the customer's basket silently disappears (P-035). Past
     the stale limit the claim is certainly dead. If checkout had recorded the
     order it made (converted_order_id) and that order stands, the cart is
     finished — converted, never offered for a second order; otherwise it is
     given back to the customer. */
  await step("release_checkout_claims", async () => {
    const staleBefore = now - policy.checkoutClaimStaleMs;
    const stale = and(
      eq(carts.status, "checking_out"),
      lt(sql`coalesce(${carts.checkoutClaimedAt}, ${carts.updatedAt})`, staleBefore),
    );
    const converted = await db
      .update(carts)
      .set({ status: "converted", checkoutClaimedAt: null, updatedAt: now })
      .where(
        and(
          stale,
          isNotNull(carts.convertedOrderId),
          sql`exists (select 1 from ${orders} where ${orders.id} = ${carts.convertedOrderId} and ${orders.status} <> 'cancelled')`,
        ),
      )
      .returning({ id: carts.id });
    report.cartsConvertedOnRelease = affected(converted);

    const released = await db
      .update(carts)
      .set({ status: "active", checkoutClaimedAt: null, convertedOrderId: null, updatedAt: now })
      .where(stale)
      .returning({ id: carts.id });
    report.cartsReleased = affected(released);
  });

  /* 2. Idle active carts. Marking them keeps the delete below to one rule.
     "Idle" means neither the cart nor any of its lines changed: adding a tire
     or changing a quantity touches only cart_lines.updated_at, and a seasonal
     shopper's basket (the cookie lives 180 days) must not vanish the day
     after they edited it. Only `active` carts are editable, so the delete
     step below needs no such guard. */
  await step("abandon_idle_carts", async () => {
    const idleBefore = daysAgo(now, policy.cartAbandonAfterDays);
    const abandoned = await db
      .update(carts)
      .set({ status: "abandoned", updatedAt: now })
      .where(
        and(
          eq(carts.status, "active"),
          lt(carts.updatedAt, idleBefore),
          sql`not exists (select 1 from ${cartLines} where ${cartLines.cartId} = ${carts.id} and ${cartLines.updatedAt} >= ${idleBefore})`,
        ),
      )
      .returning({ id: carts.id });
    report.cartsAbandoned = affected(abandoned);
  });

  /* 3. A finished cart is only a copy of what the order (or nobody) kept. Its
     lines go with it (ON DELETE CASCADE). */
  await step("delete_old_carts", async () => {
    const deleted = await db
      .delete(carts)
      .where(
        and(
          inArray(carts.status, ["abandoned", "converted"]),
          lt(carts.updatedAt, daysAgo(now, policy.cartDeleteAfterDays)),
        ),
      )
      .returning({ id: carts.id });
    report.cartsDeleted = affected(deleted);
  });

  /* 4. Visitors type names, plates and phone numbers into the assistant.
     Messages go with their conversation (ON DELETE CASCADE). */
  await step("delete_old_chats", async () => {
    const deleted = await db
      .delete(chatConversations)
      .where(lt(chatConversations.lastMessageAt, daysAgo(now, policy.chatDays)))
      .returning({ id: chatConversations.id });
    report.chatConversationsDeleted = affected(deleted);
  });

  /* 5. The row stays as the record that the email went; the body — names,
     phones, addresses, order lines — goes. */
  await step("purge_email_bodies", async () => {
    report.emailBodiesPurged = await purgeSentBodies({ olderThanDays: policy.emailBodyDays, now });
  });

  // 6. A spent or expired token is worthless to the customer and only a record of who asked.
  await step("delete_spent_tokens", async () => {
    const cutoff = daysAgo(now, policy.authTokenDays);
    const deleted = await db
      .delete(authTokens)
      .where(or(and(isNotNull(authTokens.usedAt), lt(authTokens.usedAt, cutoff)), lt(authTokens.expiresAt, cutoff)))
      .returning({ id: authTokens.id });
    report.authTokensDeleted = affected(deleted);
  });

  // 7. An expired session can never be used again; keeping it keeps the IP and device.
  await step("delete_expired_sessions", async () => {
    const deleted = await db
      .delete(sessions)
      .where(lt(sessions.expiresAt, daysAgo(now, policy.sessionGraceDays)))
      .returning({ id: sessions.id });
    report.sessionsDeleted = affected(deleted);
  });

  await step("delete_ended_rate_limits", async () => {
    report.rateLimitsDeleted = await purgeExpired(now);
  });

  /* 9. Heartbeats are only interesting recently. A running row is the lease
     and is never touched here; the job runner expires dead ones. */
  await step("delete_old_run_rows", async () => {
    const jobs = await db
      .delete(jobRuns)
      .where(and(ne(jobRuns.status, "running"), lt(jobRuns.startedAt, daysAgo(now, policy.jobRunDays))))
      .returning({ id: jobRuns.id });
    report.jobRunsDeleted = affected(jobs);
    // Listings keep their sync_run_id, which is deliberately not a foreign key.
    const syncs = await db
      .delete(kaissaSyncRuns)
      .where(and(ne(kaissaSyncRuns.status, "running"), lt(kaissaSyncRuns.startedAt, daysAgo(now, policy.syncRunDays))))
      .returning({ id: kaissaSyncRuns.id });
    report.syncRunsDeleted = affected(syncs);
  });

  return report;
}

export async function retentionJob(context: JobContext): Promise<JobResult> {
  const report = await runRetention({ deadline: context.deadline });
  const { failedSteps, skippedSteps, ...counts } = report;
  const summary = Object.entries(counts)
    .filter(([, value]) => value > 0)
    .map(([key, value]) => `${key} ${value}`)
    .join(", ");
  const problems = [
    failedSteps.length > 0 ? `failed: ${failedSteps.join(" ")}` : "",
    skippedSteps.length > 0 ? `not reached: ${skippedSteps.join(" ")}` : "",
  ]
    .filter(Boolean)
    .join("; ");
  return {
    status: failedSteps.length > 0 || skippedSteps.length > 0 ? "failed" : "ok",
    detail: [summary || "nothing due", problems].filter(Boolean).join("; "),
    data: { ...counts, failedSteps: failedSteps.length, skippedSteps: skippedSteps.length },
  };
}
