/**
 * Shared by the auth tests: a fake email provider that remembers every
 * message it was handed (bodies included — the provider is the one place a
 * body legitimately goes), and a fixed APP_ENCRYPTION_KEY.
 *
 * Import AFTER src/test/setup.mjs.
 */

/** 32 bytes, hex. Tests only. */
export const TEST_ENCRYPTION_KEY = "5f".repeat(32);

/** Installs a recording provider and returns its outbox, newest last. */
export async function fakeMail() {
  // Aliased: eslint's hooks rule reads any `use*()` call as a React hook.
  const { useEmailProvider: installProvider } = await import("@/lib/email/outbox");
  const sent = [];
  installProvider({
    name: "fake",
    async send(email) {
      sent.push(email);
      return { ok: true, messageId: `msg-${email.outboxId}` };
    },
  });
  return sent;
}

/** The single link in a message body, or null. */
export function linkIn(email) {
  const match = /https?:\/\/\S+/.exec(email?.text ?? "");
  return match ? match[0] : null;
}

/** The token at the end of a link. */
export function tokenOf(link) {
  return link ? link.slice(link.lastIndexOf("/") + 1) : null;
}

/** A FormData from a plain object. */
export function form(fields) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

/** The empty form state the auth forms start from. */
export const EMPTY = { formError: null, fieldErrors: {}, values: {} };
