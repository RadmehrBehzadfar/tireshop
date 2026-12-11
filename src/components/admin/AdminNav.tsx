"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import { cn } from "@/lib/cn";

export type AdminNavItem = {
  href: string;
  label: string;
  /**
   * Owner-only sections are left out of a staff member's rail entirely. That
   * is tidiness, not access control: each of those pages, its queries and its
   * actions refuse a staff session on their own.
   */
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
  { href: "/admin/chat", label: "Chat", ownerOnly: true },
  { href: "/admin/exports", label: "Exports", ownerOnly: true },
  { href: "/admin/staff", label: "Staff", ownerOnly: true },
  { href: "/admin/integrations", label: "Integrations", ownerOnly: true },
];

function isActive(pathname: string, href: string): boolean {
  return href === "/admin" ? pathname === "/admin" : pathname.startsWith(href);
}

/**
 * The section rail. Client-side only because it needs the current path; the
 * active marker is a 2px Torch bar rather than a fill, so a dozen nav items
 * cost the layout almost none of its Torch budget.
 */
export function AdminNav({ isOwner }: { isOwner: boolean }) {
  const pathname = usePathname();
  const items = ADMIN_NAV.filter((item) => isOwner || !item.ownerOnly);

  return (
    <nav aria-label="Admin sections" className="lg:sticky lg:top-[96px]">
      <ul className="flex gap-s-1 overflow-x-auto lg:flex-col lg:overflow-visible">
        {items.map((item) => {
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
