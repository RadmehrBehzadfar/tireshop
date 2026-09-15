import Link from "next/link";

import { AccountNav } from "@/components/auth/AccountNav";
import { ADMIN_HREF, SHOP_HREF } from "@/components/auth/routes";
import { SignOutButton } from "@/components/auth/SignOutButton";
import { Logo } from "@/components/brand/Logo";
import { Chip } from "@/components/ui";
import { isStaff, requireUser } from "@/lib/auth/session";

/**
 * The customer account shell.
 *
 * The `requireUser()` here is convenience, not security: a client-side
 * navigation can render a page without re-running its layout, so every page
 * under /account calls its own guard. Both checks are cheap — `getSession` is
 * request-cached, so the pair costs one query.
 */
export default async function AccountLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const user = await requireUser();

  return (
    <div className="flex min-h-screen flex-col bg-void">
      <header className="border-b border-edge">
        <div className="mx-auto flex max-w-[1400px] items-center justify-between gap-s-4 px-s-4 py-s-4 md:px-s-7">
          <div className="flex items-center gap-s-5">
            <Link href="/" aria-label="Fahrenheit Tire home" className="inline-flex">
              <Logo variant="horizontal" size={28} title={null} />
            </Link>
            {/* Signing in lands people here. They still came to buy tires. */}
            <Link
              href={SHOP_HREF}
              className="hidden min-h-[44px] items-center font-display text-[13px] font-extrabold tracking-[0.06em] text-steel uppercase hover:text-chrome sm:inline-flex"
            >
              Shop tires
            </Link>
          </div>

          <div className="flex items-center gap-s-4">
            <span className="hidden text-small text-steel sm:inline">
              {user.name}
            </span>

            {isStaff(user) && (
              <Link
                href={ADMIN_HREF}
                className="inline-flex items-center gap-s-2 font-mono text-mono-label uppercase text-steel hover:text-chrome"
              >
                <Chip>{user.role}</Chip>
                <span className="hidden sm:inline">Shop admin</span>
              </Link>
            )}

            <SignOutButton />
          </div>
        </div>
      </header>

      <div className="mx-auto flex w-full max-w-[1400px] grow flex-col gap-s-6 px-s-4 py-s-6 md:flex-row md:gap-s-7 md:px-s-7 md:py-s-7">
        <AccountNav />
        <main className="min-w-0 grow">{children}</main>
      </div>

      <footer className="border-t border-edge">
        <div className="mx-auto flex max-w-[1400px] flex-wrap items-center justify-between gap-s-3 px-s-4 py-s-5 md:px-s-7">
          <p className="text-small text-steel">
            Fahrenheit Tire · Markham, Ontario · Est. 2007
          </p>
          <p className="font-mono text-mono-label uppercase text-steel">
            Order · Install · Store · Swap
          </p>
        </div>
      </footer>
    </div>
  );
}
