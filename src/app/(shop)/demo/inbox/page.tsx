import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";

import { Button, Card, SpecBadge } from "@/components/ui";
import { Field, TextInput } from "@/components/shop/Field";
import { Container, PageHeader } from "@/components/shop/PageHeader";
import { formatDateLong, formatTime } from "@/components/shop/format";
import { demoInbox } from "@/lib/email/demo-inbox";
import { isDemo, siteOrigin } from "@/lib/platform/settings";

export const metadata: Metadata = {
  title: "Demo inbox",
  robots: { index: false, follow: false },
};

/**
 * The demo's mailbox: every email this demo has "sent" to an address, for
 * whoever types the address in. It exists so sign-up, password reset and order
 * confirmation can be followed end to end without a mail provider. Outside a
 * demo it does not exist at all. See src/lib/email/demo-inbox.ts.
 */
export default async function DemoInboxPage({ searchParams }: { searchParams: Promise<{ to?: string }> }) {
  if (!isDemo()) notFound();

  const { to } = await searchParams;
  const address = typeof to === "string" ? to.trim().slice(0, 254) : "";
  const messages = address ? await demoInbox(address) : [];
  const origin = siteOrigin();

  return (
    <Container className="pb-s-9">
      <PageHeader
        eyebrow="Demo only"
        title="Demo inbox"
        lede="This storefront is a demo, so it sends no real email. Everything it would have sent — sign-up links, password resets, order confirmations — lands here instead. Type the address you used."
        detail="Anyone can read any address's mail on this page. Use a made-up address such as you@example.com, never your real one."
      />

      <form method="get" className="mt-s-6 flex max-w-[640px] flex-col gap-s-3 sm:flex-row sm:items-end">
        <Field label="Email address" htmlFor="inbox-to" className="grow">
          <TextInput id="inbox-to" name="to" type="email" required defaultValue={address} autoComplete="email" />
        </Field>
        <Button type="submit">Open inbox</Button>
      </form>

      {address ? (
        <section aria-label={`Mail for ${address}`} className="mt-s-7 flex flex-col gap-s-4">
          {messages.length === 0 ? (
            <p className="text-body text-steel">
              Nothing sent to <span className="font-mono text-chrome">{address}</span> yet. Sign-up and reset
              emails arrive a moment after the form is sent; refresh this page.
            </p>
          ) : (
            messages.map((message) => (
              <Card key={message.id} className="flex flex-col gap-s-3">
                <div className="flex flex-wrap items-center gap-s-2">
                  <SpecBadge label="Kind" value={message.kind.replace(/_/g, " ")} chamfered />
                  <SpecBadge
                    label="Sent"
                    value={`${formatDateLong(message.createdAt)} · ${formatTime(message.createdAt)}`}
                    chamfered
                  />
                </div>
                <h2 className="font-display text-subhead text-chrome">{message.subject}</h2>
                <div className="max-w-[72ch] text-small whitespace-pre-wrap text-steel">
                  {linkify(message.body, origin)}
                </div>
              </Card>
            ))
          )}
        </section>
      ) : null}

      <p className="mt-s-7 text-small text-steel">
        Demo sign-ins are listed on the{" "}
        <Link href="/login" className="text-chrome underline underline-offset-4 hover:text-torch">
          sign-in page
        </Link>
        .
      </p>
    </Container>
  );
}

/**
 * Links in an email body become clickable only when they point at this site.
 * Anything else stays plain text: the inbox must not become a way to send a
 * visitor somewhere else.
 */
function linkify(text: string, origin: string | null): ReactNode[] {
  const parts = text.split(/(https?:\/\/[^\s<>"')]+)/g);
  return parts.map((part, index) => {
    if (index % 2 === 1 && origin && part.startsWith(`${origin}/`)) {
      const path = part.slice(origin.length);
      return (
        <Link key={index} href={path} className="break-all text-chrome underline underline-offset-4 hover:text-torch">
          {part}
        </Link>
      );
    }
    return <span key={index}>{part}</span>;
  });
}
