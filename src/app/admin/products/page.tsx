import { FilterBar } from "@/components/admin/FilterBar";
import { Footnote, PageHeader } from "@/components/admin/Shell";
import { StatGrid, StatTile, formatBps } from "@/components/admin/Stat";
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
import {
  LOW_STOCK_THRESHOLD,
  PRODUCTS_PER_PAGE,
  PRODUCT_SOLD_WINDOW_MONTHS,
  listProducts,
} from "@/lib/admin/queries";
import type { ProductSort } from "@/lib/admin/types";
import { requireRole } from "@/lib/auth/session";
import { formatStoredCents } from "@/lib/admin/status";

const PATH = "/admin/products";

/**
 * `margin` orders the result set by landed margin. A staff caller must not be
 * able to rank the catalogue by a number they are not allowed to see, so the
 * key is not in their allow-list and never reaches SQL for them — the same
 * rule the query layer applies to the column itself.
 */
const OWNER_SORTS: ProductSort[] = [
  "sku",
  "name",
  "price",
  "stock",
  "sold",
  "revenue",
  "margin",
];
const STAFF_SORTS: ProductSort[] = ["sku", "name", "price", "stock", "sold", "revenue"];

const KIND_LABELS: Record<string, string> = {
  tire: "Tire",
  service: "Service",
};

export default async function ProductsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requireRole("owner", "staff");
  const isOwner = user.role === "owner";

  const params = await searchParams;

  const filters = {
    kind: readEnum<"all" | "tire" | "service">(params, "kind", ["all", "tire", "service"], "all"),
    category: readParam(params, "category"),
    brand: readParam(params, "brand"),
    query: readParam(params, "q"),
    stock: readEnum<"all" | "low" | "out">(params, "stock", ["all", "low", "out"], "all"),
    sort: readEnum<ProductSort>(params, "sort", isOwner ? OWNER_SORTS : STAFF_SORTS, "sku"),
    page: readPage(params),
  };

  const result = await listProducts(filters);
  const showCost = result.actor.isOwner;

  const linkParams = {
    kind: filters.kind === "all" ? undefined : filters.kind,
    category: filters.category === "" || filters.category === "all" ? undefined : filters.category,
    brand: filters.brand === "" || filters.brand === "all" ? undefined : filters.brand,
    q: filters.query,
    stock: filters.stock === "all" ? undefined : filters.stock,
    sort: filters.sort,
  };

  const tireLines = result.categories
    .filter((row) => row.kind === "tire")
    .reduce((total, row) => total + row.count, 0);
  const serviceLines = result.categories
    .filter((row) => row.kind === "service")
    .reduce((total, row) => total + row.count, 0);

  // Categories are narrowed to the chosen kind, but a category already in the
  // URL always stays in the list. Otherwise the select would fall back to its
  // first option while the URL still said otherwise, and the next submit would
  // silently change a filter the user never touched.
  const visibleCategories = result.categories.filter(
    (row) =>
      filters.kind === "all" || row.kind === filters.kind || row.category === filters.category,
  );
  const categoryOptions = [
    { value: "all", label: "Any category" },
    ...visibleCategories.map((row) => ({
      value: row.category,
      label: `${row.category} (${row.count})`,
    })),
  ];

  const brandOptions = [
    { value: "all", label: "Any brand" },
    ...result.brands.map((brand) => ({
      value: brand.slug,
      label: `${brand.name} (${brand.count})`,
    })),
  ];

  const columnCount = showCost ? 10 : 8;

  return (
    <>
      <PageHeader
        eyebrow="Catalogue"
        title="Every line we sell"
        description={
          showCost
            ? "Tires and shop services, with what each one cost us and what it makes. Stock is counted in single tires, not sets."
            : "Tires and shop services, with what is on the shelf right now. Stock is counted in single tires, not sets."
        }
      />

      <StatGrid columns={4} className="mb-s-4">
        <StatTile
          label="Lines matching"
          value={String(result.total)}
          hint={`${tireLines} tire SKUs · ${serviceLines} services in the catalogue`}
        />
        <StatTile
          label="Running low"
          value={String(result.lowStockCount)}
          hint={`Tire SKUs with ${LOW_STOCK_THRESHOLD} or fewer on the shelf`}
          accent={result.lowStockCount > 0}
        />
        <StatTile
          label="Out of stock"
          value={String(result.outOfStockCount)}
          hint={
            result.outOfStockCount === 0
              ? "Every tire line has something on the shelf."
              : "Nothing on the shelf — these cannot be sold today."
          }
        />
        {result.stockValueCents == null ? (
          <StatTile
            label="Shelf"
            value={String(tireLines)}
            hint="Tire SKUs stocked. Services carry no stock."
          />
        ) : (
          <StatTile
            label="Stock at cost"
            value={formatStoredCents(result.stockValueCents)}
            hint="Landed cost of every active tire on the shelf"
          />
        )}
      </StatGrid>

      <FilterBar
        path={PATH}
        values={{
          kind: filters.kind,
          category: filters.category === "" ? "all" : filters.category,
          brand: filters.brand === "" ? "all" : filters.brand,
          stock: filters.stock,
          q: filters.query,
        }}
        extra={{ sort: filters.sort }}
        fields={[
          {
            kind: "select",
            name: "kind",
            label: "Kind",
            options: [
              { value: "all", label: `Everything (${tireLines + serviceLines})` },
              { value: "tire", label: `Tires (${tireLines})` },
              { value: "service", label: `Services (${serviceLines})` },
            ],
            width: "w-[180px]",
          },
          {
            kind: "select",
            name: "category",
            label: "Category",
            options: categoryOptions,
            width: "w-[200px]",
          },
          {
            kind: "select",
            name: "brand",
            label: "Brand",
            options: brandOptions,
            width: "w-[200px]",
          },
          {
            kind: "select",
            name: "stock",
            label: "Stock",
            options: [
              { value: "all", label: "Any stock level" },
              { value: "low", label: `Low (${result.lowStockCount})` },
              { value: "out", label: `Out (${result.outOfStockCount})` },
            ],
            width: "w-[190px]",
          },
          {
            kind: "text",
            name: "q",
            label: "SKU, name, size",
            placeholder: "225/65R17",
            width: "w-[220px]",
          },
        ]}
      />

      <TableFrame>
        <Table minWidth={showCost ? 1180 : 980}>
          <THead>
            <tr>
              <TickHead />
              <SortTH
                label="SKU"
                sortKey="sku"
                activeSort={filters.sort}
                path={PATH}
                params={linkParams}
              />
              <SortTH
                label="Product"
                sortKey="name"
                activeSort={filters.sort}
                path={PATH}
                params={linkParams}
              />
              <TH>Size</TH>
              <SortTH
                label="Price"
                sortKey="price"
                activeSort={filters.sort}
                path={PATH}
                params={linkParams}
                align="right"
              />
              {showCost && (
                <>
                  <TH align="right">Cost</TH>
                  <SortTH
                    label="Margin"
                    sortKey="margin"
                    activeSort={filters.sort}
                    path={PATH}
                    params={linkParams}
                    align="right"
                  />
                </>
              )}
              <SortTH
                label="On hand"
                sortKey="stock"
                activeSort={filters.sort}
                path={PATH}
                params={linkParams}
                align="right"
              />
              <SortTH
                label="Sold"
                sortKey="sold"
                activeSort={filters.sort}
                path={PATH}
                params={linkParams}
                align="right"
              />
              <SortTH
                label="Revenue"
                sortKey="revenue"
                activeSort={filters.sort}
                path={PATH}
                params={linkParams}
                align="right"
              />
            </tr>
          </THead>
          <TBody>
            {result.rows.length === 0 ? (
              <EmptyRow colSpan={columnCount}>
                Nothing in the catalogue matches those filters. Clear them and start wider.
              </EmptyRow>
            ) : (
              result.rows.map((product) => (
                <TR key={product.id}>
                  <Tick />

                  <TD mono>
                    <RowLink href={`/admin/products/${product.sku}`} mono>
                      {product.sku}
                    </RowLink>
                  </TD>

                  <TD>
                    <span className="block">{product.name}</span>
                    <span className="mt-s-1 block text-small text-steel">
                      {describeLine(product)}
                    </span>
                  </TD>

                  <TD mono muted>
                    {product.sizeCode == null ? (
                      <span>{product.unit}</span>
                    ) : (
                      <>
                        <span className="block text-chrome">{product.sizeCode}</span>
                        {product.loadIndex != null && product.speedRating != null && (
                          <span className="mt-s-1 block">
                            {product.loadIndex}
                            {product.speedRating}
                          </span>
                        )}
                      </>
                    )}
                  </TD>

                  <TD align="right" className="whitespace-nowrap">
                    <span className="block font-mono text-[13px] leading-[18px] text-chrome">
                      {formatStoredCents(product.priceCents)}
                    </span>
                    {product.compareAtCents != null && (
                      <span className="mt-s-1 block font-mono text-[11px] text-steel line-through">
                        {formatStoredCents(product.compareAtCents)}
                      </span>
                    )}
                  </TD>

                  {showCost && (
                    <>
                      <MoneyTD muted>
                        {product.costCents == null ? "—" : formatStoredCents(product.costCents)}
                      </MoneyTD>
                      <TD align="right" mono muted={product.marginBps == null}>
                        {product.marginBps == null ? (
                          "—"
                        ) : (
                          <>
                            <span className="block text-chrome">
                              {formatBps(product.marginBps)}
                            </span>
                            <span className="mt-s-1 block text-steel">
                              {formatStoredCents(product.priceCents - (product.costCents ?? 0))}
                            </span>
                          </>
                        )}
                      </TD>
                    </>
                  )}

                  <StockTD kind={product.kind} stock={product.stock} />

                  <TD align="right" mono muted={product.soldQty === 0}>
                    {product.soldQty === 0 ? "—" : product.soldQty}
                  </TD>

                  <MoneyTD muted={product.soldCents === 0}>
                    {product.soldCents === 0 ? "—" : formatStoredCents(product.soldCents)}
                  </MoneyTD>
                </TR>
              ))
            )}
          </TBody>
        </Table>
      </TableFrame>

      <Pagination
        path={PATH}
        params={linkParams}
        page={result.page}
        pageCount={result.pageCount}
        total={result.total}
        unit={result.total === 1 ? "line" : "lines"}
      />

      <Footnote>
        {PRODUCTS_PER_PAGE} to a page. Sold and revenue cover the last {PRODUCT_SOLD_WINDOW_MONTHS}{" "}
        months of paid orders, before HST. Services are not stocked, so they never count as low or out.
        {showCost ? " Cost and margin are owner-only and are not sent to a staff session." : ""}
      </Footnote>
    </>
  );
}

/** The grey line under a product name: who makes it, what it is, how it is flagged. */
function describeLine(product: {
  brandName: string | null;
  kind: string;
  category: string;
  featured: boolean;
  active: boolean;
}): string {
  return [
    product.brandName ?? KIND_LABELS[product.kind] ?? product.kind,
    product.category,
    product.featured ? "featured" : null,
    product.active ? null : "inactive",
  ]
    .filter((part): part is string => part != null)
    .join(" · ");
}

/**
 * Stock, readable across the room: the number a size step up, and one line
 * under it saying which of the three states it is in. Only tires are stocked —
 * a service has nothing on a shelf, so it says so rather than reading as zero.
 */
function StockTD({ kind, stock }: { kind: string; stock: number }) {
  if (kind !== "tire") {
    return (
      <TD align="right" muted className="whitespace-nowrap">
        <span className="block text-small">Not stocked</span>
      </TD>
    );
  }

  return (
    <TD align="right" className="whitespace-nowrap">
      <span
        className={
          stock === 0
            ? "block font-mono text-subhead text-torch"
            : "block font-mono text-subhead text-chrome"
        }
      >
        {stock}
      </span>
      <span className="mt-s-1 block">
        {stock === 0 ? (
          <StatusPill label="Out of stock" tone="attention" />
        ) : stock <= LOW_STOCK_THRESHOLD ? (
          <StatusPill label="Low" tone="neutral" />
        ) : (
          <span className="inline-flex items-center px-[8px] py-[2px] font-mono text-[10px] uppercase leading-[16px] tracking-[0.12em] text-steel">
            Healthy
          </span>
        )}
      </span>
    </TD>
  );
}
