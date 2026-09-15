"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import { cn } from "@/lib/cn";

export type AdminNavItem = {
  href: string;
  label: string;
  /** Owner-only sections are still rendered for staff, just not linked. */
  ownerOnly?: boolean;
};

export const ADMIN_NAV: AdminNavItem[] = [
  { href: "/admin", label: "Dashboard" },
  { href: "/admin/orders", label: "Orders" },
  { href: "/admin/customers", label: "Customers" },
  { href: "/admin/products", label: "Catalogue" },
  { href: "/admin/promotions", label: "Promotions" },
  { href: "/admin/storage", label: "Storage" },
  { href: "/admin/appointments", label: "Bays" },
  { href: "/admin/emails", label: "Emails" },
  { href: "/admin/reports", label: "Reports" },
];

function isActive(pathname: string, href: string): boolean {
  return href === "/admin" ? pathname === "/admin" : pathname.startsWith(href);
}

/**
 * The section rail. Client-side only because it needs the current path; the
 * active marker is a 2px Torch bar rather than a fill, so eight nav items cost
 * the layout almost none of its Torch budget.
 */
export function AdminNav() {
  const pathname = usePathname();

  return (
    <nav aria-label="Admin sections" className="lg:sticky lg:top-[96px]">
      <ul className="flex gap-s-1 overflow-x-auto lg:flex-col lg:overflow-visible">
        {ADMIN_NAV.map((item) => {
          const active = isActive(pathname, item.href);
          return (
            <li key={item.href} className="shrink-0 lg:shrink">
              <Link
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "relative flex items-center gap-s-3 whitespace-nowrap px-s-3 py-s-2 font-mono text-[12px] uppercase leading-[16px] tracking-[0.08em] transition-colors",
                  active
                    ? "bg-panel text-chrome"
                    : "text-steel hover:bg-panel hover:text-chrome",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "h-[14px] w-[2px] shrink-0",
                    active ? "bg-torch" : "bg-transparent",
                  )}
                />
                {item.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
