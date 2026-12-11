import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { TwoFactorSetup } from "@/components/auth/TwoFactorForms";
import { Rule } from "@/components/ui";
import { getEnrolmentSession, safeNextPath } from "@/lib/auth/session";
import { groupSecret, startTotpEnrolment, twoFactorProblem } from "@/lib/auth/totp";

export const metadata: Metadata = {
  title: "Set up two-step sign-in",
  robots: { index: false, follow: false },
};

/**
 * Owner and staff accounts must have an authenticator before they reach
 * /admin (decision 11). This page sets one up: a pending session straight
 * after the password (or an invite), or a signed-in admin sent here by
 * requireRole().
 *
 * It renders the same client component whether or not enrolment has just
 * finished: finishing it re-mints the session, which re-renders this page,
 * and the recovery codes held in that component's state must survive.
 */
export default async function TwoFactorSetupPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[] }>;
}) {
  const params = await searchParams;
  const rawNext = Array.isArray(params.next) ? params.next[0] : params.next;
  const next = safeNextPath(rawNext) ?? undefined;

  const who = await getEnrolmentSession();
  if (!who) redirect("/login");

  // A pending session for an account that already has a factor belongs on the code step.
  if (who.pending && who.totpEnabled) redirect(next ? `/login/verify?next=${encodeURIComponent(next)}` : "/login/verify");

  let secret: string | null = null;
  let uri: string | null = null;
  let problem: string | null = null;

  if (!who.totpEnabled) {
    problem = twoFactorProblem();
    if (!problem) {
      const started = await startTotpEnrolment(who.user.id);
      if (started.ok) {
        secret = groupSecret(started.secret);
        uri = started.uri;
      } else if (started.reason !== "already_enabled") {
        problem = "This account cannot set up two-step sign-in. Ask the owner.";
      }
    } else {
      problem = `Two-step sign-in is not set up on this server yet. ${problem} Tell whoever runs the website.`;
    }
  }

  return (
    <div className="flex flex-col gap-s-6">
      <header className="flex flex-col gap-s-3">
        <span className="font-mono text-mono-label uppercase text-steel">Shop staff</span>
        <h1 className="text-heading text-chrome">Two-step sign-in</h1>
        <Rule kind="accent" />
        <p className="text-small text-steel">
          The back office holds every customer&rsquo;s details and the shop&rsquo;s money, so a password
          alone is not enough. Set up an authenticator app once; each sign-in then asks for its code.
        </p>
      </header>

      <TwoFactorSetup secret={secret} uri={uri} enrolled={who.totpEnabled} problem={problem} next={next} />
    </div>
  );
}
