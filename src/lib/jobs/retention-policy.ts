/**
 * How long the shop keeps each kind of record — every period in one place
 * (P-058), so the privacy notice can be written from this file and checked
 * against it.
 *
 * PIPEDA principle 4.5: personal information is kept only as long as it is
 * needed for the purpose it was collected for. The defaults below are the
 * owner decisions recorded for launch; the two a shop is most likely to want
 * to tune are read from the environment.
 *
 * ── NEVER DELETED HERE ──────────────────────────────────────────────────────
 * Orders, order lines and discounts, payments, refunds, the audit log,
 * inventory movements, consent events and storage contracts. They are the
 * shop's financial and legal record: the CRA expects books and records for
 * six years after the tax year they relate to (Income Tax Act s.230, Excise
 * Tax Act s.286), and consent evidence has to outlive the consent. Account
 * closure de-identifies an order's contact fields instead of deleting it
 * (orders.personal_data_erased_at).
 * ────────────────────────────────────────────────────────────────────────────
 *
 * No imports: safe to read from a page that shows the policy.
 */

const DAY_MS = 86_400_000;

export type RetentionPolicy = {
  /** Assistant conversations, by last message. CHAT_RETENTION_DAYS, default 90. */
  chatDays: number;
  /** Bodies of sent and given-up email, replaced with a placeholder. The row (who, when, what about) stays. */
  emailBodyDays: number;
  /** Spent or expired reset / verification / invite / email-change tokens. */
  authTokenDays: number;
  /** Sessions are deleted as soon as they expire; they are credentials, not records. */
  sessionGraceDays: number;
  /** An active cart untouched this long is marked abandoned. */
  cartAbandonAfterDays: number;
  /** An abandoned or converted cart is deleted this long after it last changed. */
  cartDeleteAfterDays: number;
  /** A checkout lock older than this belongs to a checkout that died; the cart is released. */
  checkoutClaimStaleMs: number;
  /** Scheduled-job run rows (heartbeats). */
  jobRunDays: number;
  /** Catalogue sync run rows. */
  syncRunDays: number;
};

/** A whole number of days in [1, 3650] from the environment, or the default. */
function days(name: string, fallback: number): number {
  const raw = (process.env[name] ?? "").trim();
  if (raw === "") return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1 && value <= 3650 ? value : fallback;
}

export function retentionPolicy(): RetentionPolicy {
  return {
    chatDays: days("CHAT_RETENTION_DAYS", 90),
    emailBodyDays: days("EMAIL_BODY_RETENTION_DAYS", 90),
    authTokenDays: 7,
    sessionGraceDays: 0,
    cartAbandonAfterDays: 90,
    cartDeleteAfterDays: 90,
    checkoutClaimStaleMs: 15 * 60_000,
    jobRunDays: 30,
    syncRunDays: 180,
  };
}

/** Problems with the retention settings, for the boot check. Never fatal outside production. */
export function retentionPolicyProblems(): string[] {
  const problems: string[] = [];
  for (const name of ["CHAT_RETENTION_DAYS", "EMAIL_BODY_RETENTION_DAYS"]) {
    const raw = (process.env[name] ?? "").trim();
    if (raw === "") continue;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1 || value > 3650) {
      problems.push(`${name} must be a whole number of days between 1 and 3650; the default is being used.`);
    }
  }
  return problems;
}

export function daysAgo(now: number, count: number): number {
  return now - count * DAY_MS;
}
