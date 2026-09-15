/**
 * /admin/integrations — the POS boundary, for the owner.
 *
 * Two integrations live on this page, and they are not the same thing.
 *
 * **Kaissa** is the shop's real POS. It is a *pull* API: this website reads
 * Kaissa's catalogue and stock, sends web orders into Kaissa, and reads their
 * status back. Kaissa never calls this website. Everything under "Kaissa" is
 * that integration — whether it is switched on, whether it answers, when the
 * catalogue was last read, and which orders are stuck and why.
 *
 * **The inbound push API** (`/api/pos/v1`) came first, written before the POS
 * was named, for a till that would push at us. It is off by default and the
 * Kaissa integration does not use it. It stays on this page because it is
 * still wired to the outbox, and because an operator needs to be able to see
 * that it is off.
 *
 * Nothing here runs on a timer, and loading the page never drains a queue,
 * syncs a catalogue or pings Kaissa about an order. A page that quietly
 * mutates state when you look at it is a page you cannot trust to diagnose
 * anything. The one read that does leave the building is an unauthenticated
 * `GET /health` ping, which proves the function is up and changes nothing.
 *
 * The storefront key is never rendered, in whole or in part. This page only
 * ever says whether it is set.
 */

import { sql } from "drizzle-orm";
import Link from "next/link";
import { redirect } from "next/navigation";

import { KaissaPanel } from "@/components/admin/KaissaPanel";
import { PageHeader, Section } from "@/components/admin/Shell";
import { StatGrid, StatTile } from "@/components/admin/Stat";
import { StatusPill } from "@/components/admin/StatusPill";
import {
  EmptyRow,
  RowLink,
  TBody,
  TD,
  TH,
  THead,
  TR,
  Table,
  TableFrame,
  Tick,
  TickHead,
} from "@/components/admin/Table";
import { Button, Card, Rule, SpecBadge } from "@/components/ui";
import { db, isDatabaseReady, type PosOutboxRow, type PosSyncLogRow } from "@/db";
import { requireRole } from "@/lib/auth/session";
import { syncCatalogueNow, retryPendingOrdersNow, refreshOrderStatusesNow } from "@/lib/admin/kaissa-actions";
import type { StatusTone } from "@/lib/admin/status";
import { formatDayTime, requestNow } from "@/lib/admin/time";
import { cn } from "@/lib/cn";
import { kaissaHealth } from "@/lib/kaissa/client";
import { configProblems, isKaissaEnabled, shopSettings } from "@/lib/kaissa/config";
import { kaissaStatusLabel } from "@/lib/kaissa/status";
import { resolvePosAdapter } from "@/lib/pos/adapter";
import {
  inboundPosApiEnabled,
  inboundPosWebhooksEnabled,
  posKeyState,
  webhookSecretState,
} from "@/lib/pos/http";
import {
  DEFAULT_DRAIN_LIMIT,
  MAX_DELIVERY_ATTEMPTS,
  drain,
  enqueueFullBackfill,
  outboxSummary,
  recentOutboxRows,
  recentSyncLog,
  retryOutboxRows,
} from "@/lib/pos/outbox";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Integrations · Fahrenheit Tire",
};

/* ────────────────────────────────────────────────────────────────────────────
   Server actions for the old push API

   Kaissa's three jobs live in lib/admin/kaissa-actions and return an
   ActionState to the panel. These three predate that and redirect with a
   summary in the query string; both re-check the owner role first, which is
   the part that matters.
   ──────────────────────────────────────────────────────────────────────────*/

async function drainNow(): Promise<void> {
  "use server";
  await requireRole("owner");
  const report = await drain({ limit: DEFAULT_DRAIN_LIMIT, workerId: "admin@integrations" });
  const params = new URLSearchParams({
    did: "drain",
    sent: String(report.sent),
    skipped: String(report.skipped),
    failed: String(report.failed),
    dead: String(report.dead),
    conflicts: String(report.conflicts),
    ms: String(report.durationMs),
  });
  redirect(`/admin/integrations?${params.toString()}`);
}

async function queueBackfill(): Promise<void> {
  "use server";
  await requireRole("owner");
  const report = enqueueFullBackfill();
  const params = new URLSearchParams({
    did: "backfill",
    products: String(report.products),
    customers: String(report.customers),
    orders: String(report.orders),
  });
  redirect(`/admin/integrations?${params.toString()}`);
}

async function retryStuck(): Promise<void> {
  "use server";
  await requireRole("owner");
  const count = retryOutboxRows(["failed", "dead"]);
  redirect(`/admin/integrations?did=retry&rows=${count}`);
}

/* ────────────────────────────────────────────────────────────────────────────
   Kaissa reads

   Raw SQL rather than the query layer: these are only ever read by this one
   owner-only page, and every one of them is wrapped, because a database file
   that predates the Kaissa tables must render an empty page rather than a
   stack trace.
   ──────────────────────────────────────────────────────────────────────────*/

type SyncRunRow = {
  id: number;
  kind: string;
  startedAt: number;
  finishedAt: number | null;
  status: string;
  pages: number;
  productsSeen: number;
  productsUpserted: number;
  productsDeactivated: number;
  errorCode: string | null;
  requestId: string | null;
  message: string | null;
};

type OrderStateRow = { state: string; count: number; latestAt: number | null };

type KaissaOrderRowView = {
  orderId: number;
  reference: string | null;
  externalOrderId: string;
  state: string;
  orderNumber: string | null;
  kaissaStatus: string | null;
  attempts: number;
  lastErrorCode: string | null;
  lastHttpStatus: number | null;
  lastRequestId: string | null;
  lastUserMessage: string | null;
  exceptionsJson: string | null;
  updatedAt: number;
};

type ListingTotals = { listings: number; orderable: number };

function safely<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

function readSyncRuns(): SyncRunRow[] {
  return safely(
    () =>
      db.all<SyncRunRow>(sql`
        select id as id, kind as kind, started_at as startedAt, finished_at as finishedAt,
               status as status, pages as pages, products_seen as productsSeen,
               products_upserted as productsUpserted, products_deactivated as productsDeactivated,
               error_code as errorCode, request_id as requestId, message as message
        from kaissa_sync_runs
        order by started_at desc, id desc
        limit 5
      `),
    [],
  );
}

function readOrderStates(): OrderStateRow[] {
  return safely(
    () =>
      db.all<OrderStateRow>(sql`
        select state as state, count(*) as count, max(updated_at) as latestAt
        from kaissa_orders
        group by state
        order by count desc, state asc
      `),
    [],
  );
}

function readKaissaOrders(): KaissaOrderRowView[] {
  return safely(
    () =>
      db.all<KaissaOrderRowView>(sql`
        select k.order_id as orderId, o.reference as reference,
               k.external_order_id as externalOrderId, k.state as state,
               k.kaissa_order_number as orderNumber, k.kaissa_status as kaissaStatus,
               k.attempts as attempts, k.last_error_code as lastErrorCode,
               k.last_http_status as lastHttpStatus, k.last_request_id as lastRequestId,
               k.last_user_message as lastUserMessage, k.exceptions as exceptionsJson,
               k.updated_at as updatedAt
        from kaissa_orders k
        left join orders o on o.id = k.order_id
        order by k.updated_at desc, k.id desc
        limit 15
      `),
    [],
  );
}

function readListingTotals(): ListingTotals {
  return safely(
    () =>
      db.get<ListingTotals>(sql`
        select count(*) as listings,
               coalesce(sum(case when orderable = 1 then 1 else 0 end), 0) as orderable
        from kaissa_listings
      `) ?? { listings: 0, orderable: 0 },
    { listings: 0, orderable: 0 },
  );
}

function readQueuedEmails(): number {
  return safely(
    () =>
      db.get<{ count: number }>(sql`
        select count(*) as count from email_outbox where status = 'queued'
      `)?.count ?? 0,
    0,
  );
}

/** Kaissa's exception text is typed by shop staff. It renders as text, never as HTML. */
type ExceptionView = {
  reference: string;
  orderId: number;
  kind: string;
  severity: string;
  detail: string;
  at: number;
};

function collectExceptions(rows: KaissaOrderRowView[]): ExceptionView[] {
  const out: ExceptionView[] = [];
  for (const row of rows) {
    if (row.exceptionsJson == null || row.exceptionsJson.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.exceptionsJson);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    for (const entry of parsed.slice(0, 20)) {
      const record = (typeof entry === "object" && entry !== null ? entry : {}) as Record<
        string,
        unknown
      >;
      out.push({
        reference: row.orderNumber ?? row.reference ?? row.externalOrderId,
        orderId: row.orderId,
        kind: typeof record.kind === "string" ? record.kind.slice(0, 60) : "unknown",
        severity: record.severity === "error" ? "error" : "warning",
        detail:
          typeof record.detail === "string" && record.detail.trim() !== ""
            ? record.detail.slice(0, 300)
            : "No detail given.",
        at: row.updatedAt,
      });
    }
  }
  // Errors first: a warning is a note for later, an error is someone's money.
  return out
    .sort((a, b) => (a.severity === b.severity ? b.at - a.at : a.severity === "error" ? -1 : 1))
    .slice(0, 12);
}

/* ────────────────────────────────────────────────────────────────────────────
   Small presentational pieces

   Page-local on purpose: a status tag that is only ever a queue state does not
   belong in the shared design system, and adding a colour variant to a locked
   primitive for one screen would widen it.
   ──────────────────────────────────────────────────────────────────────────*/

const TAG_BASE =
  "inline-flex items-center whitespace-nowrap chamfer-8 border px-[8px] py-[3px] font-mono text-[11px] leading-[14px] tracking-[0.12em] uppercase";

const TAG_TONE = {
  neutral: "border-edge text-steel",
  good: "border-edge text-confirm",
  bad: "border-torch text-torch",
  quiet: "border-edge text-disabled-text",
} as const;

function Tag({
  tone = "neutral",
  children,
}: {
  tone?: keyof typeof TAG_TONE;
  children: React.ReactNode;
}) {
  return <span className={cn(TAG_BASE, TAG_TONE[tone])}>{children}</span>;
}

const OUTBOX_TONE: Record<string, keyof typeof TAG_TONE> = {
  pending: "neutral",
  claimed: "neutral",
  sent: "good",
  failed: "bad",
  dead: "bad",
};

const LOG_TONE: Record<string, keyof typeof TAG_TONE> = {
  ok: "good",
  skipped: "quiet",
  error: "bad",
  conflict: "bad",
};

const DELIVERY_LABELS: Record<string, string> = {
  pending: "Waiting",
  sent: "Delivered",
  refused: "Refused",
  failed: "Failed",
  abandoned: "Abandoned",
};

const DELIVERY_TONES: Record<string, StatusTone> = {
  pending: "attention",
  sent: "good",
  refused: "attention",
  failed: "attention",
  abandoned: "dead",
};

const KAISSA_TONE: Record<"neutral" | "confirm" | "attention", StatusTone> = {
  neutral: "neutral",
  confirm: "good",
  attention: "attention",
};

function ago(ms: number | null | undefined, now: number): string {
  if (ms == null) return "—";
  const diff = now - ms;
  const future = diff < 0;
  const abs = Math.abs(diff);
  const units: [number, string][] = [
    [86_400_000, "d"],
    [3_600_000, "h"],
    [60_000, "m"],
    [1_000, "s"],
  ];
  for (const [size, suffix] of units) {
    if (abs >= size) {
      const value = Math.floor(abs / size);
      return future ? `in ${value}${suffix}` : `${value}${suffix} ago`;
    }
  }
  return "just now";
}

function readField(value: unknown, key: string): string | null {
  if (typeof value !== "object" || value === null) return null;
  const found = (value as Record<string, unknown>)[key];
  if (typeof found === "string") return found;
  if (typeof found === "number") return String(found);
  return null;
}

/** One line describing what an outbox row is carrying, without dumping JSON. */
function describePayload(row: PosOutboxRow): string {
  let data: unknown;
  try {
    const parsed: unknown = JSON.parse(row.payload);
    data = readField(parsed, "entity") != null ? (parsed as { data?: unknown }).data : parsed;
  } catch {
    return `#${row.entityId}`;
  }

  switch (row.entity) {
    case "order":
      return readField(data, "reference") ?? readField(data, "externalRef") ?? `#${row.entityId}`;
    case "product":
      return readField(data, "sku") ?? `#${row.entityId}`;
    case "customer":
      return readField(data, "email") ?? `#${row.entityId}`;
    case "inventory_movement": {
      const sku = readField(data, "sku");
      const delta = readField(data, "delta");
      if (sku && delta) return `${sku} ${Number(delta) > 0 ? "+" : ""}${delta}`;
      return sku ?? `#${row.entityId}`;
    }
    default:
      return `#${row.entityId}`;
  }
}

function Label({ children }: { children: React.ReactNode }) {
  return <p className="font-mono text-mono-label uppercase text-steel">{children}</p>;
}

/* ────────────────────────────────────────────────────────────────────────────
   Page
   ──────────────────────────────────────────────────────────────────────────*/

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function one(params: Record<string, string | string[] | undefined>, key: string): string | null {
  const value = params[key];
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

export default async function IntegrationsPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  await requireRole("owner");

  const params = await searchParams;
  const now = requestNow();

  if (!isDatabaseReady()) {
    return (
      <>
        <PageHeader eyebrow="Admin · integrations" title="Integrations" />
        <Card>
          <p className="text-body text-steel">
            The database has not been created yet. Run{" "}
            <code className="text-chrome">npm run db:reset</code> and reload.
          </p>
        </Card>
      </>
    );
  }

  /* ── Kaissa ─────────────────────────────────────────────────────────── */

  const kaissaOn = isKaissaEnabled();
  const settings = shopSettings();
  const kaissaProblems = configProblems();

  // One unauthenticated GET. It proves the function is up; it does not prove
  // the key works, and it never carries the key.
  const health = kaissaOn
    ? await kaissaHealth()
    : { ok: false, apiVersion: null, requestId: null, errorCode: "NOT_CONFIGURED" };

  const syncRuns = readSyncRuns();
  const lastRun = syncRuns[0] ?? null;
  const orderStates = readOrderStates();
  const kaissaOrders = readKaissaOrders();
  const exceptions = collectExceptions(kaissaOrders);
  const listings = readListingTotals();
  const queuedEmails = readQueuedEmails();

  const waiting = orderStates
    .filter((row) => row.state === "pending" || row.state === "failed")
    .reduce((total, row) => total + row.count, 0);

  /* ── The old push API ───────────────────────────────────────────────── */

  const resolution = resolvePosAdapter();
  const keys = posKeyState();
  const webhook = webhookSecretState();
  const summary = outboxSummary(now);
  const outboxRows = recentOutboxRows(12);
  const logRows = recentSyncLog(12);
  const posOpen = inboundPosApiEnabled();
  const posProblems = [resolution.problem, keys.problem, webhook.problem].filter(
    (problem): problem is string => problem != null,
  );

  const did = one(params, "did");

  return (
    <>
      <PageHeader
        eyebrow="Admin · integrations"
        title="Integrations"
        description="Kaissa is the shop's POS and the website pulls from it. The older inbound push API is off, and nothing in the Kaissa integration uses it."
      />

      {/* ══ KAISSA ══════════════════════════════════════════════════════ */}

      <Section
        title="Kaissa"
        description="The website reads Kaissa's catalogue and stock, sends web orders in, and reads their status back. Kaissa never calls this website, and the website can never change an order's status."
      >
        <StatGrid columns={4}>
          <StatTile
            label="Connection"
            value={kaissaOn ? "On" : "Off"}
            accent={kaissaOn}
            hint={
              kaissaOn
                ? "URL and key are set on the server."
                : "Demo catalogue. Set KAISSA_STOREFRONT_URL and KAISSA_STOREFRONT_KEY to switch it on."
            }
          />
          <StatTile
            label="GET /health"
            value={kaissaOn ? (health.ok ? "Answering" : "No answer") : "Not pinged"}
            hint={
              kaissaOn
                ? health.ok
                  ? `API ${health.apiVersion ?? "1.x"}${health.requestId == null ? "" : ` · ${health.requestId}`}`
                  : `${health.errorCode ?? "unknown"} — the shop system did not answer.`
                : "Nothing to ping while Kaissa is off."
            }
          />
          <StatTile
            label="Catalogue copy"
            value={String(listings.listings)}
            hint={`${listings.orderable} orderable · read live at add to cart and checkout`}
          />
          <StatTile
            label="Orders waiting"
            value={String(waiting)}
            hint={
              waiting === 0
                ? "Nothing is stuck on its way to Kaissa."
                : "Pending or failed. Retry below, or let the job run."
            }
          />
        </StatGrid>

        {kaissaProblems.length > 0 && (
          <Card className="mt-s-4 border-torch">
            <Label>Configuration</Label>
            <ul className="mt-s-3 space-y-s-2">
              {kaissaProblems.map((problem) => (
                <li key={problem} className="text-small text-chrome">
                  {problem}
                </li>
              ))}
            </ul>
          </Card>
        )}

        <div className="mt-s-4 grid gap-s-4 lg:grid-cols-2">
          <Card padding="s-5">
            <Label>Settings in effect</Label>
            <Rule className="mt-s-3" />
            <dl className="mt-s-4 flex flex-col gap-s-3">
              <Setting
                label="KAISSA_STOREFRONT_URL"
                value={kaissaOn ? "set" : "not set"}
                tone={kaissaOn ? "good" : "quiet"}
              />
              <Setting
                label="KAISSA_STOREFRONT_KEY"
                value={kaissaOn ? "set" : "not set"}
                tone={kaissaOn ? "good" : "quiet"}
              />
              <Setting
                label="Tax rate"
                value={`${(settings.taxRateBps / 100).toFixed(2)}%${settings.taxShipping ? " · shipping taxed" : ""}`}
              />
              <Setting label="Backorder badge" value={settings.backorderText} />
              <Setting label="Notifications to" value={settings.notifyEmail} />
              <Setting
                label="Install service SKU"
                value={settings.installServiceSku ?? "not listed"}
                tone={settings.installServiceSku == null ? "quiet" : "neutral"}
              />
              <Setting
                label="Job runner secret"
                value={settings.jobsSecret == null ? "not set — job endpoints off" : "set"}
                tone={settings.jobsSecret == null ? "quiet" : "good"}
              />
            </dl>
            <p className="mt-s-4 text-small text-steel">
              The storefront key is never shown here, in whole or in part. Only whether it is set.
            </p>
          </Card>

          <Card padding="s-5">
            <Label>Last catalogue sync</Label>
            <Rule className="mt-s-3" />
            {lastRun == null ? (
              <p className="mt-s-4 text-small text-steel">
                Never run. The catalogue copy is for browsing and search only — price and stock are
                always read live — so an empty copy means the storefront falls back to its own
                catalogue.
              </p>
            ) : (
              <>
                <div className="mt-s-4 flex flex-wrap items-center gap-s-2">
                  <Tag tone={lastRun.status === "ok" ? "good" : lastRun.status === "running" ? "neutral" : "bad"}>
                    {lastRun.status}
                  </Tag>
                  <Tag>{lastRun.kind.replace(/_/g, " ")}</Tag>
                  <span className="font-mono text-[11px] text-steel">
                    {ago(lastRun.finishedAt ?? lastRun.startedAt, now)}
                  </span>
                </div>
                <div className="mt-s-3 flex flex-wrap gap-s-2">
                  <SpecBadge chamfered label="Pages" value={lastRun.pages} />
                  <SpecBadge chamfered label="Seen" value={lastRun.productsSeen} />
                  <SpecBadge chamfered label="Written" value={lastRun.productsUpserted} />
                  <SpecBadge chamfered label="Dropped" value={lastRun.productsDeactivated} />
                </div>
                <p className="mt-s-3 font-mono text-[11px] text-steel">
                  {formatDayTime(lastRun.finishedAt ?? lastRun.startedAt)}
                </p>
                {lastRun.errorCode != null && (
                  <p className="mt-s-3 text-small text-chrome">
                    {lastRun.errorCode}
                    {lastRun.requestId != null && (
                      <span className="text-steel"> · requestId {lastRun.requestId}</span>
                    )}
                  </p>
                )}
                {lastRun.message != null && (
                  <p className="mt-s-2 text-small text-steel">{lastRun.message}</p>
                )}
                {syncRuns.length > 1 && (
                  <p className="mt-s-3 font-mono text-[11px] text-steel">
                    Previous:{" "}
                    {syncRuns
                      .slice(1)
                      .map((run) => `${run.status} ${ago(run.finishedAt ?? run.startedAt, now)}`)
                      .join(" · ")}
                  </p>
                )}
              </>
            )}
          </Card>
        </div>

        <div className="mt-s-5">
          <Label>Run a job by hand</Label>
          <div className="mt-s-3">
            <KaissaPanel
              enabled={kaissaOn}
              syncCatalogue={syncCatalogueNow}
              retryOrders={retryPendingOrdersNow}
              refreshStatuses={refreshOrderStatusesNow}
            />
          </div>
        </div>
      </Section>

      {/* ── Kaissa orders ─────────────────────────────────────────────── */}

      <Section
        title="Orders in Kaissa"
        description="How each web order got on. The request id is what Kaissa's own admin asks for when something needs looking up on their side."
        className="mt-s-6"
      >
        {orderStates.length > 0 && (
          <div className="mb-s-3 flex flex-wrap gap-s-2">
            {orderStates.map((row) => (
              <SpecBadge
                key={row.state}
                chamfered
                label={DELIVERY_LABELS[row.state] ?? row.state}
                value={row.count}
              />
            ))}
          </div>
        )}

        <TableFrame>
          <Table minWidth={980}>
            <THead>
              <tr>
                <TickHead />
                <TH>Order</TH>
                <TH>Delivery</TH>
                <TH>Kaissa status</TH>
                <TH align="right">Tries</TH>
                <TH>Last error</TH>
                <TH>Request id</TH>
                <TH align="right">Updated</TH>
              </tr>
            </THead>
            <TBody>
              {kaissaOrders.length === 0 && (
                <EmptyRow colSpan={8}>
                  {kaissaOn
                    ? "No web order has been sent to Kaissa yet."
                    : "Kaissa is off, so no order has been sent to it."}
                </EmptyRow>
              )}
              {kaissaOrders.map((row) => {
                const status =
                  row.kaissaStatus == null ? null : kaissaStatusLabel(row.kaissaStatus);
                return (
                  <TR key={row.externalOrderId}>
                    <Tick />
                    <TD>
                      <RowLink href={`/admin/orders/${row.orderId}`} mono>
                        {row.orderNumber ?? row.reference ?? row.externalOrderId}
                      </RowLink>
                      <span className="mt-s-1 block font-mono text-[11px] text-steel">
                        {row.externalOrderId}
                      </span>
                    </TD>
                    <TD>
                      <StatusPill
                        label={DELIVERY_LABELS[row.state] ?? row.state}
                        tone={DELIVERY_TONES[row.state] ?? "neutral"}
                      />
                    </TD>
                    <TD>
                      {status == null ? (
                        <span className="text-steel">—</span>
                      ) : (
                        <StatusPill label={status.label} tone={KAISSA_TONE[status.tone]} />
                      )}
                    </TD>
                    <TD align="right" mono muted>
                      {row.attempts}
                    </TD>
                    <TD muted>
                      {row.lastErrorCode == null ? (
                        "—"
                      ) : (
                        <>
                          <span className="font-mono text-[12px] text-chrome">
                            {row.lastErrorCode}
                            {row.lastHttpStatus != null && ` · ${row.lastHttpStatus}`}
                          </span>
                          {row.lastUserMessage != null && (
                            <span className="mt-s-1 block">{row.lastUserMessage}</span>
                          )}
                        </>
                      )}
                    </TD>
                    <TD mono muted>
                      {row.lastRequestId ?? "—"}
                    </TD>
                    <TD align="right" mono muted>
                      {ago(row.updatedAt, now)}
                    </TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        </TableFrame>

        <div className="mt-s-4 grid gap-s-4 lg:grid-cols-2">
          <Card padding="s-5">
            <Label>Recent exceptions</Label>
            <Rule className="mt-s-3" />
            {exceptions.length === 0 ? (
              <p className="mt-s-4 text-small text-steel">
                None recorded. Kaissa records one when a price has drifted, when stock went
                negative after its own pre-flight, or when our total disagrees with its own.
              </p>
            ) : (
              <ul className="mt-s-4 flex flex-col gap-s-3">
                {exceptions.map((entry, index) => (
                  <li key={`${entry.reference}-${entry.kind}-${index}`}>
                    <div className="flex flex-wrap items-baseline gap-s-2">
                      <Tag tone={entry.severity === "error" ? "bad" : "neutral"}>{entry.kind}</Tag>
                      <Link
                        href={`/admin/orders/${entry.orderId}`}
                        className="font-mono text-[12px] text-chrome underline-offset-4 hover:text-torch hover:underline"
                      >
                        {entry.reference}
                      </Link>
                    </div>
                    <p className="mt-s-2 text-small text-steel">{entry.detail}</p>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card padding="s-5">
            <Label>Where problems go</Label>
            <Rule className="mt-s-3" />
            <dl className="mt-s-4 flex flex-col gap-s-3">
              <Setting label="Queued emails" value={String(queuedEmails)} />
              <Setting label="Recipient" value={settings.notifyEmail} />
            </dl>
            <p className="mt-s-4 text-small text-steel">
              Nothing is sent from this site. Exception alerts, delay warnings, cancellations and
              appointment requests are written to the outbox and read here.
            </p>
            <div className="mt-s-4">
              <Button href="/admin/emails" variant="secondary" size="sm">
                Open the outbox
              </Button>
            </div>
          </Card>
        </div>
      </Section>

      {/* ══ THE OLD PUSH API ════════════════════════════════════════════ */}

      <Section
        title="Inbound push API — off"
        description="The older /api/pos/v1 surface, written before the POS was named, for a till that would push at us. Kaissa pulls, so nothing in the live integration touches it."
        className="mt-s-7"
      >
        {did != null && (
          <Card className="mb-s-4 border-torch">
            <p className="font-mono text-small text-chrome">
              {did === "drain" &&
                `Drain: ${one(params, "sent") ?? 0} sent · ${one(params, "skipped") ?? 0} recorded · ` +
                  `${one(params, "failed") ?? 0} retrying · ${one(params, "dead") ?? 0} dead · ` +
                  `${one(params, "conflicts") ?? 0} conflicts · ${one(params, "ms") ?? 0}ms`}
              {did === "backfill" &&
                `Backfill queued: ${one(params, "products") ?? 0} products · ` +
                  `${one(params, "customers") ?? 0} customers · ${one(params, "orders") ?? 0} orders`}
              {did === "retry" && `${one(params, "rows") ?? 0} stuck rows returned to the queue`}
            </p>
          </Card>
        )}

        {posProblems.length > 0 && (
          <Card className="mb-s-4 border-torch">
            <Label>Configuration</Label>
            <ul className="mt-s-3 space-y-s-2">
              {posProblems.map((problem) => (
                <li key={problem} className="text-small text-chrome">
                  {problem}
                </li>
              ))}
            </ul>
          </Card>
        )}

        <div className="grid gap-s-4 lg:grid-cols-3">
          <Card padding="s-5">
            <Label>Inbound surface</Label>
            <div className="mt-s-3 flex flex-wrap gap-s-2">
              <Tag tone={posOpen ? "bad" : "quiet"}>{posOpen ? "open" : "closed — 404"}</Tag>
              <Tag tone={inboundPosWebhooksEnabled() ? "bad" : "quiet"}>
                webhooks {inboundPosWebhooksEnabled() ? "open" : "closed"}
              </Tag>
            </div>
            <Rule className="my-s-4" />
            <dl className="flex flex-col gap-s-3">
              <Setting
                label="POS_API_KEY"
                value={keys.configured ? "set" : "not set"}
                tone={keys.configured ? "neutral" : "quiet"}
              />
              <Setting
                label="POS_WEBHOOK_SECRET"
                value={webhook.configured ? "set" : "not set"}
                tone={webhook.configured ? "neutral" : "quiet"}
              />
            </dl>
            <p className="mt-s-4 text-small text-steel">
              With no key set, every route under{" "}
              <code className="text-chrome">/api/pos/v1</code> answers a bare 404 — not a 401 — so
              a closed API does not advertise that it exists. This is the correct configuration
              for this shop.
            </p>
          </Card>

          <Card padding="s-5">
            <Label>Outbound queue</Label>
            <div className="mt-s-3 flex flex-wrap gap-s-2">
              <SpecBadge chamfered label="Pending" value={summary.depth.pending} />
              <SpecBadge chamfered label="Claimed" value={summary.depth.claimed} />
              <SpecBadge chamfered label="Failed" value={summary.depth.failed} />
              <SpecBadge chamfered label="Dead" value={summary.depth.dead} />
              <SpecBadge chamfered label="Sent" value={summary.depth.sent} />
            </div>
            <Rule className="my-s-4" />
            <dl className="flex flex-col gap-s-3">
              <Setting label="Ready now" value={String(summary.readyNow)} />
              <Setting label="Oldest waiting" value={ago(summary.oldestPendingAt, now)} />
              <Setting label="Attempt ceiling" value={String(MAX_DELIVERY_ATTEMPTS)} />
            </dl>
          </Card>

          <Card padding="s-5">
            <Label>Adapter</Label>
            <p className="mt-s-3 font-mono text-mono-spec text-chrome">{resolution.adapter.id}</p>
            <p className="mt-s-2 text-small text-steel">{resolution.adapter.label}</p>
            <Rule className="my-s-4" />
            <Label>Last exchange</Label>
            <p className="mt-s-2 font-mono text-mono-spec text-chrome">
              {summary.lastSentAt ? ago(summary.lastSentAt, now) : "never"}
            </p>
            {summary.lastError != null && (
              <>
                <Rule className="my-s-4" />
                <Label>Last failure</Label>
                <p className="mt-s-2 text-small text-steel">{summary.lastError.message}</p>
                <p className="mt-s-1 font-mono text-[11px] text-steel">
                  {ago(summary.lastError.at, now)}
                </p>
              </>
            )}
          </Card>
        </div>

        <div className="mt-s-4 flex flex-wrap items-center gap-s-3">
          <form action={drainNow}>
            <Button type="submit" variant="secondary" size="sm">
              Drain the queue
            </Button>
          </form>
          <form action={queueBackfill}>
            <Button type="submit" variant="ghost" size="sm">
              Queue full backfill
            </Button>
          </form>
          <form action={retryStuck}>
            <Button
              type="submit"
              variant="ghost"
              size="sm"
              disabled={summary.depth.failed + summary.depth.dead === 0}
            >
              Retry failed &amp; dead
            </Button>
          </form>
        </div>

        <div className="mt-s-5 grid gap-s-4 xl:grid-cols-2">
          <div>
            <Label>Outbox · newest first</Label>
            <TableFrame className="mt-s-3">
              <Table minWidth={520}>
                <THead>
                  <tr>
                    <TickHead />
                    <TH>Entity</TH>
                    <TH>Record</TH>
                    <TH>State</TH>
                    <TH align="right">Tries</TH>
                  </tr>
                </THead>
                <TBody>
                  {outboxRows.length === 0 && <EmptyRow colSpan={5}>The outbox is empty.</EmptyRow>}
                  {outboxRows.map((row: PosOutboxRow) => (
                    <TR key={row.id}>
                      <Tick />
                      <TD mono muted>
                        {row.entity}
                      </TD>
                      <TD mono>{describePayload(row)}</TD>
                      <TD>
                        <Tag tone={OUTBOX_TONE[row.status] ?? "neutral"}>{row.status}</Tag>
                      </TD>
                      <TD align="right" mono muted>
                        {row.attempts}/{MAX_DELIVERY_ATTEMPTS}
                      </TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </TableFrame>
          </div>

          <div>
            <Label>Recent exchanges · pos_sync_log</Label>
            <TableFrame className="mt-s-3">
              <Table minWidth={520}>
                <THead>
                  <tr>
                    <TickHead />
                    <TH>When</TH>
                    <TH>Entity</TH>
                    <TH>Result</TH>
                    <TH>Message</TH>
                  </tr>
                </THead>
                <TBody>
                  {logRows.length === 0 && (
                    <EmptyRow colSpan={5}>Nothing has crossed the boundary yet.</EmptyRow>
                  )}
                  {logRows.map((row: PosSyncLogRow) => (
                    <TR key={row.id}>
                      <Tick />
                      <TD mono muted>
                        {ago(row.occurredAt, now)}
                      </TD>
                      <TD mono>{row.entity}</TD>
                      <TD>
                        <Tag tone={LOG_TONE[row.status] ?? "neutral"}>{row.status}</Tag>
                      </TD>
                      <TD muted>{row.message ?? "—"}</TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </TableFrame>
          </div>
        </div>

        <p className="mt-s-4 max-w-[72ch] text-small text-steel">
          The endpoints, the DTOs, the webhook signature scheme and the field-authority table are
          in <code className="text-chrome">docs/POS-INTEGRATION.md</code>, which now opens by
          saying what this page says: the shop&rsquo;s POS is Kaissa, Kaissa pulls, and this
          surface is off.
        </p>
      </Section>
    </>
  );
}

function Setting({
  label,
  value,
  tone = "neutral",
}: {
  label: string;
  value: string;
  tone?: "neutral" | "good" | "quiet";
}) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-s-3">
      <dt className="text-small text-steel">{label}</dt>
      <dd
        className={cn(
          "min-w-0 break-words text-right font-mono text-[12px]",
          tone === "good" && "text-confirm",
          tone === "quiet" && "text-disabled-text",
          tone === "neutral" && "text-chrome",
        )}
      >
        {value}
      </dd>
    </div>
  );
}
