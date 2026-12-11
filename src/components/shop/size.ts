/**
 * Tire size parsing — pure, client-safe.
 *
 * Lives apart from catalogue.ts, which reads the database: the finder and the
 * header size search both need to understand a size in the browser, and
 * importing catalogue.ts from a client component would drag the database
 * driver into the bundle. catalogue.ts re-exports normaliseSize from here.
 */

/**
 * Forgiving on purpose. People type what they half-remember from the sidewall:
 * "225/65R17", "225 65 17", "225-65-17", "2256517", "P225/65ZR17", or copy the
 * whole line — "225/65R17 102H XL", "225/65R17 102V M+S", "LT245/75R17 121/118S".
 * All of those mean one size, and the catalogue keys it as "225/65R17".
 */
export function normaliseSize(input: string): string | null {
  /* Read the three dimensions off the front and ignore whatever follows them:
     the load index and speed rating, and the markings that sit beside the size
     on a real tire (XL, M+S, 3PMSF, LT). Stripping suffixes one pattern at a
     time failed on combinations like "102H XL". The lookahead stops a longer
     run of digits being misread as a two-digit rim. Ignoring the tail also
     keeps a size valid while someone is part-way through typing its load index. */
  const match =
    /^(?:P|LT)?\s*(\d{3})\s*[/\-.\s]?\s*(\d{2})\s*[/\-.\s]?\s*(?:Z?R|D|-)?\s*(\d{2})(?![0-9])/.exec(
      input.trim().toUpperCase(),
    );
  if (!match) return null;

  const [, width, aspect, rim] = match;
  const w = Number(width);
  const a = Number(aspect);
  const r = Number(rim);
  // Reject shapes that parse but are not tires, so a typo gets a useful message
  // instead of an empty result page.
  if (w < 125 || w > 395 || a < 25 || a > 85 || r < 13 || r > 24) return null;

  return `${width}/${aspect}R${rim}`;
}

export type SizeExplanation = {
  width: number;
  aspect: number;
  rim: number;
  /** "225 mm wide, sidewall 65% of the width, fits a 17-inch wheel" */
  sentence: string;
};

/** A size read back in plain words, so a shopper can check they typed it right. */
export function explainSize(code: string): SizeExplanation | null {
  const normal = normaliseSize(code);
  if (!normal) return null;
  const match = /^(\d{3})\/(\d{2})R(\d{2})$/.exec(normal);
  if (!match) return null;
  const width = Number(match[1]);
  const aspect = Number(match[2]);
  const rim = Number(match[3]);
  return {
    width,
    aspect,
    rim,
    sentence: `${width} mm wide, sidewall ${aspect}% of the width, fits a ${rim}-inch wheel`,
  };
}
