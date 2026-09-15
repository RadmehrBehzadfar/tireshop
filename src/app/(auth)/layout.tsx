import Link from "next/link";

import { Logo } from "@/components/brand/Logo";

/**
 * The shell for sign in and register. Deliberately narrow and quiet — the
 * storefront chrome does not belong on a page whose only job is one form.
 */
export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col bg-void">
      <header className="border-b border-edge">
        <div className="mx-auto flex max-w-[1400px] items-center justify-between gap-s-4 px-s-4 py-s-4 md:px-s-7">
          <Link href="/" aria-label="Fahrenheit Tire home" className="inline-flex">
            <Logo variant="horizontal" size={28} title={null} />
          </Link>
          <span className="hidden font-mono text-mono-label uppercase text-steel sm:inline">
            Markham · Est. 2007
          </span>
        </div>
      </header>

      <main className="flex grow justify-center px-s-4 py-s-7 md:px-s-7 md:py-s-9">
        <div className="w-full max-w-[440px]">{children}</div>
      </main>

      <footer className="border-t border-edge">
        {/* No accent Rule here: the page inside this layout owns the one
            Torch rule the view is allowed. */}
        <div className="mx-auto flex max-w-[1400px] px-s-4 py-s-5 md:px-s-7">
          <p className="text-small text-steel">
            Order online. We install. We store. We swap every season.
          </p>
        </div>
      </footer>
    </div>
  );
}
