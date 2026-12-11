import type { Metadata } from "next";
import type { ReactNode } from "react";

import { AdminShell } from "@/components/admin/Shell";
import { requireRole, twoFactorWaivedForCurrentUser } from "@/lib/auth/session";
import { checkBoot } from "@/lib/platform/boot";
import { isDemo, paymentMode, salesMode } from "@/lib/platform/settings";

export const metadata: Metadata = {
  title: "Ops console",
  robots: { index: false, follow: false },
};

/**
 * Never cached, never statically rendered. Every page under here reads a
 * session cookie and live counter data; a cached admin page is a page showing
 * someone else's numbers.
 */
export const dynamic = "force-dynamic";

/**
 * The gate.
 *
 * This check is real, but it is not the only one — every page below re-checks
 * through the query layer and every server action re-checks before it writes.
 * A layout guard alone is not access control: layouts do not re-run for every
 * navigation, and a server action is reachable without rendering a layout at
 * all.
 *
 * It also reads what the shell says about the deployment: the sales and
 * payment modes for everyone, the boot check's problem count for the owner
 * (checkBoot() reads the environment only, never the database or a secret's
 * value), the DEMO mark and the demo's two-factor waiver.
 */
export default async function AdminLayout({ children }: { children: ReactNode }) {
  const user = await requireRole("owner", "staff");

  return (
    <AdminShell
      user={user}
      demo={isDemo()}
      twoFactorWaived={await twoFactorWaivedForCurrentUser()}
      mode={{
        sales: salesMode(),
        payment: paymentMode(),
        problems: user.role === "owner" ? checkBoot().problems.length : null,
      }}
    >
      {children}
    </AdminShell>
  );
}
