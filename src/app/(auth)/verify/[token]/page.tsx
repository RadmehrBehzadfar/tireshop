import type { Metadata } from "next";
import Link from "next/link";

import { VerifyEmailForm } from "@/components/auth/LinkForms";
import { Rule } from "@/components/ui";
import { verificationLinkIsLive } from "@/lib/auth/links";

export const metadata: Metadata = {
  title: "Confirm your email",
  robots: { index: false, follow: false },
};

/**
 * Where a confirm-your-email link lands. Opening it confirms nothing: a GET
 * never spends the token, so a mail scanner that follows every link does
 * nothing either. The address is confirmed only when the link and the
 * account's password arrive together (src/lib/auth/links.ts says why).
 */
export default async function VerifyEmailPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const live = await verificationLinkIsLive(token);

  return (
    <div className="flex flex-col gap-s-6">
      <header className="flex flex-col gap-s-3">
        <span className="font-mono text-mono-label uppercase text-steel">Customer account</span>
        <h1 className="text-heading text-chrome">{live ? "Confirm your email" : "That link has expired"}</h1>
        <Rule kind="accent" />
      </header>

      {live ? (
        <VerifyEmailForm token={token} />
      ) : (
        <>
          <p className="text-small text-steel">
            Confirmation links last 48 hours and work once. This one has been used, has run out, or was for an
            address the account no longer has. Sign in with your password and a fresh one is sent to you.
          </p>
          <Link href="/login" className="font-mono text-mono-label uppercase text-torch hover:text-chrome">
            Sign in &rarr;
          </Link>
        </>
      )}
    </div>
  );
}
