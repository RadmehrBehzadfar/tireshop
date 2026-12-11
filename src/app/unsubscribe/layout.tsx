import Link from "next/link";

import { Logo } from "@/components/brand/Logo";
import { ADDRESS_LINES, SHOP } from "@/components/shop/shop-info";

/**
 * The shell for the unsubscribe page: the auth pages' quiet frame, not the
 * storefront. Someone who clicked "stop these emails" came to do one thing;
 * a header full of tires would read as the email trying again. The footer
 * carries the shop's name and mailing address, which CASL wants within reach
 * of an unsubscribe.
 */
export default function UnsubscribeLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen flex-col bg-void">
      <header className="border-b border-edge">
        <div className="mx-auto flex max-w-[1400px] items-center justify-between gap-s-4 px-s-4 py-s-4 md:px-s-7">
          <Link href="/" aria-label={`${SHOP.legalName} home`} className="inline-flex">
            <Logo variant="horizontal" size={28} title={null} />
          </Link>
        </div>
      </header>

      <main className="flex grow justify-center px-s-4 py-s-7 md:px-s-7 md:py-s-9">
        <div className="w-full max-w-[440px]">{children}</div>
      </main>

      <footer className="border-t border-edge">
        <div className="mx-auto flex max-w-[1400px] flex-col gap-s-1 px-s-4 py-s-5 md:px-s-7">
          <p className="text-small text-steel">
            {SHOP.legalName} · {ADDRESS_LINES.join(", ")} · {SHOP.phone}
          </p>
          <p className="text-small text-steel">
            <Link
              href="/privacy"
              className="text-chrome underline decoration-edge underline-offset-4 hover:decoration-torch"
            >
              Privacy policy
            </Link>
          </p>
        </div>
      </footer>
    </div>
  );
}
