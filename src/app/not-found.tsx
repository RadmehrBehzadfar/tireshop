import type { Metadata } from "next";
import Link from "next/link";

import { Logo } from "@/components/brand/Logo";
import { SHOP } from "@/components/shop/shop-info";
import { Button, Rule } from "@/components/ui";

export const metadata: Metadata = {
  title: "Page not found",
  robots: { index: false, follow: false },
};

/**
 * Any URL that matches nothing, and every notFound() without a closer
 * not-found of its own: an unknown SKU, an order reference that is not yours,
 * the studio in production.
 *
 * Deliberately free of data access: it renders when things are already going
 * wrong, and must not be able to fail itself.
 */
export default function NotFound() {
  return (
    <div className="flex min-h-screen flex-col bg-void">
      <header className="border-b border-edge">
        <div className="mx-auto flex max-w-[1400px] items-center justify-between gap-s-4 px-s-4 py-s-4 md:px-s-7">
          <Link href="/" aria-label={`${SHOP.operatingName} home`} className="inline-flex">
            <Logo variant="horizontal" size={28} title={null} />
          </Link>
        </div>
      </header>

      <main className="flex grow justify-center px-s-4 py-s-7 md:px-s-7 md:py-s-9">
        <div className="flex w-full max-w-[560px] flex-col gap-s-6">
          <header className="flex flex-col gap-s-3">
            <span className="font-mono text-mono-label uppercase text-steel">Error 404</span>
            <h1 className="text-heading text-chrome">Nothing at this address</h1>
            <Rule kind="accent" />
          </header>

          <p className="text-body text-steel">
            The page may have moved, or the link was mistyped. A tire we no longer
            carry lands here too — search by size and the current range comes up.
          </p>

          <div className="flex flex-wrap gap-s-3">
            <Button href="/tires">Shop tires</Button>
            <Button variant="secondary" href="/">
              Back to the shop
            </Button>
          </div>

          <p className="text-small text-steel">
            Looking for something specific? Call the shop on{" "}
            <a href={SHOP.phoneHref} className="font-mono text-chrome hover:text-torch">
              {SHOP.phone}
            </a>
            .
          </p>
        </div>
      </main>
    </div>
  );
}
