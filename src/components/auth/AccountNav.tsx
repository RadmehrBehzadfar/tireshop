"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import { cn } from "@/lib/cn";
import { ACCOUNT_LINKS } from "./routes";

/**
 * The account sidebar. A 2px Torch bar marks the current section — the whole
 * Torch budget for the shell, so nothing else in the chrome is orange.
 *
 * Scrolls horizontally under `md`, where a sidebar would eat the page.
 */
export function AccountNav() {
  const pathname = usePathname();

  return (
    <nav
      aria-label="Account"
      className="-mx-s-4 shrink-0 overflow-x-auto px-s-4 md:mx-0 md:w-[208px] md:overflow-visible md:px-0"
    >
      <ul className="flex gap-s-1 md:flex-col">
        {ACCOUNT_LINKS.map((link) => {
          const active =
            link.href === "/account"
              ? pathname === "/account"
              : pathname === link.href || pathname.startsWith(`${link.href}/`);

          return (
            <li key={link.href}>
              <Link
                href={link.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex items-center gap-s-3 whitespace-nowrap py-s-3 pr-s-4 font-display text-[13px] font-extrabold uppercase tracking-[0.06em]",
                  active ? "text-chrome" : "text-steel hover:text-chrome",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "h-[14px] w-[2px] shrink-0",
                    active ? "bg-torch" : "bg-edge",
                  )}
                />
                {link.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
