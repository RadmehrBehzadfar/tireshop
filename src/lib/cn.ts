export type ClassValue = string | number | false | null | undefined;

/**
 * Joins class-name fragments, dropping falsy ones so conditional classes read
 * inline. Deliberately not a Tailwind-aware merger — the primitives resolve
 * conflicting utilities themselves (via variant/kind props) rather than relying
 * on a caller's class winning a specificity race, which keeps this dependency-free.
 */
export function cn(...parts: ClassValue[]): string {
  return parts.filter(Boolean).join(" ");
}
