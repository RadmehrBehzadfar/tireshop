#!/usr/bin/env node
/**
 * Fahrenheit Tire — the Kaissa job runner.
 *
 * Next has no scheduler, so the background half of the Kaissa integration
 * (docs/KAISSA_STOREFRONT_INTEGRATION.md sections 6.4 and 6.5) is driven from
 * outside by POSTing to the website's own job endpoints. In production this is
 * a cron entry or a systemd timer; in a demo it is this process.
 *
 *   KAISSA_JOBS_SECRET=... node scripts/kaissa-worker.mjs --base http://localhost:3000
 *
 * Schedule:
 *   retry-orders     every 60 seconds   resend orders Kaissa has not confirmed
 *   refresh-status   every 12 minutes   read back received / accepted orders
 *   sync-catalog     on start, then 03:00 local every day
 *
 * It logs counts, never anything from the request. It holds no secret of its
 * own: KAISSA_JOBS_SECRET comes from the environment and only ever leaves in
 * an Authorization header. A failed run is logged and the schedule carries on.
 *
 * Plain Node, no dependencies, so it runs anywhere the site does.
 */

const JOBS = {
  "retry-orders": { everyMs: 60_000, timeoutMs: 120_000 },
  "refresh-status": { everyMs: 12 * 60_000, timeoutMs: 120_000 },
  "sync-catalog": { dailyAtHour: 3, timeoutMs: 15 * 60_000 },
};

function parseArgs(argv) {
  const args = { base: "http://localhost:3000", once: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--base") args.base = argv[++i] ?? args.base;
    else if (arg.startsWith("--base=")) args.base = arg.slice("--base=".length);
    else if (arg === "--once") args.once = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else {
      console.error(`unknown argument: ${arg}`);
      args.help = true;
    }
  }
  args.base = args.base.replace(/\/+$/, "");
  return args;
}

const USAGE = `
  Kaissa job runner

    node scripts/kaissa-worker.mjs [--base http://localhost:3000] [--once]

    --base   the website's origin. Default http://localhost:3000
    --once   run each job once, print the counts and exit

  KAISSA_JOBS_SECRET must be set, and must match the website's.
`;

const clock = () =>
  new Date().toLocaleTimeString("en-CA", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });

function log(message) {
  console.log(`[${clock()}] ${message}`);
}

/** Counts only: numbers, booleans and short status words. Never a body, never a header. */
function summarise(payload) {
  if (payload == null || typeof payload !== "object") return "";
  const parts = [];
  for (const [key, value] of Object.entries(payload)) {
    if (key === "ok" || key === "job" || key === "ms") continue;
    if (typeof value === "number" || typeof value === "boolean") parts.push(`${key}=${value}`);
    else if (typeof value === "string" && value.length <= 80) parts.push(`${key}=${value}`);
  }
  return parts.join(" ");
}

async function runJob(name, { base, secret }) {
  const { timeoutMs } = JOBS[name];
  const startedAt = Date.now();
  try {
    const response = await fetch(`${base}/api/jobs/kaissa/${name}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const payload = await response.json().catch(() => null);
    const ms = Date.now() - startedAt;

    if (!response.ok) {
      const detail = payload && typeof payload === "object" ? summarise(payload) : "";
      log(`${name} failed: HTTP ${response.status} ${detail}`.trim());
      return false;
    }
    log(`${name} ok ${summarise(payload)} (${ms}ms)`.replace(/\s+/g, " "));
    return true;
  } catch (error) {
    // A dead website or a slow job must not stop the schedule.
    const reason = error instanceof Error ? error.name : "error";
    log(`${name} failed: ${reason} after ${Date.now() - startedAt}ms`);
    return false;
  }
}

/** One job at a time: a slow catalogue sync must not have two copies running. */
function serialise(name, context) {
  let running = false;
  return async () => {
    if (running) {
      log(`${name} skipped: the previous run has not finished`);
      return;
    }
    running = true;
    try {
      await runJob(name, context);
    } finally {
      running = false;
    }
  };
}

/** Milliseconds until the next local `hour`:00:00. */
function msUntilHour(hour, now = new Date()) {
  const next = new Date(now);
  next.setHours(hour, 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }

  const secret = (process.env.KAISSA_JOBS_SECRET ?? "").trim();
  if (secret === "") {
    console.error("KAISSA_JOBS_SECRET is not set. The website's job endpoints would refuse every request.");
    process.exitCode = 1;
    return;
  }

  const context = { base: args.base, secret };
  const retryOrders = serialise("retry-orders", context);
  const refreshStatus = serialise("refresh-status", context);
  const syncCatalog = serialise("sync-catalog", context);

  if (args.once) {
    log(`one pass against ${args.base}`);
    // Reported through the exit code, so a cron entry can notice.
    let allWell = await runJob("sync-catalog", context);
    allWell = (await runJob("retry-orders", context)) && allWell;
    allWell = (await runJob("refresh-status", context)) && allWell;
    if (!allWell) process.exitCode = 1;
    return;
  }

  log(`watching ${args.base}`);
  log(
    `retry-orders every ${JOBS["retry-orders"].everyMs / 1000}s · ` +
      `refresh-status every ${JOBS["refresh-status"].everyMs / 60_000}min · ` +
      `sync-catalog on start and at 0${JOBS["sync-catalog"].dailyAtHour}:00`,
  );

  const timers = new Set();
  const every = (ms, fn) => {
    const timer = setInterval(() => void fn(), ms);
    timers.add(timer);
  };

  every(JOBS["retry-orders"].everyMs, retryOrders);
  every(JOBS["refresh-status"].everyMs, refreshStatus);

  const scheduleDailySync = () => {
    const wait = msUntilHour(JOBS["sync-catalog"].dailyAtHour);
    const timer = setTimeout(() => {
      timers.delete(timer);
      void syncCatalog().finally(scheduleDailySync);
    }, wait);
    timers.add(timer);
    log(`next catalogue sync in ${Math.round(wait / 60_000)} minutes`);
  };

  await syncCatalog();
  scheduleDailySync();
  await retryOrders();

  let stopping = false;
  const stop = (signal) => {
    if (stopping) return;
    stopping = true;
    for (const timer of timers) {
      clearInterval(timer);
      clearTimeout(timer);
    }
    timers.clear();
    log(`${signal}: stopping`);
    // Nothing is left holding the loop open, so the process exits on its own
    // once a job in flight finishes.
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
}

main().catch((error) => {
  console.error("[kaissa-worker] stopped:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
