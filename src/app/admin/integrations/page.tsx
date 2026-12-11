/**
 * /admin/integrations — how this deployment is configured, whether its
 * scheduled jobs are running, and the Kaissa boundary. For the owner.
 *
 * **This deployment** (P-004) is checkBoot(): every setting a live shop needs,
 * as the sentences the production boot check would refuse to start on, plus
 * the sales mode, the payment mode and the database in use. A preview or a
 * laptop shows them here instead of refusing. Nothing on the page ever shows a
 * secret's value — "set" or "not set" is the whole signal.
 *
 * **Scheduled jobs** (P-006) is jobHealth(): each job's last run, last
 * success, and whether it is late (no successful run inside its window) or
 * failing — and whether CRON_SECRET is good enough for the scheduler to call
 * them at all.
 *
 * **Kaissa** is the shop's POS. It is a *pull* API: this website reads
 * Kaissa's catalogue and stock, sends web orders into Kaissa, and reads their
 * status back. Kaissa never calls this website. Everything here is that
 * integration — whether it is switched on, whether it answers, when the
 * catalogue was last read, and which orders are stuck and why.
 *
 * The older inbound push API (`/api/pos/v1`) that used to be reported on this
 * page has been removed from the codebase: Kaissa never used it, and holding
 * its key was enough to rewrite any account's email (P-057).
 *
 * Nothing here runs on a timer, and loading the page never syncs a catalogue
 * or pings Kaissa about an order. A page that quietly mutates state when you
 * look at it is a page you cannot trust to diagnose anything. The one read
 * that does leave the building is an unauthenticated `GET /health` ping, which
 * proves the function is up and changes nothing.
 *
 * The storefront key is never rendered, in whole or in part. This page only
 * ever says whether it is set.
 */

import Link from "next/link";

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
import { databaseMode, isDatabaseReady } from "@/db";
import { syncCatalogueNow, retryPendingOrdersNow, refreshOrderStatusesNow } from "@/lib/admin/kaissa-actions";
import { getIntegrationsOverview, getJobHealth, type KaissaOrderRowView } from "@/lib/admin/queries";
import type { StatusTone } from "@/lib/admin/status";
import { formatDayTime, requestNow } from "@/lib/admin/time";
import { requireRole } from "@/lib/auth/session";
import { chatConfig, chatConfigNotes } from "@/lib/chat/config";
import { cn } from "@/lib/cn";
import { cronSecretProblems } from "@/lib/jobs/secret";
import { kaissaHealth } from "@/lib/kaissa/client";
import { configProblems, isKaissaEnabled, shopSettings } from "@/lib/kaissa/config";
import { kaissaStatusLabel } from "@/lib/kaissa/status";
import { checkBoot } from "@/lib/platform/boot";
import { appEnvironment, demoKind, paymentMode, salesMode } from "@/lib/platform/settings";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Integrations · BandB",
};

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

function Label({ children }: { children: React.ReactNode }) {
  return <p className="font-mono text-mono-label uppercase text-steel">{children}</p>;
}

const ENVIRONMENT_WORDS: Record<string, string> = {
  production: "Production",
  preview: "Preview",
  development: "Development",
  test: "Test",
};

const SALES_MODE_WORDS: Record<string, { value: string; hint: string }> = {
  kaissa: {
    value: "Kaissa",
    hint: "Orders go to the shop's POS; price and stock come from it.",
  },
  standalone: {
    value: "Standalone",
    hint: "The website holds price and stock; every order is a reservation.",
  },
  demo: {
    value: "Demo",
    hint: "Seeded data. Nothing here is a real order or a real customer.",
  },
};

const CHAT_PROVIDER_WORDS: Record<string, string> = {
  gemini: "Gemini (Google), with the privacy notice confirmed",
  scripted: "Built-in rules — nothing leaves the server",
  off: "Switched off",
};

/** One list of sentences from the boot check, under a label. */
function SentenceList({
  label,
  items,
  tone,
}: {
  label: string;
  items: string[];
  tone: "bad" | "quiet";
}) {
  return (
    <Card className={cn("mt-s-4", tone === "bad" && "border-torch")} padding="s-5">
      <Label>{label}</Label>
      <ul className="mt-s-3 flex flex-col gap-s-2">
        {items.map((item) => (
          <li key={item} className={cn("text-small", tone === "bad" ? "text-chrome" : "text-steel")}>
            {item}
          </li>
        ))}
      </ul>
    </Card>
  );
}

/* ────────────────────────────────────────────────────────────────────────────
   Page
   ──────────────────────────────────────────────────────────────────────────*/

export default async function IntegrationsPage() {
  await requireRole("owner");

  const now = requestNow();

  if (!(await isDatabaseReady())) {
    return (
      <>
        <PageHeader eyebrow="Admin · integrations" title="Integrations" />
        <Card>
          <p className="text-body text-steel">
            The database has not been migrated yet. Run{" "}
            <code className="text-chrome">npm run db:migrate</code> and reload.
          </p>
        </Card>
      </>
    );
  }

  /* ── This deployment ────────────────────────────────────────────────── */

  const boot = checkBoot();
  const environment = appEnvironment();
  const demo = demoKind();
  const sales = salesMode();
  const payment = paymentMode();
  const database = databaseMode();
  const chat = chatConfig();
  const chatNotes = chatConfigNotes();
  const jobs = await getJobHealth();
  const cronProblems = cronSecretProblems();
  const lateJobs = jobs.filter((job) => job.late || job.failing).length;

  /* ── Kaissa ─────────────────────────────────────────────────────────── */

  const kaissaOn = isKaissaEnabled();
  const settings = shopSettings();
  const kaissaProblems = configProblems();

  // One unauthenticated GET. It proves the function is up; it does not prove
  // the key works, and it never carries the key.
  const health = kaissaOn
    ? await kaissaHealth()
    : { ok: false, apiVersion: null, requestId: null, errorCode: "NOT_CONFIGURED" };

  const { syncRuns, orderStates, kaissaOrders, listings, email } = await getIntegrationsOverview();
  const lastRun = syncRuns[0] ?? null;
  const exceptions = collectExceptions(kaissaOrders);

  const waiting = orderStates
    .filter((row) => row.state === "pending" || row.state === "failed")
    .reduce((total, row) => total + row.count, 0);

  return (
    <>
      <PageHeader
        eyebrow="Admin · integrations"
        title="Integrations"
        description="How this deployment is set up, whether its scheduled jobs are running, and the Kaissa connection. Kaissa is the shop's POS; the website pulls from it and Kaissa never calls the website."
      />

      {/* ══ THIS DEPLOYMENT ═════════════════════════════════════════════ */}

      <Section
        title="This deployment"
        description={
          boot.enforced
            ? "A live deployment. It refuses to start while anything below is a problem, so if you can read this page, the list is empty."
            : "Not a live deployment, so missing settings are reported here instead of stopping the server. Production would refuse to start on every problem listed."
        }
      >
        <StatGrid columns={4}>
          <StatTile
            label="Environment"
            value={ENVIRONMENT_WORDS[environment] ?? environment}
            hint={
              demo === "shared"
                ? "Hosted demo: seeded data on a real database, shared by every visitor."
                : demo === "memory"
                  ? "Demo in memory: resets whenever the server restarts."
                  : boot.enforced
                    ? "Problems stop the server."
                    : "Problems are reported, not enforced."
            }
          />
          <StatTile
            label="Sales mode"
            value={sales == null ? "Not set" : (SALES_MODE_WORDS[sales]?.value ?? sales)}
            hint={
              sales == null
                ? "SALES_MODE is missing or does not work. Checkout refuses orders until it is fixed."
                : (SALES_MODE_WORDS[sales]?.hint ?? "")
            }
          />
          <StatTile
            label="Payment"
            value={payment === "pay_in_store" ? "Pay in store" : payment == null ? "Not usable" : payment}
            hint={
              payment === "pay_in_store"
                ? "Nothing is charged online. An order is unpaid until the counter takes the money."
                : "PAYMENT_MODE asks for something this site cannot do yet."
            }
          />
          <StatTile
            label="Database"
            value={database === "postgres" ? "Postgres" : "In-memory demo"}
            hint={
              database === "postgres"
                ? "DATABASE_URL is set."
                : "PGlite in this server's memory. Every restart starts again from the seed."
            }
          />
        </StatGrid>

        {boot.problems.length > 0 && (
          <SentenceList
            label={`${boot.problems.length} ${boot.problems.length === 1 ? "problem" : "problems"} production would refuse to start on`}
            items={boot.problems}
            tone="bad"
          />
        )}
        {boot.warnings.length > 0 && (
          <SentenceList label="Worth knowing" items={boot.warnings} tone="quiet" />
        )}
        {boot.problems.length === 0 && boot.warnings.length === 0 && (
          <p className="mt-s-4 text-small text-steel">Nothing missing: every setting the boot check looks for is in place.</p>
        )}

        <Card className="mt-s-4" padding="s-5">
          <Label>Shop assistant</Label>
          <Rule className="mt-s-3" />
          <dl className="mt-s-4 flex flex-col gap-s-3">
            <Setting label="Answers with" value={CHAT_PROVIDER_WORDS[chat.provider] ?? chat.provider} />
            {chat.provider === "gemini" && <Setting label="Model" value={chat.model} />}
          </dl>
          {chatNotes.length > 0 && (
            <ul className="mt-s-4 flex flex-col gap-s-2">
              {chatNotes.map((note) => (
                <li key={note} className="text-small text-steel">
                  {note}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </Section>

      {/* ══ SCHEDULED JOBS ══════════════════════════════════════════════ */}

      <Section
        title="Scheduled jobs"
        description="The scheduler calls each of these on its own timetable. Late means no successful run inside the job's window — the scheduler has stopped calling it, or every call is failing."
        className="mt-s-6"
      >
        {cronProblems.length > 0 && (
          <Card className="mb-s-4 border-torch" padding="s-5">
            <Label>Scheduler secret</Label>
            <ul className="mt-s-3 flex flex-col gap-s-2">
              {cronProblems.map((problem) => (
                <li key={problem} className="text-small text-chrome">
                  {problem}
                </li>
              ))}
            </ul>
          </Card>
        )}

        <TableFrame>
          <Table minWidth={900}>
            <THead>
              <tr>
                <TickHead />
                <TH>Job</TH>
                <TH>State</TH>
                <TH align="right">Last run</TH>
                <TH align="right">Last success</TH>
                <TH>Last result</TH>
              </tr>
            </THead>
            <TBody>
              {jobs.map((job) => (
                <TR key={job.name}>
                  <Tick />
                  <TD>
                    <span className="block font-mono text-[12px] text-chrome">{job.name}</span>
                    <span className="mt-s-1 block text-small text-steel">{job.description}</span>
                  </TD>
                  <TD>
                    {job.lastRunAt == null ? (
                      <StatusPill label="Never run" tone="attention" />
                    ) : job.failing ? (
                      <StatusPill label="Failing" tone="attention" />
                    ) : job.late ? (
                      <StatusPill label="Late" tone="attention" />
                    ) : (
                      <StatusPill label="On time" tone="good" />
                    )}
                  </TD>
                  <TD align="right" mono muted>
                    <span className="block text-chrome">{ago(job.lastRunAt, now)}</span>
                    {job.lastStatus != null && <span className="mt-s-1 block">{job.lastStatus}</span>}
                  </TD>
                  <TD align="right" mono muted>
                    {ago(job.lastOkAt, now)}
                  </TD>
                  <TD muted>{job.lastDetail ?? "—"}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </TableFrame>
        <p className="mt-s-3 text-small text-steel">
          {lateJobs === 0
            ? "Every job has succeeded inside its window."
            : `${lateJobs} ${lateJobs === 1 ? "job needs" : "jobs need"} attention. A job that has never run usually means the scheduler is not set up, or CRON_SECRET is missing.`}
        </p>
      </Section>

      {/* ══ KAISSA ══════════════════════════════════════════════════════ */}

      <Section
        title="Kaissa"
        description="The website reads Kaissa's catalogue and stock, sends web orders in, and reads their status back. Kaissa never calls this website, and the website can never change an order's status."
        className="mt-s-6"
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
              <Setting label="Emails waiting to go out" value={String(email.waiting)} />
              <Setting
                label="Sender setup"
                value={
                  email.setupRejectedAt == null
                    ? "accepted"
                    : `refused ${formatDayTime(email.setupRejectedAt)}`
                }
                tone={email.setupRejectedAt == null ? "good" : "neutral"}
              />
              <Setting label="Recipient" value={settings.notifyEmail} />
            </dl>
            <p className="mt-s-4 text-small text-steel">
              Exception alerts, delay warnings, cancellations and appointment requests are emailed
              to the shop and logged in the outbox.
            </p>
            <div className="mt-s-4">
              <Button href="/admin/emails" variant="secondary" size="sm">
                Open the outbox
              </Button>
            </div>
          </Card>
        </div>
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
