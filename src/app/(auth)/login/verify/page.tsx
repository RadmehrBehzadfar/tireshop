import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { VerifyTwoFactorForm } from "@/components/auth/TwoFactorForms";
import { Rule } from "@/components/ui";
import { getPendingSession, getSession, landingPathFor, safeNextPath, secondStepPath } from "@/lib/auth/session";

export const metadata: Metadata = {
  title: "Your code",
  robots: { index: false, follow: false },
};

/**
 * The second step of an owner or staff sign-in. Only a half-signed-in session
 * (a correct password, ten minutes old at most) reaches the form.
 */
export default async function VerifyTwoFactorPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[] }>;
}) {
  const params = await searchParams;
  const rawNext = Array.isArray(params.next) ? params.next[0] : params.next;
  const next = safeNextPath(rawNext) ?? undefined;

  const pending = await getPendingSession();
  if (!pending) {
    const user = await getSession();
    redirect(user ? (next ?? landingPathFor(user.role)) : "/login");
  }
  if (!pending.totpEnabled) redirect(secondStepPath(false, next));

  return (
    <div className="flex flex-col gap-s-6">
      <header className="flex flex-col gap-s-3">
        <span className="font-mono text-mono-label uppercase text-steel">Shop staff</span>
        <h1 className="text-heading text-chrome">Your code</h1>
        <Rule kind="accent" />
        <p className="text-small text-steel">
          Open your authenticator app and type the code it shows for this shop.
        </p>
      </header>

      <VerifyTwoFactorForm next={next} />
    </div>
  );
}
