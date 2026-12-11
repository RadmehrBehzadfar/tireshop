/**
 * The scheduler's bearer secret, in one place.
 *
 * Vercel Cron sends `Authorization: Bearer ${CRON_SECRET}` on every scheduled
 * request, so CRON_SECRET is the one variable every job route checks. It is
 * read at call time, never at import, so a test (or a rotated secret on a warm
 * instance) sees the current value.
 *
 * No imports: config modules on both sides of the app read it without pulling
 * the job runner, and therefore the database, in behind them.
 */

/**
 * A secret shorter than this is treated as unset (P-083). `openssl rand -hex
 * 32` gives 64 characters (256 bits); anything a person typed is likely much
 * weaker, and these endpoints resend orders and capture money.
 */
export const CRON_SECRET_MIN_LENGTH = 32;

/** CRON_SECRET when it is long enough to trust, otherwise null. Never render it. */
export function cronSecret(): string | null {
  const secret = (process.env.CRON_SECRET ?? "").trim();
  return secret.length >= CRON_SECRET_MIN_LENGTH ? secret : null;
}

/**
 * What is wrong with CRON_SECRET, as sentences an operator can act on. For the
 * boot check and the admin integrations page. Never includes the value.
 */
export function cronSecretProblems(): string[] {
  const secret = (process.env.CRON_SECRET ?? "").trim();
  if (secret === "") {
    return [
      "CRON_SECRET is not set, so no scheduled job runs: no order retries, no email delivery, no retention. Generate one with `openssl rand -hex 32`.",
    ];
  }
  if (secret.length < CRON_SECRET_MIN_LENGTH) {
    return [
      `CRON_SECRET is shorter than ${CRON_SECRET_MIN_LENGTH} characters and is ignored, so no scheduled job runs. Generate one with \`openssl rand -hex 32\`.`,
    ];
  }
  return [];
}
