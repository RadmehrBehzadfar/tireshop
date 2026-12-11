import type { Instrumentation } from "next";

/**
 * Runs once when a server instance starts, before it serves anything.
 *
 * 1. Wraps console.error/console.warn so a raw query error (SQL, bound
 *    parameters, Postgres' quoted row values) cannot reach the log through
 *    them, including the copy Next itself prints for an uncaught error
 *    (installConsoleScrubber in src/lib/platform/report.ts).
 * 2. Installs the error reporter (src/lib/platform/report.ts) when SENTRY_DSN
 *    is set. Next compiles this file as a separate entry, so the app's route
 *    handlers, server actions and jobs run against a different copy of log.ts
 *    from the one imported here, and setErrorReporter() in this copy does not
 *    reach them. The reporter is therefore also published on globalThis, and
 *    a console.error bridge hands it every log.error line from any copy —
 *    see "WHY GLOBALTHIS, AND WHY THE CONSOLE" in report.ts.
 * 3. Runs the production boot check (src/lib/platform/boot.ts) and THROWS when
 *    anything is missing. Next caches the failed registration and answers
 *    every request with an error, which is the point: a live shop without its
 *    Kaissa key, email provider or real phone number must not take orders.
 *    The thrown message lists every problem, so the first log line after a
 *    bad deploy says exactly what to set.
 *
 * Never runs during `next build` (Next skips it in the build phase), so the
 * build, which runs with every secret stripped (scripts/build.mjs), is not
 * refused for lacking them.
 *
 * The work lives behind dynamic imports gated on the Node.js runtime: this
 * file is also compiled for the edge runtime if anything ever uses it, and the
 * database drivers the checks reach cannot be bundled there.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  const { installConsoleScrubber, installErrorReporter } = await import("@/lib/platform/report");
  const { assertBootable } = await import("@/lib/platform/boot");
  const { log } = await import("@/lib/platform/log");

  installConsoleScrubber();
  const reporter = installErrorReporter();

  // Throws in production when the deployment is not configured. Deliberately not caught.
  const report = assertBootable();

  /* A shared demo runs only against a database the demo seed stamped. One
     copied DEMO_MODE=shared on the real shop must not open a public mailbox of
     its customers' reset links (src/lib/platform/demo-database.ts). */
  const { demoKind } = await import("@/lib/platform/demo-mode");
  if (demoKind() === "shared") {
    const { isStampedDemoDatabase } = await import("@/lib/platform/demo-database");
    const { BootRefusedError } = await import("@/lib/platform/boot");
    if (!(await isStampedDemoDatabase())) {
      throw new BootRefusedError([
        "DEMO_MODE=shared, but DATABASE_URL is not a seeded demo database. A shared demo only runs against the database npm run db:seed-demo filled. If this is the real shop, remove DEMO_MODE.",
      ]);
    }
  }

  for (const warning of [...report.warnings, ...(reporter.problem ? [reporter.problem] : [])]) {
    log.warn("boot.warning", { detail: warning });
  }
  if (!report.enforced && report.problems.length > 0) {
    // Development and preview: say what production would refuse, then carry on.
    for (const problem of report.problems) log.warn("boot.would_refuse", { environment: report.environment, detail: problem });
  }
  log.info("boot.ready", {
    environment: report.environment,
    errorReporting: reporter.reporting,
    problems: report.problems.length,
    warnings: report.warnings.length,
  });
}

/**
 * Every uncaught server error: rendering, route handlers, server actions and
 * the proxy. Logged through log.error, which reduces it to a SafeError (no
 * query parameters, no row values) and hands that to the reporter. Next prints
 * its own line for the same error; the console scrubber installed in
 * register() is what keeps the query's values out of that one.
 *
 * The request's path is NOT logged: it can carry a reset token (/reset/<token>)
 * or an email address in the query string. The route's file path
 * ("/reset/[token]") identifies the page without the data in it.
 */
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { log } = await import("@/lib/platform/log");
  const { flushReports } = await import("@/lib/platform/report");

  const digest =
    typeof error === "object" && error !== null && "digest" in error ? String((error as { digest: unknown }).digest) : undefined;

  log.error("request.unhandled", error, {
    method: request.method,
    routePath: context.routePath,
    routeType: context.routeType,
    renderSource: "renderSource" in context ? context.renderSource : undefined,
    digest,
  });
  // The function may be frozen as soon as this returns; let the report get out first.
  await flushReports();
};
