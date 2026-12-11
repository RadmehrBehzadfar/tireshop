import type { Metadata } from "next";
import { asc, desc, eq } from "drizzle-orm";

import { AddressManager } from "@/components/account/AddressManager";
import { Rule } from "@/components/ui";
import { addresses, db } from "@/db";
import { requireUser } from "@/lib/auth/session";

export const metadata: Metadata = {
  title: "Addresses",
  robots: { index: false, follow: false },
};

export default async function AddressesPage() {
  const user = await requireUser();

  const rows = await db
    .select({
      id: addresses.id,
      label: addresses.label,
      line1: addresses.line1,
      line2: addresses.line2,
      city: addresses.city,
      province: addresses.province,
      postalCode: addresses.postalCode,
      phone: addresses.phone,
      isDefault: addresses.isDefault,
    })
    .from(addresses)
    .where(eq(addresses.userId, user.id))
    // Default first, then most recently touched. Matches how people scan a list.
    .orderBy(desc(addresses.isDefault), asc(addresses.label));

  return (
    <div className="flex flex-col gap-s-6">
      <header className="flex flex-col gap-s-3">
        <h1 className="text-heading text-chrome">Addresses</h1>
        <Rule kind="accent" />
        <p className="max-w-[62ch] text-small text-steel">
          The shop fits tires here rather than shipping them, so an address is how they
          reach you — and it saves retyping at checkout.
        </p>
      </header>

      <AddressManager addresses={rows} />
    </div>
  );
}
