import type { Metadata } from "next";

import { InviteForm } from "@/components/auth/LinkForms";
import { Rule } from "@/components/ui";
import { resolveAuthToken } from "@/lib/auth/tokens";

export const metadata: Metadata = {
  title: "Your staff login",
  robots: { index: false, follow: false },
};

/**
 * Where a staff invite lands: choose a password, then set up an authenticator.
 * The token is checked here but NOT spent — a GET must not consume a
 * single-use credential, or a mail scanner would burn it first.
 */
export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const live = await resolveAuthToken(token, "staff_invite");

  return (
    <div className="flex flex-col gap-s-6">
      <header className="flex flex-col gap-s-3">
        <span className="font-mono text-mono-label uppercase text-steel">Shop staff</span>
        <h1 className="text-heading text-chrome">{live ? "Your staff login" : "That invite has expired"}</h1>
        <Rule kind="accent" />
        {live && <p className="font-mono text-mono-spec text-steel">{live.user.email}</p>}
      </header>

      {live ? (
        <InviteForm token={token} />
      ) : (
        <p className="text-small text-steel">
          Invites last three days and work once. Ask the owner to send you a new one.
        </p>
      )}
    </div>
  );
}
