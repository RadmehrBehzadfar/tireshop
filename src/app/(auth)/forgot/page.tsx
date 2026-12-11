import type { Metadata } from "next";

import { ForgotPasswordForm } from "@/components/auth/ForgotPasswordForm";
import { Rule } from "@/components/ui";

export const metadata: Metadata = {
  title: "Forgotten password",
  description: "Send yourself a link to set a new password.",
  robots: { index: false, follow: false },
};

export default async function ForgotPage({
  searchParams,
}: {
  searchParams: Promise<{ email?: string | string[] }>;
}) {
  const params = await searchParams;
  const raw = Array.isArray(params.email) ? params.email[0] : params.email;

  /* Prefilled only as a convenience when arriving from the sign-in form. It is
     never treated as meaning anything — the action looks the address up
     itself, and says the same thing either way. */
  const email = typeof raw === "string" && raw.length <= 320 ? raw : "";

  return (
    <div className="flex flex-col gap-s-6">
      <header className="flex flex-col gap-s-3">
        <span className="font-mono text-mono-label uppercase text-steel">Customer account</span>
        <h1 className="text-heading text-chrome">Forgotten password</h1>
        <Rule kind="accent" />
        <p className="text-small text-steel">
          Give us the address on your account and we will send a link to set a new
          password. The link works once and lasts an hour.
        </p>
      </header>

      <ForgotPasswordForm email={email} />
    </div>
  );
}
