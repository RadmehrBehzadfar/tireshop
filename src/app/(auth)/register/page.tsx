import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { RegisterForm } from "@/components/auth/RegisterForm";
import { Rule } from "@/components/ui";
import { getSession, landingPathFor, safeNextPath } from "@/lib/auth/session";

export const metadata: Metadata = {
  title: "Create an account",
  description:
    "Create a Fahrenheit Tire account to track orders, saved fitment and seasonal tire storage.",
  robots: { index: false, follow: false },
};

export default async function RegisterPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[] }>;
}) {
  const params = await searchParams;
  const rawNext = Array.isArray(params.next) ? params.next[0] : params.next;
  const next = safeNextPath(rawNext) ?? undefined;

  const user = await getSession();
  if (user) redirect(next ?? landingPathFor(user.role));

  return (
    <div className="flex flex-col gap-s-6">
      <header className="flex flex-col gap-s-3">
        <span className="font-mono text-mono-label uppercase text-steel">
          New customer
        </span>
        <h1 className="text-heading text-chrome">Create an account</h1>
        <Rule kind="accent" />
        <p className="text-small text-steel">
          An account keeps your vehicle&rsquo;s fitment, your order history and
          your storage contract in one place. We do not sell your details and
          we do not email you about anything except your own tires.
        </p>
      </header>

      <RegisterForm next={next} />
    </div>
  );
}
