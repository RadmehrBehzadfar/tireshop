import type { Metadata } from "next";

import { EmailChangeForm } from "@/components/auth/LinkForms";
import { Rule } from "@/components/ui";
import { resolveAuthToken } from "@/lib/auth/tokens";

export const metadata: Metadata = {
  title: "Confirm your new email",
  robots: { index: false, follow: false },
};

/**
 * Where an email-change link lands. The change changes what signs in to the
 * account, so it takes a deliberate press, not just a page load: a GET never
 * spends the token.
 */
export default async function EmailChangePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const live = await resolveAuthToken(token, "email_change");

  return (
    <div className="flex flex-col gap-s-6">
      <header className="flex flex-col gap-s-3">
        <span className="font-mono text-mono-label uppercase text-steel">Customer account</span>
        <h1 className="text-heading text-chrome">{live ? "Confirm your new email" : "That link has expired"}</h1>
        <Rule kind="accent" />
        {live?.targetEmail && <p className="font-mono text-mono-spec text-steel">{live.targetEmail}</p>}
      </header>

      {live ? (
        <EmailChangeForm token={token} />
      ) : (
        <p className="text-small text-steel">
          These links last an hour and work once. Ask the shop to send a new one.
        </p>
      )}
    </div>
  );
}
