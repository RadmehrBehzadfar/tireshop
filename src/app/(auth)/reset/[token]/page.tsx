import type { Metadata } from "next";
import Link from "next/link";

import { ResetPasswordForm } from "@/components/auth/ResetPasswordForm";
import { Rule } from "@/components/ui";
import { isLiveResetToken } from "@/lib/auth/reset";

export const metadata: Metadata = {
  title: "Set a new password",
  robots: { index: false, follow: false },
};

/**
 * The page a reset link lands on.
 *
 * The token is checked here so a dead link says so immediately rather than
 * after somebody has typed a password twice. It is NOT spent here — a GET must
 * not consume a single-use credential, or an email client's link prefetcher
 * would burn the token before the customer ever clicked it.
 */
export default async function ResetPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  const live = await isLiveResetToken(token);

  return (
    <div className="flex flex-col gap-s-6">
      <header className="flex flex-col gap-s-3">
        <span className="font-mono text-mono-label uppercase text-steel">Customer account</span>
        <h1 className="text-heading text-chrome">
          {live ? "Set a new password" : "That link has expired"}
        </h1>
        <Rule kind="accent" />
      </header>

      {live ? (
        <ResetPasswordForm token={token} />
      ) : (
        <div className="flex flex-col gap-s-4">
          <p className="text-small text-steel">
            Reset links work once and last an hour. This one has been used already, or
            it has run out. Ask for a fresh one — it takes a moment.
          </p>
          <Link
            href="/forgot"
            className="font-mono text-mono-label uppercase text-torch hover:text-chrome"
          >
            Send a new link &rarr;
          </Link>
        </div>
      )}
    </div>
  );
}
