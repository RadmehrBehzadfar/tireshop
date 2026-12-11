import Link from "next/link";
import type { ReactNode } from "react";

import { Logo } from "@/components/brand/Logo";
import { Rule } from "@/components/ui";
import type { SessionUser } from "@/lib/auth/session";
import { cn } from "@/lib/cn";

import { AdminNav } from "./AdminNav";

/** What the deployment is doing, said in the shell on every page (P-004). */
export type AdminModeLine = {
  /** salesMode(): null is a deployment that does not know who holds price and stock. */
  sales: "kaissa" | "standalone" | "demo" | null;
  /** paymentMode(): null is one that does not know how customers pay. */
  payment: "pay_in_store" | "card" | null;
  /** checkBoot() problem count, for the owner only; null for staff. */
  problems: number | null;
};

const SALES_WORDS: Record<NonNullable<AdminModeLine["sales"]>, string> = {
  kaissa: "Kaissa holds price and stock",
  standalone: "Website holds price and stock",
  demo: "Demo data — nothing is real",
};

const PAYMENT_WORDS: Record<NonNullable<AdminModeLine["payment"]>, string> = {
  pay_in_store: "Reserve online, pay at the counter",
  card: "Card payments",
};

/**
 * The admin frame: a hairline status bar, the section rail, and a 1400px
 * measure. Denser than the storefront — 12px labels, tighter gutters — but the
 * same Void → Panel → Panel-2 value steps and the same chamfered surfaces. No
 * shadow separates anything from anything; the 1px Edge rule does.
 *
 * Under the bar, one line says how this deployment runs — who holds price and
 * stock, how customers pay — so nobody fits tires on the assumption they were
 * paid for online. In the hosted demo it also carries the DEMO mark and, when
 * the demo let this person in without an authenticator, says so: the waiver
 * is allowed only if it is visible (session.ts isTwoFactorWaived).
 */
export function AdminShell({
  user,
  demo,
  twoFactorWaived,
  mode,
  children,
}: {
  user: SessionUser;
  /** isDemo(): the seeded demo shop. */
  demo: boolean;
  /** twoFactorWaivedForCurrentUser(): this person is in only because the demo skips the second factor. */
  twoFactorWaived: boolean;
  mode: AdminModeLine;
  children: ReactNode;
}) {
  const isOwner = user.role === "owner";
  const problems = mode.problems ?? 0;

  return (
    <div className="min-h-screen bg-void">
      <header className="sticky top-0 z-20 border-b border-edge bg-void">
        <div className="mx-auto flex h-[64px] max-w-[1400px] items-center justify-between gap-s-4 px-s-4 lg:px-s-7">
          <div className="flex items-center gap-s-4">
            <Link href="/admin" className="flex items-center" aria-label="BandB admin">
              <Logo variant="horizontal" size={22} title={null} />
            </Link>
            <span className="hidden font-mono text-mono-label uppercase text-steel sm:inline">
              Ops console
            </span>
            {demo && (
              <span className="chamfer-7 border border-torch px-[8px] py-[2px] font-mono text-[10px] uppercase tracking-[0.14em] text-torch">
                Demo
              </span>
            )}
          </div>

          <div className="flex items-center gap-s-4">
            <Link
              href="/"
              className="hidden font-mono text-[11px] uppercase tracking-[0.14em] text-steel transition-colors hover:text-chrome sm:inline"
            >
              View shop
            </Link>
            <div className="flex items-center gap-s-2">
              <span className="hidden text-small text-chrome md:inline">{user.name}</span>
              <span
                className={cn(
                  "chamfer-7 border px-[8px] py-[2px] font-mono text-[10px] uppercase tracking-[0.14em]",
                  user.role === "owner"
                    ? "border-torch text-torch"
                    : "border-edge text-steel",
                )}
              >
                {user.role}
              </span>
            </div>
          </div>
        </div>
      </header>

      <div className="border-b border-edge bg-panel">
        <div className="mx-auto flex max-w-[1400px] flex-wrap items-center gap-x-s-5 gap-y-s-1 px-s-4 py-s-2 font-mono text-[11px] uppercase leading-[16px] tracking-[0.12em] text-steel lg:px-s-7">
          <span>
            Sales <span className="text-chrome">{mode.sales == null ? "not configured" : SALES_WORDS[mode.sales]}</span>
          </span>
          <span>
            Payment{" "}
            <span className="text-chrome">{mode.payment == null ? "not configured" : PAYMENT_WORDS[mode.payment]}</span>
          </span>
          {isOwner && problems > 0 && (
            <Link
              href="/admin/integrations"
              className="text-torch underline-offset-4 transition-colors hover:text-chrome hover:underline"
            >
              {problems} setup {problems === 1 ? "problem" : "problems"} →
            </Link>
          )}
        </div>
        {twoFactorWaived && (
          <div className="border-t border-edge">
            <p
              role="note"
              className="mx-auto flex max-w-[1400px] items-center gap-s-3 px-s-4 py-s-2 text-small text-chrome lg:px-s-7"
            >
              <span aria-hidden="true" className="h-[14px] w-[2px] shrink-0 bg-torch" />
              Two-step sign-in is off on this demo. A live shop asks every owner and staff member for a code
              from their authenticator app at each sign-in.
            </p>
          </div>
        )}
      </div>

      <div className="mx-auto flex max-w-[1400px] flex-col gap-s-5 px-s-4 py-s-5 lg:flex-row lg:gap-s-7 lg:px-s-7 lg:py-s-6">
        <aside className="lg:w-[176px] lg:shrink-0">
          <AdminNav isOwner={isOwner} />
        </aside>
        <main className="min-w-0 flex-1 pb-s-9">{children}</main>
      </div>
    </div>
  );
}

/**
 * A page's first block: eyebrow, title, one line saying what the numbers mean,
 * and at most one primary action.
 */
export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow: string;
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="mb-s-5">
      <div className="flex flex-wrap items-end justify-between gap-s-4">
        <div className="min-w-0">
          <p className="font-mono text-mono-label uppercase text-torch">{eyebrow}</p>
          <h1 className="mt-s-2 font-display text-heading uppercase text-chrome">{title}</h1>
          {description != null && (
            <p className="mt-s-2 max-w-[68ch] text-small text-steel">{description}</p>
          )}
        </div>
        {actions != null && <div className="flex shrink-0 items-center gap-s-3">{actions}</div>}
      </div>
      <Rule className="mt-s-4" />
    </div>
  );
}

/** A titled block inside a page. */
export function Section({
  title,
  description,
  actions,
  children,
  className,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("mt-s-6 first:mt-0", className)}>
      <div className="mb-s-3 flex flex-wrap items-end justify-between gap-s-3">
        <div className="min-w-0">
          <h2 className="font-display text-subhead uppercase text-chrome">{title}</h2>
          {description != null && (
            <p className="mt-s-1 max-w-[72ch] text-small text-steel">{description}</p>
          )}
        </div>
        {actions != null && <div className="flex shrink-0 items-center gap-s-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

/** A small caption under a figure. Used for "excludes cancelled" style footnotes. */
export function Footnote({ children }: { children: ReactNode }) {
  return <p className="mt-s-3 text-small text-steel">{children}</p>;
}

/** Label above a value in a definition grid. */
export function FieldLabel({ children }: { children: ReactNode }) {
  return (
    <span className="font-mono text-mono-label uppercase text-steel">{children}</span>
  );
}

/** A read-only key/value pair. Values that are data render mono via `mono`. */
export function DataPoint({
  label,
  value,
  mono = false,
  className,
}: {
  label: ReactNode;
  value: ReactNode;
  mono?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("min-w-0", className)}>
      <FieldLabel>{label}</FieldLabel>
      <div
        className={cn(
          "mt-s-1 break-words text-chrome",
          mono ? "font-mono text-mono-spec" : "text-body",
        )}
      >
        {value}
      </div>
    </div>
  );
}
