/**
 * Which kind of demo this deployment is, if any. No imports, so the database
 * client, the Kaissa config and the settings module can all ask without
 * importing each other.
 *
 *   DEMO_MODE=1, no DATABASE_URL       "memory"   PGlite in memory, loaded from the
 *                                                 seeded snapshot. Every server
 *                                                 instance has its own copy, and it
 *                                                 resets when the instance does.
 *                                                 For a laptop or a quick preview.
 *   DEMO_MODE=shared + DATABASE_URL    "shared"   A real Postgres holding seeded
 *                                                 demo data, shared by every visitor
 *                                                 and every server instance. The
 *                                                 hosted demo for the client.
 *   anything else                      null       Not a demo.
 *
 * Both demo kinds are explicit. A production deployment with a DATABASE_URL and
 * a stray DEMO_MODE=1 is NOT a demo: it is treated as production, which is the
 * safe mistake. "shared" has to be typed out deliberately.
 */

export type DemoKind = "memory" | "shared";

export function demoKind(env: NodeJS.ProcessEnv = process.env): DemoKind | null {
  const mode = (env.DEMO_MODE ?? "").trim();
  const hasUrl = Boolean((env.DATABASE_URL ?? "").trim());
  if (mode === "1" && !hasUrl) return "memory";
  if (mode === "shared" && hasUrl) return "shared";
  return null;
}
