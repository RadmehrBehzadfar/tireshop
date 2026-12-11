import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { LoginForm } from "@/components/auth/LoginForm";
import { Rule } from "@/components/ui";
import { getSession, landingPathFor, safeNextPath } from "@/lib/auth/session";
import { isDemo } from "@/lib/platform/settings";

export const metadata: Metadata = {
  title: "Sign in",
  description: "Sign in to your BandB account.",
  robots: { index: false, follow: false },
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[] }>;
}) {
  const params = await searchParams;
  const rawNext = Array.isArray(params.next) ? params.next[0] : params.next;
  // Sanitised before it is rendered into a hidden input, let alone redirected
  // to: `?next=//somewhere.else` is an open redirect if it is taken on trust.
  const next = safeNextPath(rawNext) ?? undefined;

  const user = await getSession();
  if (user) redirect(next ?? landingPathFor(user.role));

  return (
    <div className="flex flex-col gap-s-6">
      <header className="flex flex-col gap-s-3">
        <span className="font-mono text-mono-label uppercase text-steel">
          Customer account
        </span>
        <h1 className="text-heading text-chrome">Sign in</h1>
        <Rule kind="accent" />
        <p className="text-small text-steel">
          Your orders, your saved fitment, and the bay your tires are sitting in
          right now.
        </p>
      </header>

      {/* The demo panel exists only on the hosted demo; a real shop never lists a login. */}
      <LoginForm next={next} showDemo={isDemo()} />
    </div>
  );
}
