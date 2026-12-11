import Link from "next/link";

import { Logo } from "@/components/brand/Logo";
import { CATEGORIES, categoryHref } from "@/components/shop/categories";
import { Rule } from "@/components/ui";

import { ADDRESS_LINES, HOURS, SHOP } from "./shop-info";

type FooterLink = { href: string; label: string };

type FooterColumn = {
  id: string;
  heading: string;
  /** Each group is its own list, with a little air between them. */
  groups: FooterLink[][];
};

/* The six categories come straight from categories.ts — the same list, in the
   same order, as the header menu. The footer shows no counts, so it loads
   nothing and stays a plain server component. */
const COLUMNS: FooterColumn[] = [
  {
    id: "footer-shop",
    heading: "Shop",
    groups: [
      [
        { href: "/tires", label: "All tires" },
        ...CATEGORIES.map((category) => ({
          href: categoryHref(category.slug),
          label: `${category.label} tires`,
        })),
      ],
      [
        { href: "/fitment", label: "Find my size" },
        { href: "/fitment?tab=type&choose=1", label: "Help me choose" },
      ],
    ],
  },
  {
    id: "footer-services",
    heading: "Services",
    groups: [
      [
        { href: "/storage", label: "Seasonal storage" },
        { href: "/services", label: "Installation" },
        { href: "/services#labour", label: "Repairs and alignment" },
        { href: "/cart", label: "Your cart" },
      ],
    ],
  },
];

/* Reachable from every storefront page (CPA 2002 s.38 / O.Reg 17/05 s.32,
   PIPEDA openness): the same three documents src/lib/compliance/legal.ts
   serves, at the same paths. */
const LEGAL: FooterLink[] = [
  { href: "/privacy", label: "Privacy policy" },
  { href: "/terms", label: "Terms of sale" },
  { href: "/storage-terms", label: "Storage terms" },
];

/* 44px tall so every row is a comfortable thumb target; the height is the
   spacing, so the lists carry no gap of their own. */
const LINK =
  "inline-flex min-h-[44px] items-center text-body text-chrome hover:text-torch motion-safe:transition-colors";

/**
 * `demo` comes from the server layout (isDemo() is server-only): the demo
 * line, and its link to the demo inbox, show on a demo deployment and nowhere
 * else. A live shop's footer never says "demo".
 */
export function Footer({ demo = false }: { demo?: boolean }) {
  return (
    <footer className="mt-s-9 border-t border-edge bg-panel">
      {/* The positioning line opens on Archivo's width axis as it comes up the
          screen and rests on the locked 100% (src/app/motion.css). */}
      <div aria-hidden="true" className="overflow-clip border-b border-edge">
        <p className="scrub-stretch mx-auto max-w-[1400px] px-s-4 py-s-7 font-display text-display-xl whitespace-nowrap text-chrome uppercase lg:px-s-7">
          We swap every season
        </p>
      </div>
      <div className="mx-auto max-w-[1400px] px-s-4 py-s-8 lg:px-s-7">
        <div className="grid gap-s-7 md:grid-cols-2 lg:grid-cols-[minmax(0,1.4fr)_repeat(3,minmax(0,1fr))]">
          <div>
            <Logo variant="primary" size={44} title={SHOP.operatingName} className="text-chrome" />
            <p className="mt-s-4 max-w-[34ch] text-body text-steel">{SHOP.positioning}</p>
            <Rule kind="accent" className="mt-s-4" />
            <p className="mt-s-4 font-mono text-[12px] leading-[18px] tracking-[0.08em] text-steel uppercase">
              Established {SHOP.established}
            </p>
          </div>

          {COLUMNS.map((column) => (
            <nav key={column.id} aria-labelledby={column.id}>
              <h2 id={column.id} className="font-mono text-mono-label text-steel uppercase">
                {column.heading}
              </h2>
              {column.groups.map((group, index) => (
                <ul key={group[0]?.href ?? index} className={index === 0 ? "mt-s-2" : "mt-s-4"}>
                  {group.map((link) => (
                    <li key={link.href}>
                      <Link href={link.href} className={LINK}>
                        {link.label}
                      </Link>
                    </li>
                  ))}
                </ul>
              ))}
            </nav>
          ))}

          <div>
            <h2 className="font-mono text-mono-label text-steel uppercase">The shop</h2>
            <address className="mt-s-4 flex flex-col gap-s-1 text-body text-chrome not-italic">
              {ADDRESS_LINES.map((line) => (
                <span key={line}>{line}</span>
              ))}
              <a
                href={SHOP.phoneHref}
                className="inline-flex min-h-[44px] items-center self-start font-mono text-mono-spec text-chrome hover:text-torch motion-safe:transition-colors"
              >
                {SHOP.phone}
              </a>
              <a
                href={`mailto:${SHOP.email}`}
                className="inline-flex min-h-[44px] items-center self-start text-body text-steel hover:text-torch motion-safe:transition-colors"
              >
                {SHOP.email}
              </a>
            </address>

            <dl className="mt-s-5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-s-4 gap-y-s-1">
              {HOURS.map((entry) => (
                <div key={entry.days} className="contents">
                  <dt className="font-mono text-[12px] leading-[20px] tracking-[0.08em] text-steel uppercase">
                    {entry.days}
                  </dt>
                  <dd className="font-mono text-[12px] leading-[20px] text-chrome">{entry.open}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>

        <Rule className="mt-s-8" />

        <div className="mt-s-5 flex flex-col gap-s-2 text-small text-steel md:flex-row md:flex-wrap md:items-center md:justify-between md:gap-x-s-6">
          <p>
            © {SHOP.established}–{new Date().getFullYear()} {SHOP.legalName}. Serving {SHOP.serviceArea}.
          </p>
          <nav aria-labelledby="footer-legal">
            <h2 id="footer-legal" className="sr-only">
              Legal
            </h2>
            <ul className="flex flex-wrap gap-x-s-5">
              {LEGAL.map((link) => (
                <li key={link.href}>
                  <Link
                    href={link.href}
                    className="inline-flex min-h-[44px] items-center text-small text-steel hover:text-torch motion-safe:transition-colors"
                  >
                    {link.label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
          {/* The only payment mode the site has (paymentMode() in
              src/lib/platform/settings.ts): reserve online, pay at the counter. */}
          <p className="font-mono text-[11px] tracking-[0.18em] uppercase">
            Order online · pay in store · no card details taken online
          </p>
        </div>
        {demo ? (
          <p className="mt-s-3 text-small text-steel">
            <span className="font-mono text-[11px] tracking-[0.18em] text-chrome uppercase">Demo shop</span>
            {" — "}no real orders or email. Sent mail is in the{" "}
            <Link
              href="/demo/inbox"
              className="text-chrome underline decoration-edge underline-offset-4 hover:decoration-torch"
            >
              demo inbox
            </Link>
            .
          </p>
        ) : null}
      </div>
    </footer>
  );
}

export default Footer;
