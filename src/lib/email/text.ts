/**
 * The three ways a value is made safe to put in an email.
 *
 * Subjects and bodies carry Kaissa product names typed by shop staff and notes
 * typed by customers, so they are stored as text and must be rendered as text
 * (hard rule 9). Recipient and subject are forced onto one line, so no
 * transport can ever be handed a header break.
 *
 * No imports: the template builders and the tests use these too.
 */

/** Cuts by code point, so a character outside the Basic Multilingual Plane is never split in half. */
export function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  const points = Array.from(value);
  return points.length <= max ? value : points.slice(0, max).join("");
}

/** Control characters become spaces, whitespace runs collapse, the ends are trimmed. */
export function oneLine(value: string, max: number): string {
  let out = "";
  for (const char of value) {
    const code = char.charCodeAt(0);
    out += code < 0x20 || code === 0x7f ? " " : char;
  }
  return clip(out.replace(/\s+/g, " ").trim(), max);
}

/** Line endings become \n and tabs survive; every other control character is dropped. */
export function plainText(value: string, max: number): string {
  let out = "";
  for (const char of value.replace(/\r\n?/g, "\n")) {
    const code = char.charCodeAt(0);
    if (code === 0x0a || code === 0x09 || (code >= 0x20 && code !== 0x7f)) out += char;
  }
  const clipped = clip(out, max);
  return clipped === out ? out : `${clipped}\n[truncated]`;
}

/**
 * A bare mailbox, `local@domain`, with nothing a header could be smuggled
 * through. Deliberately loose on the local part (the provider is the real
 * judge) and strict on the characters that matter: no spaces, no angle
 * brackets, no commas, no control characters, exactly one @.
 */
export function isMailbox(value: string): boolean {
  if (value.length > 320) return false;
  if (!/^[^\s<>(),;:"@\\]+@[^\s<>(),;:"@\\]+\.[^\s<>(),;:"@\\]+$/.test(value)) return false;
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/**
 * Parses a sender such as `BandB <orders@mail.example.ca>` or a
 * bare `orders@mail.example.ca`. Returns null when it is neither, so a typo in
 * EMAIL_FROM is reported at boot instead of rejected by the provider on every
 * message.
 */
export function parseAddress(value: string | null | undefined): { name: string | null; address: string } | null {
  const text = (value ?? "").trim();
  if (text === "" || /[\r\n]/.test(text)) return null;

  const named = /^(.*?)\s*<([^<>]+)>$/.exec(text);
  if (named) {
    const name = named[1].trim().replace(/^"(.*)"$/, "$1").trim();
    const address = named[2].trim();
    if (!isMailbox(address)) return null;
    if (/["<>]/.test(name)) return null;
    return { name: name === "" ? null : name, address };
  }
  return isMailbox(text) ? { name: null, address: text } : null;
}
