/**
 * Whether a link the assistant produced may be rendered as a link.
 *
 * ── THE SINGLE MOST SECURITY-RELEVANT LINE IN THE WIDGET ────────────────────
 * The assistant's output is attacker-influenced: a customer types into it, and
 * with a model attached, a crafted turn can talk the model into emitting more
 * or less any string. A link is the one piece of that output the browser will
 * act on, so it gets its own module and its own tests.
 *
 * Only same-site paths pass. That refuses three separate attacks at once:
 *
 *   - `javascript:` and `data:` URLs, which execute on click.
 *   - Off-site links, so the shop's own chat window cannot be used to walk a
 *     customer to a phishing page wearing the shop's credibility.
 *   - Protocol-relative `//evil.test`, which reads as a path and is not one.
 *
 * An allowlist, not a denylist. Anything unrecognised is refused, so a scheme
 * nobody thought of is refused too.
 * ────────────────────────────────────────────────────────────────────────────
 */

/**
 * One leading slash, then only characters that legitimately appear in a URL
 * path, query or fragment. No backslash (Windows-style separators are treated
 * as forward slashes by some parsers), no whitespace, no control characters.
 */
const SAFE_PATH = /^\/(?!\/)[A-Za-z0-9\-._~/?#[\]@!$&'()*+,;=%]*$/;

export function isSafeInternalHref(href: string): boolean {
  if (href.length === 0 || href.length > 512) return false;
  if (!SAFE_PATH.test(href)) return false;

  /* `/\evil.test` and `/%09//evil.test` both reach a browser as something
     other than a path once normalised. Rejecting a backslash or an encoded
     control character anywhere is cheaper than reasoning about each parser. */
  if (href.includes("\\")) return false;
  if (/%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(href)) return false;

  return true;
}
