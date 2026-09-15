import type { Metadata } from "next";
import type { ReactNode } from "react";

import { AdminShell } from "@/components/admin/Shell";
import { requireRole } from "@/lib/auth/session";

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
 */
export default async function AdminLayout({ children }: { children: ReactNode }) {
  const user = await requireRole("owner", "staff");

  return <AdminShell user={user}>{children}</AdminShell>;
}
