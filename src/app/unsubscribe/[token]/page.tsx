import type { Metadata } from "next";
import Link from "next/link";

import { FormAlert } from "@/components/auth/FormAlert";
import { SHOP } from "@/components/shop/shop-info";
import { Rule } from "@/components/ui";
import type { ContactKind } from "@/lib/compliance/consent";
import { maskEmail, readUnsubscribeToken } from "@/lib/compliance/unsubscribe";

import { UnsubscribeForm } from "./UnsubscribeForm";

export const metadata: Metadata = {
  title: "Unsubscribe",
  robots: { index: false, follow: false },
  /* The token is in this page's URL. No outbound link may carry it away in a
     Referer header. */
  referrer: "no-referrer",
};

/* Never cached or prerendered: the answer depends on the token alone, and a
   shared cache holding one person's masked address would be a small leak. */
export const dynamic = "force-dynamic";

const WHAT: Record<ContactKind, string> = {
  service_reminders: "the swap-season reminder emails",
  marketing_email: "offers and news from the shop",
};

const LINK = "text-chrome underline decoration-edge underline-offset-4 hover:decoration-torch";

/**
 * GET shows what the link would do and a button. It changes NOTHING: mail
 * scanners and link previewers open every URL in a message, and an
 * unsubscribe that fired on GET would unsubscribe people who never clicked.
 */
export default async function UnsubscribePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const subject = readUnsubscribeToken(token);

  if (!subject) {
    return (
      <div className="flex flex-col gap-s-6">
        <header className="flex flex-col gap-s-3">
          <span className="font-mono text-mono-label uppercase text-steel">Email preferences</span>
          <h1 className="text-heading text-chrome">This link does not work</h1>
          <Rule kind="accent" />
        </header>
        <FormAlert title="Link not recognised">
          It may have been cut short when it was copied, or it is from an older email.
        </FormAlert>
        <p className="text-small text-steel">
          You can still stop the emails: sign in and change it on{" "}
          <Link href="/account/profile" className={LINK}>
            your profile
          </Link>
          , reply to the email, or call the shop on{" "}
          <a href={SHOP.phoneHref} className={`font-mono ${LINK}`}>
            {SHOP.phone}
          </a>{" "}
          and we will turn them off for you.
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-s-6">
      <header className="flex flex-col gap-s-3">
        <span className="font-mono text-mono-label uppercase text-steel">Email preferences</span>
        <h1 className="text-heading text-chrome">Stop {WHAT[subject.kind]}?</h1>
        <Rule kind="accent" />
        <p className="text-small text-steel">
          For <span className="font-mono text-chrome">{maskEmail(subject.email)}</span>. It takes effect as soon as
          you confirm, and you do not need to sign in. Emails about things you do with us still come: order
          confirmations, appointment changes and account security notices.
        </p>
      </header>

      <UnsubscribeForm token={token} kind={subject.kind} />
    </div>
  );
}
