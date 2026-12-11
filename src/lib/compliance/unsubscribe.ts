import "server-only";

import { createCipheriv, createDecipheriv, createHmac, timingSafeEqual } from "node:crypto";

import { isProduction, siteOrigin } from "@/lib/platform/settings";

import { decodeKey, deriveAppKey } from "./app-key";

import {
  CONTACT_KINDS,
  normaliseEmail,
  UNSUBSCRIBE_WORDING,
  withdrawConsent,
  type ContactKind,
} from "./consent";

/**
 * One-click unsubscribe links that need no login and no database row.
 *
 * ── WHAT CASL ASKS, AND HOW THIS ANSWERS ────────────────────────────────────
 * Every commercial message must carry an unsubscribe that works without
 * signing in, takes effect promptly, and keeps working for at least 60 days
 * after the message was sent. So the link carries everything needed to act on
 * it — the address and the purpose — sealed with a key only the server has.
 * There is no token table to purge, nothing expires, and a link in a
 * three-year-old reminder still works.
 *
 * ── THE TOKEN ───────────────────────────────────────────────────────────────
 *   "1" + base64url( siv[12] ‖ AES-256-GCM(kind ‖ ":" ‖ email) ‖ tag[16] )
 *
 * siv = HMAC-SHA256(macKey, kind ‖ ":" ‖ email), truncated. It is the HMAC of
 * the address and purpose the design calls for, and it doubles as the GCM
 * nonce, which makes the token deterministic (the same address and purpose
 * always get the same link) without ever reusing a nonce for two different
 * messages. The address is ENCRYPTED rather than merely signed because the
 * link lands in places the shop does not control — request logs, a proxy, a
 * forwarded email — and a plain address in a URL is personal data in every
 * one of them.
 *
 * Both keys are derived from APP_ENCRYPTION_KEY with HKDF under a label of
 * their own, so this never uses the raw key that also encrypts TOTP secrets.
 * The leading "1" is the format version: a future format can be read beside
 * this one.
 *
 * ROTATING APP_ENCRYPTION_KEY INVALIDATES EVERY UNSUBSCRIBE LINK ALREADY SENT.
 * The page then tells the person how else to stop the emails, but do not
 * rotate it casually.
 *
 * ── NEVER ACT ON GET ────────────────────────────────────────────────────────
 * Mail scanners and link previewers fetch every URL in a message. The page at
 * /unsubscribe/[token] only SHOWS what would happen; the withdrawal is a POST
 * (the page's form, or RFC 8058 one-click at /unsubscribe/[token]/one-click).
 * ────────────────────────────────────────────────────────────────────────────
 */

const FORMAT_VERSION = "1";
const SIV_BYTES = 12;
const TAG_BYTES = 16;
/* 254 is the longest valid address; with the kind prefix, nonce and tag the
   encoded token stays under ~400 characters. Anything longer is not ours. */
const MAX_TOKEN_LENGTH = 512;

const KIND_CODE: Record<ContactKind, string> = { service_reminders: "r", marketing_email: "m" };
const CODE_KIND: Record<string, ContactKind> = { r: "service_reminders", m: "marketing_email" };

export class UnsubscribeUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsubscribeUnavailableError";
  }
}

type Keys = { mac: Buffer; enc: Buffer };

/** Re-exported: the shared APP_ENCRYPTION_KEY decoding rule (see app-key.ts). */
export { decodeKey };

/* A key the boot check accepts is exactly a key that works here. */
function keys(): Keys | null {
  const derived = deriveAppKey("unsubscribe-link/v1", 64);
  if (!derived) return null;
  return { mac: derived.subarray(0, 32), enc: derived.subarray(32, 64) };
}

function sealed(kind: ContactKind, email: string, key: Keys): string {
  const plain = Buffer.from(`${KIND_CODE[kind]}:${email}`, "utf8");
  const siv = createHmac("sha256", key.mac).update(plain).digest().subarray(0, SIV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key.enc, siv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return FORMAT_VERSION + Buffer.concat([siv, body, cipher.getAuthTag()]).toString("base64url");
}

/** Why links cannot be made in production, as sentences for the boot check. */
export function unsubscribeProblems(): string[] {
  /* Outside production the key is optional: nothing is being sent to anyone.
     SITE_ORIGIN is needed too, but settingsProblems() already reports it. */
  if (!isProduction() || keys()) return [];
  return [
    "APP_ENCRYPTION_KEY is not set to 32 bytes (64 hex characters or base64). Unsubscribe links cannot be made, so no reminder or other opt-out email can be sent.",
  ];
}

/**
 * The opaque token for one address and purpose. Deterministic. Throws
 * UnsubscribeUnavailableError when APP_ENCRYPTION_KEY is not configured.
 */
export function unsubscribeToken(email: string, kind: ContactKind): string {
  const key = keys();
  if (!key) throw new UnsubscribeUnavailableError("APP_ENCRYPTION_KEY is not configured; unsubscribe links cannot be made.");
  const address = normaliseEmail(email);
  if (!address || address.length > 254 || !address.includes("@")) {
    throw new UnsubscribeUnavailableError("unsubscribeToken: not an email address.");
  }
  if (!(kind in KIND_CODE)) throw new UnsubscribeUnavailableError(`unsubscribeToken: unknown kind "${String(kind)}".`);
  return sealed(kind, address, key);
}

/**
 * The absolute link to put in an email, e.g. in the storage reminder:
 *
 *   `Stop these reminders: ${unsubscribeUrl(contract.email, "service_reminders")}`
 *
 * Throws UnsubscribeUnavailableError when the key or SITE_ORIGIN is missing:
 * a reminder without a working opt-out must not be sent, so the caller should
 * let the error stop that send (and the boot check already refuses production
 * without them).
 */
export function unsubscribeUrl(email: string, kind: ContactKind): string {
  const origin = siteOrigin();
  if (!origin) throw new UnsubscribeUnavailableError("SITE_ORIGIN is not configured; unsubscribe links cannot be made.");
  return `${origin}/unsubscribe/${unsubscribeToken(email, kind)}`;
}

/** The RFC 8058 one-click endpoint for the same token, for a List-Unsubscribe header. */
export function oneClickUnsubscribeUrl(email: string, kind: ContactKind): string {
  return `${unsubscribeUrl(email, kind)}/one-click`;
}

export type UnsubscribeSubject = { email: string; kind: ContactKind };

/**
 * Open a token. Null for anything that is not a token this server made with
 * the current key — a typo, a forged link, a link from before a key rotation.
 * Never throws.
 */
export function readUnsubscribeToken(token: unknown): UnsubscribeSubject | null {
  if (typeof token !== "string" || token.length < 2 || token.length > MAX_TOKEN_LENGTH) return null;
  if (token[0] !== FORMAT_VERSION || !/^[A-Za-z0-9_-]+$/.test(token.slice(1))) return null;
  const key = keys();
  if (!key) return null;

  const raw = Buffer.from(token.slice(1), "base64url");
  if (raw.length <= SIV_BYTES + TAG_BYTES) return null;
  const siv = raw.subarray(0, SIV_BYTES);
  const body = raw.subarray(SIV_BYTES, raw.length - TAG_BYTES);
  const tag = raw.subarray(raw.length - TAG_BYTES);

  let plain: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key.enc, siv);
    decipher.setAuthTag(tag);
    plain = Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    return null; // wrong key, altered token
  }

  /* GCM already proved the server made this; recomputing the HMAC proves the
     nonce is the one this format derives, so no second encoding of the same
     subject is ever accepted. */
  const expected = createHmac("sha256", key.mac).update(plain).digest().subarray(0, SIV_BYTES);
  if (!timingSafeEqual(expected, siv)) return null;

  const text = plain.toString("utf8");
  const colon = text.indexOf(":");
  const kind = CODE_KIND[text.slice(0, colon)];
  const email = text.slice(colon + 1);
  if (colon !== 1 || !kind || !email.includes("@")) return null;
  return { email, kind };
}

/** "j•••@example.com": enough for the owner of the address to recognise it, not enough to harvest. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) return "•••";
  return `${email[0]}•••${email.slice(at)}`;
}

export type UnsubscribeResult =
  | { ok: true; subject: UnsubscribeSubject; stopped: ContactKind[]; alreadyStopped: ContactKind[] }
  | { ok: false; reason: "invalid" };

/**
 * Act on an unsubscribe: record a `withdrawn` consent event (source
 * `unsubscribe_link`) for the token's purpose, or for every optional purpose
 * when `everything` is set. Takes effect at once — the next mayContact() sees
 * it. Idempotent: a repeat writes nothing new.
 *
 * Call ONLY from a POST handler (the page's server action or the one-click
 * route), never while rendering a GET.
 */
export async function unsubscribe(
  token: unknown,
  options: { everything?: boolean; ip?: string | null; userAgent?: string | null } = {},
): Promise<UnsubscribeResult> {
  const subject = readUnsubscribeToken(token);
  if (!subject) return { ok: false, reason: "invalid" };

  const kinds: ContactKind[] = options.everything ? [...CONTACT_KINDS] : [subject.kind];
  const stopped = await withdrawConsent({
    email: subject.email,
    kinds,
    source: "unsubscribe_link",
    wording: UNSUBSCRIBE_WORDING,
    ip: options.ip ?? null,
    userAgent: options.userAgent ?? null,
  });
  return { ok: true, subject, stopped, alreadyStopped: kinds.filter((kind) => !stopped.includes(kind)) };
}
