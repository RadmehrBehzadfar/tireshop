/**
 * Driver-agnostic access to raw query results.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 * The app runs on two Postgres drivers: postgres-js against Supabase, and
 * PGlite for local development, the demo and the test suite. They agree on
 * everything the query builder returns, and disagree on two raw shapes:
 *
 *                               postgres-js          PGlite
 *   db.execute(sql`...`)        an array of rows     { rows: [...] }
 *   update()/delete() result    a RowList, .count    { affectedRows }
 *
 * Code that reads either raw shape works in one environment and silently
 * breaks in the other. So the rule, enforced in review: raw SQL results go
 * through `rows()`/`firstRow()`, and "did the conditional write land?" is
 * always answered with `.returning({ id })` and `affected()` — never with a
 * driver's own count field.
 *
 * ── THE OTHER HAZARD, WHICH THIS CANNOT FIX ─────────────────────────────────
 * Postgres returns `count(*)` and `sum(integer)` as bigint, and `sum(bigint)`
 * and `avg()` as numeric. The client registers a bigint -> Number parser so
 * the first two arrive as numbers on both drivers; numeric still arrives as a
 * STRING, and `"5" + "3"` is "53". Cast in SQL: `sum(x)::bigint`,
 * `avg(x)::float8`. Never add or compare an aggregate you did not cast.
 * ────────────────────────────────────────────────────────────────────────────
 */

/** The rows of a `db.execute(sql...)` result, whichever driver produced it. */
export function rows<T = Record<string, unknown>>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}

/** The first row of a raw result, or undefined. */
export function firstRow<T = Record<string, unknown>>(result: unknown): T | undefined {
  return rows<T>(result)[0];
}

/**
 * How many rows a conditional write touched.
 *
 * Takes the array from `.returning({ id: table.id })`, which both drivers
 * return identically. That is the whole point: `affected(await
 * db.update(t).set(...).where(and(eq(t.id, id), eq(t.status, "active")))
 * .returning({ id: t.id })) === 0` means the guard refused, on every driver.
 */
export function affected(returned: readonly unknown[]): number {
  return returned.length;
}
