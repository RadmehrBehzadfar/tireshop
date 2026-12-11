import type { Metadata } from "next";
import { eq } from "drizzle-orm";

import { ProfileForm } from "@/components/account/ProfileForm";
import { ResendVerificationForm } from "@/components/account/ResendVerificationForm";
import { Rule } from "@/components/ui";
import { db, users } from "@/db";
import { requireUser } from "@/lib/auth/session";

export const metadata: Metadata = {
  title: "Your details",
  robots: { index: false, follow: false },
};

export default async function ProfilePage() {
  const user = await requireUser();

  const [row] = await db
    .select({
      name: users.name,
      email: users.email,
      phone: users.phone,
      city: users.city,
      marketingOptIn: users.marketingOptIn,
      emailVerifiedAt: users.emailVerifiedAt,
    })
    .from(users)
    .where(eq(users.id, user.id))
    .limit(1);

  return (
    <div className="flex flex-col gap-s-6">
      <header className="flex flex-col gap-s-3">
        <h1 className="text-heading text-chrome">Your details</h1>
        <Rule kind="accent" />
        <p className="max-w-[60ch] text-small text-steel">
          What the shop has on file for you. Keep the phone number current — it is how
          they tell you the car is ready.
        </p>
      </header>

      {row && row.emailVerifiedAt === null && (
        <section className="flex max-w-[520px] flex-col gap-s-3 border border-edge bg-panel p-s-4 chamfer-8">
          <p className="text-small text-steel">
            Your email address is not confirmed yet. Open the link we sent to{" "}
            <span className="font-mono text-chrome">{row.email}</span> so order and storage emails
            reach the right person.
          </p>
          <ResendVerificationForm />
        </section>
      )}

      <ProfileForm
        initial={{
          name: row?.name ?? "",
          email: row?.email ?? "",
          phone: row?.phone ?? "",
          city: row?.city ?? "",
          marketingOptIn: row?.marketingOptIn ?? false,
        }}
      />
    </div>
  );
}
