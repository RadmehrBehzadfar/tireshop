import { Footnote, PageHeader, Section } from "@/components/admin/Shell";
import { StatGrid, StatTile } from "@/components/admin/Stat";
import { PromotionWindowPill } from "@/components/admin/StatusPill";
import {
  EmptyState,
  MoneyTD,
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
import { readParam } from "@/components/admin/urls";
import { Button } from "@/components/ui";
import {
  PROMOTION_TYPE_BLURBS,
  PROMOTION_TYPE_LABELS,
  WINDOW_LABELS,
  describeDraft,
  type PromotionWindow,
} from "@/lib/admin/describe";
import { PROMOTION_TYPE_ORDER, listPromotions, type PromotionSummary } from "@/lib/admin/queries";
import { formatDay } from "@/lib/admin/time";
import { requireRole } from "@/lib/auth/session";
import { formatStoredCents } from "@/lib/admin/status";

/**
 * Every discount the shop runs, read in the order they matter.
 *
 * The list is grouped by window rather than sorted by it: "what is coming off
 * a price right now" is a different question from "what did we run in April",
 * and the answer to the first one belongs at the top of the page. Inside a
 * group the order is the engine's own — ascending priority, which is the
 * sequence a basket is actually evaluated in.
 *
 * Each row states the offer in the same sentence the editor's live preview
 * generates, from the same `describeDraft` on the same draft. There is no
 * second wording of a rule anywhere in this codebase.
 */

/** The reading order. Running money first, history last. */
const GROUPS: { window: PromotionWindow; title: string; description: string }[] = [
  {
    window: "live",
    title: "Running now",
    description:
      "These are discounting baskets today, in this order — lower priority number is evaluated first.",
  },
  {
    window: "scheduled",
    title: "Scheduled",
    description: "Configured and waiting. Nothing comes off a price until the start date.",
  },
  {
    window: "paused",
    title: "Paused",
    description: "Switched off by hand. Turn one back on from its page.",
  },
  {
    window: "expired",
    title: "Expired",
    description: "The end date has passed. Kept so the discount report still adds up.",
  },
  {
    window: "archived",
    title: "Archived",
    description: "Retired for good. Reporting only.",
  },
];

export default async function PromotionsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // The query layer re-checks this before it touches the database; the page
  // checks it too so a staff member never gets as far as a query.
  await requireRole("owner", "staff");

  const params = await searchParams;
  const deleted = readParam(params, "deleted") === "1";

  const result = await listPromotions();
  const { actor, rows, totals, lookup } = result;

  const described = rows.map((row) => ({
    row,
    description: describeDraft(row.draft, lookup),
  }));

  const typeCounts = new Map<string, number>();
  for (const { row } of described) {
    typeCounts.set(row.promotion.type, (typeCounts.get(row.promotion.type) ?? 0) + 1);
  }

  const groups = GROUPS.map((group) => ({
    ...group,
    entries: described.filter((entry) => entry.row.window === group.window),
  })).filter((group) => group.entries.length > 0);

  return (
    <>
      <PageHeader
        eyebrow="Promotions"
        title="Discounts"
        description="What comes off a price, for whom, on what, and for how long. Every rule below is evaluated by the same engine the checkout runs, in the priority order shown."
        actions={
          actor.isOwner ? (
            <Button href="/admin/promotions/new">New promotion</Button>
          ) : undefined
        }
      />

      {deleted && (
        <p role="status" className="mb-s-4 text-small text-confirm">
          Deleted. It had never been redeemed, so no report changed.
        </p>
      )}

      <StatGrid columns={4} className="mb-s-5">
        <StatTile
          label="Live right now"
          value={String(totals.live)}
          accent
          hint={`${rows.length} configured in total`}
        />
        <StatTile
          label="Redemptions"
          value={String(totals.redemptions)}
          hint="Times a discount has actually landed on an order."
        />
        <StatTile
          label="Discount given away"
          value={formatStoredCents(totals.givenAwayCents)}
          hint="Across every order, cancelled ones included."
        />
        <StatTile
          label="Needing a code"
          value={String(rows.filter((row) => row.promotion.requiresCode).length)}
          hint="The rest apply themselves at checkout."
        />
      </StatGrid>

      <Section
        title="The six ways to discount"
        description="Every mechanic the engine supports. Pick one when you create a promotion and the form reshapes itself around it."
        className="mt-0"
      >
        <div className="chamfer-14 grid gap-px border border-edge bg-edge sm:grid-cols-2 lg:grid-cols-3">
          {PROMOTION_TYPE_ORDER.map((type) => (
            <div key={type} className="min-w-0 bg-panel p-s-4">
              <div className="flex items-baseline justify-between gap-s-3">
                <p className="font-display text-small uppercase tracking-[0.04em] text-chrome">
                  {PROMOTION_TYPE_LABELS[type]}
                </p>
                <p className="shrink-0 font-mono text-mono-spec text-steel">
                  {typeCounts.get(type) ?? 0}
                </p>
              </div>
              <p className="mt-s-2 text-small text-steel">{PROMOTION_TYPE_BLURBS[type]}</p>
            </div>
          ))}
        </div>
      </Section>

      {rows.length === 0 ? (
        <Section title="Nothing configured" className="mt-s-6">
          <EmptyState title="No promotions yet">
            Nothing is discounting anything. Build the first one and the engine picks it up on
            the next basket priced.
          </EmptyState>
        </Section>
      ) : (
        groups.map((group) => (
          <Section
            key={group.window}
            title={group.title}
            description={group.description}
            actions={
              <span className="font-mono text-[11px] uppercase tracking-[0.14em] text-steel">
                {group.entries.length}{" "}
                {group.entries.length === 1 ? "promotion" : "promotions"}
              </span>
            }
            className="mt-s-6"
          >
            <TableFrame>
              <Table minWidth={1180}>
                <THead>
                  <tr>
                    <TickHead />
                    <TH>Promotion</TH>
                    <TH>What comes off</TH>
                    <TH>Window</TH>
                    <TH>Code</TH>
                    <TH>Stacking</TH>
                    <TH align="right">Pri.</TH>
                    <TH align="right">Redeemed</TH>
                    <TH align="right">Given away</TH>
                  </tr>
                </THead>
                <TBody>
                  {group.entries.map(({ row, description }) => (
                    <PromotionRow
                      key={row.promotion.id}
                      row={row}
                      headline={description.headline}
                      canEdit={actor.isOwner}
                    />
                  ))}
                </TBody>
              </Table>
            </TableFrame>
          </Section>
        ))
      )}

      <Footnote>
        Priority is the evaluation order — lower runs first. An exclusive promotion suppresses
        everything below it once it fires; a non-stacking one blocks anything that would land
        after it. &ldquo;Given away&rdquo; is the sum of the discount rows written against real
        orders, not a forecast.
        {actor.isOwner
          ? " Open any promotion to change it, or to price a test basket through the live engine."
          : " Promotions are owner-only to create and edit; you are seeing them read-only."}
      </Footnote>
    </>
  );
}

function PromotionRow({
  row,
  headline,
  canEdit,
}: {
  row: PromotionSummary;
  headline: string;
  canEdit: boolean;
}) {
  const { promotion, draft, window: state, codes } = row;

  return (
    <TR>
      <Tick />

      <TD>
        {canEdit ? (
          <RowLink href={`/admin/promotions/${promotion.id}`}>{promotion.name}</RowLink>
        ) : (
          <span className="text-chrome">{promotion.name}</span>
        )}
        <span className="mt-s-1 block font-mono text-[11px] text-steel">{promotion.slug}</span>
        {promotion.badgeLabel != null && promotion.badgeLabel !== "" && (
          <span className="mt-s-2 inline-flex chamfer-7 border border-edge px-[8px] py-[2px] font-mono text-[10px] uppercase tracking-[0.12em] text-steel">
            {promotion.badgeLabel}
          </span>
        )}
      </TD>

      <TD>
        <span className="block font-mono text-mono-label uppercase text-steel">
          {PROMOTION_TYPE_LABELS[promotion.type as keyof typeof PROMOTION_TYPE_LABELS] ??
            promotion.type}
        </span>
        <span className="mt-s-1 block text-chrome">{headline}</span>
        {draft.audience !== "all" && (
          <span className="mt-s-1 block text-small text-steel">
            {draft.audience === "first_order"
              ? "First-time customers only"
              : draft.audience === "returning"
                ? "Returning customers only"
                : "Trade accounts only"}
          </span>
        )}
      </TD>

      <TD>
        <PromotionWindowPill window={state} label={WINDOW_LABELS[state]} />
        <span className="mt-s-2 block font-mono text-[11px] text-steel">
          {promotion.startsAt == null && promotion.endsAt == null
            ? "no end date"
            : `${promotion.startsAt == null ? "—" : formatDay(promotion.startsAt)} → ${
                promotion.endsAt == null ? "—" : formatDay(promotion.endsAt)
              }`}
        </span>
      </TD>

      <TD mono muted={codes.length === 0}>
        {codes.length === 0 ? (
          promotion.requiresCode ? (
            "code required, none set"
          ) : (
            "automatic"
          )
        ) : (
          <span className="text-chrome">{codes.join(" · ")}</span>
        )}
      </TD>

      <TD muted>
        {promotion.exclusive
          ? "Exclusive"
          : promotion.stackable
            ? "Stacks"
            : "Does not stack"}
      </TD>

      <TD align="right" mono muted>
        {promotion.priority}
      </TD>

      <TD align="right" mono muted={row.redemptions === 0}>
        {row.redemptions === 0 ? "—" : row.redemptions}
        {row.customers > 0 && (
          <span className="mt-s-1 block text-[11px] text-steel">
            {row.customers} {row.customers === 1 ? "customer" : "customers"}
          </span>
        )}
      </TD>

      <MoneyTD muted={row.givenAwayCents === 0}>
        {row.givenAwayCents === 0 ? "—" : `−${formatStoredCents(row.givenAwayCents)}`}
        {row.attributedRevenueCents > 0 && (
          <span className="mt-s-1 block text-[11px] text-steel">
            on {formatStoredCents(row.attributedRevenueCents)}
          </span>
        )}
      </MoneyTD>
    </TR>
  );
}
