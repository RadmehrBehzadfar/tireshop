/**
 * The few bits of wording the finder builds out of data. Pure and client-safe.
 */

/** "Winter" → "winter", "All-weather" → "all-weather", "Highway LT" → "highway LT". */
export function categoryNoun(label: string): string {
  return label.replace(/^[A-Z](?=[a-z])/, (letter) => letter.toLowerCase());
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return count === 1 ? one : many;
}

/** ["year", "make", "model"] → "year, make and model". */
export function listWords(words: readonly string[]): string {
  if (words.length < 2) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}
