import Link from "next/link";
import type { ReactNode } from "react";

import { cn } from "@/lib/cn";

import { mergeHref, type ParamMap } from "./urls";

/**
 * The admin table.
 *
 * Hairline Edge rules, Panel-2 striping — never a zebra colour — and a 2px
 * Torch tick that appears on the hovered row only. One row is hovered at a
 * time, so the tick costs the layout nothing against the 5% Torch cap while
 * giving a dense table the positional feedback it needs.
 *
 * Wide tables scroll inside their own container. The page never scrolls
 * sideways.
 */
export function TableFrame({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("chamfer-14 border border-edge bg-panel", className)}>
      <div className="overflow-x-auto">{children}</div>
    </div>
  );
}

export function Table({
  children,
  minWidth = 760,
}: {
  children: ReactNode;
  minWidth?: number;
}) {
  return (
    <table
      className="w-full border-collapse text-left text-small"
      style={{ minWidth: `${minWidth}px` }}
    >
      {children}
    </table>
  );
}

export function THead({ children }: { children: ReactNode }) {
  return <thead className="border-b border-edge">{children}</thead>;
}

export function TBody({ children }: { children: ReactNode }) {
  return <tbody>{children}</tbody>;
}

/** The 2px marker column. Rendered in the header so the columns line up. */
export function TickHead() {
  return <th scope="col" className="w-[2px] p-0" />;
}

export function TH({
  children,
  align = "left",
  className,
}: {
  children: ReactNode;
  align?: "left" | "right" | "center";
  className?: string;
}) {
  return (
    <th
      scope="col"
      className={cn(
        "whitespace-nowrap px-s-3 py-s-3 font-mono text-mono-label uppercase text-steel",
        align === "right" && "text-right",
        align === "center" && "text-center",
        className,
      )}
    >
      {children}
    </th>
  );
}

export function TR({ children }: { children: ReactNode }) {
  return (
    <tr className="group border-b border-edge last:border-b-0 even:bg-panel-2">{children}</tr>
  );
}

/** The hover tick. Always the first cell of a row. */
export function Tick() {
  return (
    <td aria-hidden="true" className="w-[2px] p-0 group-hover:bg-torch" />
  );
}

export function TD({
  children,
  align = "left",
  mono = false,
  muted = false,
  className,
  colSpan,
}: {
  children: ReactNode;
  align?: "left" | "right" | "center";
  mono?: boolean;
  muted?: boolean;
  className?: string;
  colSpan?: number;
}) {
  return (
    <td
      colSpan={colSpan}
      className={cn(
        "px-s-3 py-s-3 align-top",
        mono ? "font-mono text-[13px] leading-[18px]" : "text-small",
        muted ? "text-steel" : "text-chrome",
        align === "right" && "text-right",
        align === "center" && "text-center",
        className,
      )}
    >
      {children}
    </td>
  );
}

/** Money always renders mono, right-aligned, so columns compare by eye. */
export function MoneyTD({
  children,
  muted = false,
  className,
}: {
  children: ReactNode;
  muted?: boolean;
  className?: string;
}) {
  return (
    <TD align="right" mono muted={muted} className={cn("whitespace-nowrap", className)}>
      {children}
    </TD>
  );
}

/** The in-cell link that opens a row's detail page. */
export function RowLink({
  href,
  children,
  mono = false,
}: {
  href: string;
  children: ReactNode;
  mono?: boolean;
}) {
  return (
    <Link
      href={href}
      className={cn(
        "underline-offset-4 transition-colors hover:text-torch hover:underline",
        mono && "font-mono",
      )}
    >
      {children}
    </Link>
  );
}

/** A sortable column header. Sorting is a link, so the view stays bookmarkable. */
export function SortTH({
  label,
  sortKey,
  activeSort,
  path,
  params,
  align = "left",
}: {
  label: string;
  sortKey: string;
  activeSort: string;
  path: string;
  params: ParamMap;
  align?: "left" | "right";
}) {
  const active = activeSort === sortKey;
  return (
    <TH align={align}>
      <Link
        href={mergeHref(path, params, { sort: sortKey, page: undefined })}
        aria-current={active ? "true" : undefined}
        className={cn(
          "inline-flex items-center gap-s-1 transition-colors hover:text-chrome",
          active && "text-chrome",
        )}
      >
        {label}
        <span aria-hidden="true" className={active ? "text-torch" : "text-transparent"}>
          ▾
        </span>
      </Link>
    </TH>
  );
}

/**
 * A header that flips between two sort keys — newest/oldest, highest/lowest.
 * One click reverses; the arrow says which way it is pointing now.
 */
export function ToggleTH({
  label,
  descKey,
  ascKey,
  activeSort,
  path,
  params,
  align = "left",
}: {
  label: string;
  descKey: string;
  ascKey: string;
  activeSort: string;
  path: string;
  params: ParamMap;
  align?: "left" | "right";
}) {
  const active = activeSort === descKey || activeSort === ascKey;
  const next = activeSort === descKey ? ascKey : descKey;
  const arrow = activeSort === ascKey ? "▴" : "▾";

  return (
    <TH align={align}>
      <Link
        href={mergeHref(path, params, { sort: next, page: undefined })}
        aria-current={active ? "true" : undefined}
        className={cn(
          "inline-flex items-center gap-s-1 transition-colors hover:text-chrome",
          active && "text-chrome",
        )}
      >
        {label}
        <span aria-hidden="true" className={active ? "text-torch" : "text-transparent"}>
          {arrow}
        </span>
      </Link>
    </TH>
  );
}

export function EmptyRow({ colSpan, children }: { colSpan: number; children: ReactNode }) {
  return (
    <tr className="border-b border-edge last:border-b-0">
      <td colSpan={colSpan} className="px-s-4 py-s-7 text-center text-small text-steel">
        {children}
      </td>
    </tr>
  );
}

export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="chamfer-14 border border-edge bg-panel px-s-5 py-s-7 text-center">
      <p className="font-mono text-mono-label uppercase text-steel">{title}</p>
      {children != null && <p className="mt-s-3 text-small text-steel">{children}</p>}
    </div>
  );
}

export function Pagination({
  path,
  params,
  page,
  pageCount,
  total,
  unit,
}: {
  path: string;
  params: ParamMap;
  page: number;
  pageCount: number;
  total: number;
  unit: string;
}) {
  if (pageCount <= 1) {
    return (
      <p className="mt-s-3 font-mono text-[11px] uppercase tracking-[0.14em] text-steel">
        {total} {unit}
      </p>
    );
  }

  return (
    <div className="mt-s-3 flex flex-wrap items-center justify-between gap-s-3">
      <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-steel">
        Page {page} of {pageCount} · {total} {unit}
      </p>
      <div className="flex items-center gap-s-2">
        <PageLink
          href={mergeHref(path, params, { page: page - 1 })}
          disabled={page <= 1}
          label="Previous"
        />
        <PageLink
          href={mergeHref(path, params, { page: page + 1 })}
          disabled={page >= pageCount}
          label="Next"
        />
      </div>
    </div>
  );
}

function PageLink({
  href,
  disabled,
  label,
}: {
  href: string;
  disabled: boolean;
  label: string;
}) {
  const shell =
    "chamfer-7 border px-s-3 py-[6px] font-mono text-[11px] uppercase tracking-[0.14em]";
  if (disabled) {
    return (
      <span aria-disabled="true" className={cn(shell, "border-edge text-disabled-text")}>
        {label}
      </span>
    );
  }
  return (
    <Link
      href={href}
      className={cn(shell, "border-edge text-chrome transition-colors hover:border-steel")}
    >
      {label}
    </Link>
  );
}
