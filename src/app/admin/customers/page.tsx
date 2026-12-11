import { FilterBar } from "@/components/admin/FilterBar";
import { Footnote, PageHeader } from "@/components/admin/Shell";
import { StatGrid, StatTile } from "@/components/admin/Stat";
import { StatusPill } from "@/components/admin/StatusPill";
import {
  EmptyRow,
  MoneyTD,
  Pagination,
  RowLink,
  SortTH,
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
import { readEnum, readPage, readParam } from "@/components/admin/urls";
import { CUSTOMERS_PER_PAGE, listCustomers } from "@/lib/admin/queries";
import { formatDay, formatDayGap } from "@/lib/admin/time";
import type { CustomerSort } from "@/lib/admin/types";
import { requireRole } from "@/lib/auth/session";
import { formatStoredCents } from "@/lib/admin/status";

const PATH = "/admin/customers";

const SORTS: CustomerSort[] = ["orders", "value", "aov", "recent", "name"];
const VIEWS = ["open", "closed"] as const;

const ACCOUNT_LABELS: Record<string, string> = {
  retail: "Retail",
  trade: "Trade · net 30",
};

/**
 * "Who ordered it, and how many times."
 *
 * That was the question, so order count and lifetime value are the two figures
 * the eye lands on first — set a size step up from everything else in the row —
 * and both are sortable. Sorting is a URL, not component state, so "everyone
 * ranked by repeat business" is a link the owner can bookmark.
 */
export default async function CustomersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requireRole("owner", "staff");
  const isOwner = user.role === "owner";

  const params = await searchParams;
  const sort = readEnum<CustomerSort>(params, "sort", SORTS, "orders");
  const query = readParam(params, "q");
  // Closed accounts are the owner's view only; the query enforces it as well.
  const view = isOwner ? readEnum(params, "view", VIEWS, "open") : "open";

  const result = await listCustomers({ sort, query, page: readPage(params), view });
  const { rows, totals, guests, repeatCount, now } = result;

  const linkParams = { q: query, view: result.view === "open" ? undefined : result.view };
  const repeatShare =
    totals.customers === 0 ? 0 : Math.round((repeatCount * 100) / totals.customers);

  return (
    <>
      <PageHeader
        eyebrow="Customers"
        title="Who buys, and how often"
        description={
          result.view === "closed"
            ? "Accounts their owners closed. Their contact details have been erased; the orders stay on the books."
            : "Every open account, with the paid order count and the money behind it, net of refunds. Unpaid reservations and cancelled orders are left out of both figures."
        }
      />

      <StatGrid columns={4} className="mb-s-4">
        <StatTile
          label="Accounts"
          value={String(totals.customers)}
          hint={query.trim() === "" ? "Customers with a login" : "Matching this search"}
        />
        <StatTile
          label="Orders from accounts"
          value={String(totals.orders)}
          hint={
            guests.orders === 0
              ? "No guest checkouts on the books."
              : `Plus ${guests.orders} guest ${guests.orders === 1 ? "order" : "orders"} with no account`
          }
        />
        <StatTile label="Lifetime value" value={formatStoredCents(totals.lifetimeCents)} accent />
        <StatTile
          label="Came back"
          value={String(repeatCount)}
          hint={
            totals.customers === 0
              ? "Nobody on the books yet."
              : `${repeatShare}% of these accounts have ordered more than once`
          }
        />
      </StatGrid>

      <FilterBar
        path={PATH}
        values={{ q: query, view: result.view === "closed" ? "closed" : "" }}
        extra={{ sort }}
        fields={[
          {
            kind: "text",
            name: "q",
            label: "Name, email, phone, city",
            placeholder: "Osei",
            width: "w-[280px]",
          },
          ...(isOwner
            ? [
                {
                  kind: "select" as const,
                  name: "view",
                  label: "Accounts",
                  options: [
                    { value: "open", label: "Open accounts" },
                    { value: "closed", label: "Closed accounts" },
                  ],
                  width: "w-[200px]",
                },
              ]
            : []),
        ]}
      />

      <TableFrame>
        <Table minWidth={1180}>
          <THead>
            <tr>
              <TickHead />
              <SortTH
                label="Customer"
                sortKey="name"
                activeSort={sort}
                path={PATH}
                params={linkParams}
              />
              <TH>Account</TH>
              <SortTH
                label="Orders"
                sortKey="orders"
                activeSort={sort}
                path={PATH}
                params={linkParams}
                align="right"
              />
              <SortTH
                label="Lifetime"
                sortKey="value"
                activeSort={sort}
                path={PATH}
                params={linkParams}
                align="right"
              />
              <SortTH
                label="Average order"
                sortKey="aov"
                activeSort={sort}
                path={PATH}
                params={linkParams}
                align="right"
              />
              <TH>First order</TH>
              <SortTH
                label="Last order"
                sortKey="recent"
                activeSort={sort}
                path={PATH}
                params={linkParams}
              />
              <TH>On file</TH>
              <TH align="right">Return</TH>
            </tr>
          </THead>
          <TBody>
            {rows.length === 0 ? (
              <EmptyRow colSpan={10}>
                No account matches that search. Guest checkouts have no account behind them —
                find those on the orders list.
              </EmptyRow>
            ) : (
              rows.map((customer) => (
                <TR key={customer.id}>
                  <Tick />

                  <TD>
                    <RowLink href={`/admin/customers/${customer.id}`}>{customer.name}</RowLink>
                    <span className="mt-s-1 block font-mono text-[11px] text-steel">
                      {customer.email}
                    </span>
                    {customer.phone != null && (
                      <span className="mt-s-1 block font-mono text-[11px] text-steel">
                        {customer.phone}
                      </span>
                    )}
                  </TD>

                  <TD muted>
                    <span className="block text-chrome">
                      {ACCOUNT_LABELS[customer.accountType] ?? customer.accountType}
                    </span>
                    <span className="mt-s-1 block">
                      {customer.city ?? "No city on file"}
                    </span>
                    <span className="mt-s-1 block font-mono text-[11px]">
                      joined {formatDay(customer.createdAt)}
                    </span>
                  </TD>

                  {/* The answer to the question. A size step above the rest of the row. */}
                  <TD align="right" className="whitespace-nowrap">
                    <span className="block font-mono text-subhead text-chrome">
                      {customer.orderCount}
                    </span>
                  </TD>

                  <TD align="right" className="whitespace-nowrap">
                    <span className="block font-mono text-subhead text-chrome">
                      {formatStoredCents(customer.lifetimeCents)}
                    </span>
                    {customer.discountCents > 0 && (
                      <span className="mt-s-1 block font-mono text-[11px] text-steel">
                        after −{formatStoredCents(customer.discountCents)} off
                      </span>
                    )}
                  </TD>

                  <MoneyTD muted={customer.orderCount === 0}>
                    {customer.orderCount === 0 ? "—" : formatStoredCents(customer.averageCents)}
                  </MoneyTD>

                  <TD mono muted>
                    {customer.firstOrderAt == null ? "—" : formatDay(customer.firstOrderAt)}
                  </TD>

                  <TD mono muted>
                    {customer.lastOrderAt == null ? (
                      "—"
                    ) : (
                      <>
                        <span className="block text-chrome">
                          {formatDay(customer.lastOrderAt)}
                        </span>
                        <span className="mt-s-1 block">
                          {formatDayGap(now, customer.lastOrderAt)}
                        </span>
                      </>
                    )}
                  </TD>

                  <TD muted>
                    <span className="block">
                      {customer.vehicleCount === 0
                        ? "No vehicle saved"
                        : `${customer.vehicleCount} ${customer.vehicleCount === 1 ? "vehicle" : "vehicles"}`}
                    </span>
                    <span className="mt-s-1 block">
                      {customer.storageCount === 0
                        ? "Nothing in the rack"
                        : `${customer.storageCount} ${customer.storageCount === 1 ? "set" : "sets"} in the rack`}
                    </span>
                  </TD>

                  <TD align="right">
                    <ReturnPill orderCount={customer.orderCount} />
                  </TD>
                </TR>
              ))
            )}
          </TBody>
        </Table>
      </TableFrame>

      <Pagination
        path={PATH}
        params={{ ...linkParams, sort }}
        page={result.page}
        pageCount={result.pageCount}
        total={totals.customers}
        unit={totals.customers === 1 ? "customer" : "customers"}
      />

      <Footnote>
        {guests.orders === 0
          ? "Every order on the books is attached to an account."
          : `${guests.orders} guest ${guests.orders === 1 ? "order" : "orders"} worth ${formatStoredCents(
              guests.revenueCents,
            )} sit outside this list — a guest checkout leaves no account to count against.`}{" "}
        Order counts and lifetime value count paid orders only, less refunds. {CUSTOMERS_PER_PAGE} to
        a page.
      </Footnote>
    </>
  );
}

/** Repeat business, stated plainly. It is the reason this page exists. */
function ReturnPill({ orderCount }: { orderCount: number }) {
  if (orderCount === 0) return <StatusPill label="No orders yet" tone="dead" />;
  if (orderCount === 1) return <StatusPill label="Once" tone="neutral" />;
  return <StatusPill label={`Repeat · ${orderCount}×`} tone="good" />;
}
