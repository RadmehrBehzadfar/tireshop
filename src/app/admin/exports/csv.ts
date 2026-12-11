/**
 * CSV for the owner's exports (P-066): cell encoding, the streamed response,
 * and the owner gate every export route opens with.
 *
 * ── WHY EVERY CELL IS NEUTRALISED ───────────────────────────────────────────
 * Names, emails, notes and tire descriptions are typed by customers. A cell
 * that starts with `=`, `+`, `-` or `@` is a formula to Excel and Sheets, so
 * "=HYPERLINK(...)" in a customer's name would run on the bookkeeper's
 * machine. Text cells that start with one of those (or a tab or carriage
 * return, or one of them after leading spaces, or a full-width form) are
 * prefixed with a single quote, which spreadsheets display as text, and any
 * cell holding a character a parser could split on — comma, semicolon, tab —
 * is quoted, so a semicolon-locale spreadsheet cannot split "Bob;=1+1" into
 * a formula cell. Money and counts are written by this code, never typed,
 * and are left as numbers.
 * ────────────────────────────────────────────────────────────────────────────
 */

import "server-only";

import { headers } from "next/headers";

import { db } from "@/db";
import { ownerActor } from "@/lib/admin/access";
import { recordAudit } from "@/lib/admin/audit";
import type { ExportCursor } from "@/lib/admin/queries";
import { EXPORT_BATCH } from "@/lib/admin/queries";
import { formatDayTime, parseDayEnd, parseDayStart, shopTime, startOfMonth, startOfNextMonth, toDateInput } from "@/lib/admin/time";
import { getSession } from "@/lib/auth/session";
import { log } from "@/lib/platform/log";
import { formatStoredCentsPlain } from "@/lib/admin/status";

/**
 * Integer cents, written as dollars with two decimals. Through
 * `formatStoredCentsPlain`, not `formatCentsPlain`: a totals row over a
 * multi-year range passes the money path's $10M cap legitimately, and a
 * thrown RangeError would turn the download into a 500.
 */
export type Money = { readonly cents: number };
export type CsvCell = string | number | boolean | null | undefined | Money;

export function money(cents: number | null | undefined): Money | null {
  return cents == null ? null : { cents };
}

/** A Toronto date and time, `2026-09-08 14:43`, or empty. */
export function when(ms: number | null | undefined): string {
  return ms == null ? "" : formatDayTime(ms);
}

/* A formula start: = + - @ (or their full-width forms, which some
   spreadsheets fold to the ASCII ones), also after leading whitespace, which
   a spreadsheet may trim; or a leading tab or carriage return. */
const FORMULA_START = /^\s*[=+\-@＝＋－＠]|^[\t\r]/;
/* Quoted: anything a parser could split on — the comma, and also the
   semicolon and the tab, which a semicolon-locale Excel or a tab-sniffing
   importer treats as separators (an unquoted "Bob;=1+1" would become a
   second cell that starts a formula) — plus quotes, line breaks and edge
   whitespace. */
const NEEDS_QUOTES = /[",;\t\r\n]|^\s|\s$/;

export function csvCell(value: CsvCell): string {
  if (value == null) return "";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "object") return formatStoredCentsPlain(value.cents);
  let text = value;
  if (FORMULA_START.test(text)) text = `'${text}`;
  return NEEDS_QUOTES.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** One RFC 4180 record, CRLF-terminated. */
export function csvLine(cells: readonly CsvCell[]): string {
  return `${cells.map(csvCell).join(",")}\r\n`;
}

function headersFor(filename: string): HeadersInit {
  return {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": `attachment; filename="${filename}"`,
    // Customer data must not sit in a shared cache, or in the browser's.
    "cache-control": "no-store, private",
    "x-content-type-options": "nosniff",
  };
}

/** `bandb-orders-2026-09-24.csv`. */
export function exportFilename(name: string, now = Date.now()): string {
  return `bandb-${name}-${toDateInput(now)}.csv`;
}

/**
 * Streams a cursor as CSV, one keyset batch per pull, so a file of any length
 * never sits in memory. A UTF-8 byte order mark leads, or Excel reads "Café"
 * as mojibake. A read that fails mid-file errors the stream — the download
 * fails visibly rather than ending short and looking complete — and has
 * already been logged by the query layer.
 */
export function streamCsv<T extends { id: number }>(
  filename: string,
  header: readonly string[],
  cursor: ExportCursor<T>,
  toCells: (row: T) => readonly CsvCell[],
): Response {
  const encoder = new TextEncoder();
  let after = 0;
  let headerSent = false;

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!headerSent) {
        headerSent = true;
        controller.enqueue(encoder.encode(`﻿${csvLine(header)}`));
        return;
      }
      const batch = await cursor.next(after);
      if (batch.length > 0) {
        after = batch[batch.length - 1].id;
        controller.enqueue(encoder.encode(batch.map((row) => csvLine(toCells(row))).join("")));
      }
      if (batch.length < EXPORT_BATCH) controller.close();
    },
  });

  return new Response(body, { status: 200, headers: headersFor(filename) });
}

/** A small CSV built in memory (the HST report: one row per month). */
export function csvResponse(filename: string, lines: readonly (readonly CsvCell[])[]): Response {
  return new Response(`﻿${lines.map(csvLine).join("")}`, {
    status: 200,
    headers: headersFor(filename),
  });
}

/**
 * The gate every export opens with. 404 rather than 401 or a redirect: a
 * signed-out visitor or a staff session should not learn that a path hands
 * out the customer list. The query layer checks the owner role again when the
 * export is opened.
 */
export async function ownerOrNotFound(): Promise<Response | null> {
  /* A download started from another site — a link or an image on a page the
     owner happens to visit — is refused before the session is even read.
     Every current browser sends Sec-Fetch-Site: "same-origin" is a click
     inside the admin, "none" a typed or bookmarked address. A request with
     no header at all is not from a browser, so it cannot ride the owner's
     cookie unless the cookie was stolen; it meets the owner check below. */
  const fetchSite = (await headers()).get("sec-fetch-site");
  if (fetchSite != null && fetchSite !== "same-origin" && fetchSite !== "none") {
    log.warn("admin.export_refused_cross_site", { fetchSite: fetchSite.slice(0, 20) });
    return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  }
  const session = await getSession();
  if (session?.role === "owner") return null;
  log.warn("admin.export_refused", { userId: session?.id ?? null, role: session?.role ?? null });
  return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
}

/** `?from=2026-01-01&to=2026-03-31` as a placed-date range, each end optional. */
export function dayRange(url: URL): { from: number | null; to: number | null } {
  return {
    from: parseDayStart(url.searchParams.get("from")),
    to: parseDayEnd(url.searchParams.get("to")),
  };
}

const MONTH_INPUT = /^(\d{4})-(\d{2})$/;

function parseMonth(value: string | null): number | null {
  const match = MONTH_INPUT.exec((value ?? "").trim());
  if (!match) return null;
  const month = Number(match[2]);
  if (month < 1 || month > 12) return null;
  return shopTime(Number(match[1]), month, 1);
}

/**
 * `?from=2026-01&to=2026-12` as a month range: from the start of the first
 * month to the end of the last. Defaults to the twelve months ending with the
 * current one, and never runs past the end of the current month.
 */
export function monthRange(url: URL, now = Date.now()): { from: number; to: number } {
  const endOfThisMonth = startOfNextMonth(now);
  const toMonth = parseMonth(url.searchParams.get("to"));
  const to = Math.min(toMonth == null ? endOfThisMonth : startOfNextMonth(toMonth), endOfThisMonth);
  let from = parseMonth(url.searchParams.get("from"));
  if (from == null || from >= to) {
    from = startOfMonth(to - 1);
    for (let index = 0; index < 11; index += 1) from = startOfMonth(from - 1);
  }
  return { from, to };
}

/** `2026-01-01 to 2026-03-31`, `from 2026-01-01`, or `everything`, for the audit line. */
export function describeRange(range: { from: number | null; to: number | null }): string {
  // `to` is an exclusive end; the last day included is the one before it.
  const last = range.to == null ? null : toDateInput(range.to - 1);
  if (range.from == null && last == null) return "everything";
  if (range.from == null) return `up to ${last}`;
  if (last == null) return `from ${toDateInput(range.from)}`;
  return `${toDateInput(range.from)} to ${last}`;
}

/**
 * Write the audit line for an export before a byte of it is sent (P-066):
 * who, which file, which range, from where. A download of the customer list
 * is a privileged read and has to leave a trace; if the line cannot be
 * written the export is not served (the error becomes a 500 rather than an
 * unrecorded download). There is no transaction to join, so the line goes
 * through the global database handle.
 *
 * Runs after `ownerOrNotFound()`, so the caller is already known to be the
 * owner; `ownerActor()` re-resolves them with the request's IP.
 */
export async function auditExport(file: string, range: string): Promise<void> {
  const actor = await ownerActor();
  await recordAudit(
    db,
    actor,
    {
      action: "export",
      entity: "export",
      entityId: null,
      summary: `Downloaded ${file} (${range})`,
      after: { file, range },
    },
    Date.now(),
  );
}
