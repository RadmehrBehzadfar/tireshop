import "server-only";

import { and, desc, eq, sql } from "drizzle-orm";

import { db, emailOutbox } from "@/db";
import { demoKind } from "@/lib/platform/demo-mode";

import type { EmailProvider } from "./providers";

/**
 * The demo's post office.
 *
 * A demo has no mail provider and should not have one: visitors type made-up
 * addresses, and nobody wants a reset link landing in a stranger's real inbox.
 * But "check your email" is a dead end in a demo unless the email can be read
 * somewhere. So in a demo, and ONLY in a demo:
 *
 *   - every email, auth mail included, keeps its body in email_outbox (outside
 *     a demo, auth bodies are never stored: a reset link at rest is a working
 *     credential);
 *   - with no EMAIL_PROVIDER set, "sending" is this provider, which accepts the
 *     message and leaves it in the outbox;
 *   - /demo/inbox shows the mail sent to an address, to whoever types it in.
 *
 * Anyone can read any demo address's mail, by design, and the page says so in
 * as many words. That is why every path here checks demoKind() itself rather
 * than trusting its caller, and why a production deployment can never be a demo
 * by accident (src/lib/platform/demo-mode.ts).
 */

export const DEMO_INBOX_PROVIDER = "demo-inbox";

/** Whether this deployment keeps auth mail bodies so the demo inbox can show them. */
export function keepsAuthBodies(): boolean {
  return demoKind() !== null;
}

export function demoInboxProvider(): EmailProvider {
  return {
    name: DEMO_INBOX_PROVIDER,
    send(email) {
      return Promise.resolve({ ok: true, messageId: `demo-${email.outboxId}` });
    },
  };
}

export type DemoMessage = {
  id: number;
  kind: string;
  subject: string;
  body: string;
  status: string;
  createdAt: number;
};

/** Newest first. Empty outside a demo, whatever is asked. */
export async function demoInbox(address: string, limit = 25): Promise<DemoMessage[]> {
  if (!demoKind()) return [];
  const normalised = address.trim().toLowerCase();
  if (!normalised) return [];
  return db
    .select({
      id: emailOutbox.id,
      kind: emailOutbox.kind,
      subject: emailOutbox.subject,
      body: emailOutbox.bodyText,
      status: emailOutbox.status,
      createdAt: emailOutbox.createdAt,
    })
    .from(emailOutbox)
    .where(and(eq(sql`lower(${emailOutbox.toAddress})`, normalised)))
    .orderBy(desc(emailOutbox.createdAt), desc(emailOutbox.id))
    .limit(limit);
}
