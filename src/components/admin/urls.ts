/**
 * Query-string plumbing for the list pages.
 *
 * Filters, sorting and paging all live in the URL rather than in component
 * state, so a filtered view is a link: the owner can bookmark "cancelled orders
 * over $500 in August", paste it to the counter, and the back button behaves.
 * Everything below just merges a patch into the params already there and drops
 * anything that has fallen back to its default.
 */

export type ParamMap = Record<string, string | number | undefined | null>;

export function buildHref(path: string, params: ParamMap): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value == null) continue;
    const text = String(value).trim();
    if (text === "") continue;
    search.set(key, text);
  }
  const query = search.toString();
  return query === "" ? path : `${path}?${query}`;
}

export function mergeHref(path: string, current: ParamMap, patch: ParamMap): string {
  return buildHref(path, { ...current, ...patch });
}

/** First value only — the admin never uses repeated params. */
export function readParam(
  params: Record<string, string | string[] | undefined>,
  key: string,
  fallback = "",
): string {
  const value = params[key];
  if (Array.isArray(value)) return value[0] ?? fallback;
  return value ?? fallback;
}

export function readPage(params: Record<string, string | string[] | undefined>): number {
  const parsed = Number(readParam(params, "page", "1"));
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 1;
}

/** Narrow a raw param to one of a known set, so it can never reach SQL unvetted. */
export function readEnum<T extends string>(
  params: Record<string, string | string[] | undefined>,
  key: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const value = readParam(params, key);
  return (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}
