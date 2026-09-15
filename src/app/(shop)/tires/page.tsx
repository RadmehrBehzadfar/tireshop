import type { Metadata } from "next";
import Link from "next/link";
import { cache, type ReactNode } from "react";

import { Button, Card } from "@/components/ui";
import {
  ActiveFilters,
  clearFiltersHref,
  countActiveFilters,
} from "@/components/shop/ActiveFilters";
import { CatalogueToolbar, Pagination } from "@/components/shop/CatalogueToolbar";
import { CategoryTabs } from "@/components/shop/CategoryTabs";
import { FilterRail, RAIL_HEADING_ID } from "@/components/shop/FilterRail";
import { FilterSheet } from "@/components/shop/FilterSheet";
import {
  AvailabilityPendingNotice,
  CatalogueNotSyncedNotice,
} from "@/components/shop/KaissaNotice";
import { Container, PageHeader } from "@/components/shop/PageHeader";
import { ProductCard, type CardAvailability } from "@/components/shop/ProductCard";
import {
  buildQuery,
  parseCatalogueParams,
  queryCatalogue,
  type CatalogueParams,
  type CatalogueResult,
  type RawSearchParams,
} from "@/components/shop/catalogue";
import { loadCategorySummaries } from "@/components/shop/category-summaries";
import { categoryInfo, type CategoryInfo } from "@/components/shop/categories";
import { SHOP } from "@/components/shop/shop-info";
import { explainSize, normaliseSize } from "@/components/shop/size";
import { availabilityForDisplay } from "@/lib/kaissa/availability";
import { isKaissaEnabled, shopSettings } from "@/lib/kaissa/config";

type TiresPageProps = {
  searchParams: Promise<RawSearchParams>;
};

const DEFAULT_DESCRIPTION =
  "Winter, all-weather, all-season, performance and all-terrain tires in stock in Markham. Filter by size, brand, rim diameter and price.";

/* ───────────────────────────────────────────────────────────── loading ── */

/* generateMetadata and the page both need the result. React's cache dedupes
   the read within one request; it is keyed on the canonical query string so
   two spellings of the same URL share it. */
const loadCatalogue = cache(async (query: string): Promise<CatalogueResult> => {
  const search = new URLSearchParams(query);
  const raw: RawSearchParams = {};
  for (const key of new Set(search.keys())) {
    const values = search.getAll(key);
    raw[key] = values.length > 1 ? values : values[0];
  }
  return queryCatalogue(parseCatalogueParams(raw));
});

async function catalogueFor(searchParams: Promise<RawSearchParams>): Promise<CatalogueResult> {
  return loadCatalogue(buildQuery(parseCatalogueParams(await searchParams)));
}

/* ──────────────────────────────────────────────── what is being browsed ── */

type View = {
  /** Exactly one known category. */
  single: CategoryInfo | null;
  /** The plain-text heading, also the document title. */
  titleText: string;
  heading: ReactNode;
  lede: ReactNode;
  detail: ReactNode;
  description: string;
};

/** "Winter", "Winter and All-season", "Winter, All-season and Performance". */
function joinLabels(labels: string[]): string {
  if (labels.length <= 2) return labels.join(" and ");
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}

/** "All-weather" -> "all-weather", "Highway LT" -> "highway LT", for use mid-sentence. */
function midSentence(label: string): string {
  return label.replace(/^[A-Z](?=[a-z])/, (letter) => letter.toLowerCase());
}

function describe(params: CatalogueParams): View {
  const known = params.categories
    .map((slug) => categoryInfo(slug))
    .filter((info): info is CategoryInfo => info != null);
  const allKnown = known.length === params.categories.length;
  const single = params.categories.length === 1 && known.length === 1 ? known[0] : null;

  let noun: string;
  if (params.categories.length === 0) noun = params.size ? "Tires" : "All tires";
  else if (allKnown) noun = `${joinLabels(known.map((info) => info.label))} tires`;
  else noun = "Tires";

  const size = params.size;
  const sizeExplained = size ? explainSize(size) : null;
  const titleText = size ? `${noun} in ${size}` : noun;
  const heading = size ? (
    <>
      {noun} in <span className="font-mono tracking-normal">{size}</span>
    </>
  ) : (
    noun
  );

  if (single) {
    return {
      single,
      titleText,
      heading,
      lede: single.summary,
      detail: (
        <>
          <span className="font-semibold text-chrome">{single.season}.</span> {single.caveat}
        </>
      ),
      description: single.summary,
    };
  }

  if (size) {
    return {
      single: null,
      titleText,
      heading,
      lede: sizeExplained ? (
        `${sizeExplained.sentence.charAt(0).toUpperCase()}${sizeExplained.sentence.slice(1)}.`
      ) : (
        <>
          That does not read like a tire size. It should look like{" "}
          <span className="font-mono text-chrome">225/65R17</span>, moulded into the sidewall.
        </>
      ),
      detail: null,
      description: normaliseSize(size)
        ? `Every tire we stock in ${size}, priced per tire before tax.`
        : DEFAULT_DESCRIPTION,
    };
  }

  if (params.categories.length > 1) {
    return {
      single: null,
      titleText,
      heading,
      lede: "More than one type at once. Pick a single tab below to read what it is for.",
      detail: null,
      description: DEFAULT_DESCRIPTION,
    };
  }

  return {
    single: null,
    titleText,
    heading,
    lede: "Priced per tire, before tax, and fitted here in Markham. Not sure which type you need? Each tab below says what it is for.",
    detail: null,
    description: DEFAULT_DESCRIPTION,
  };
}

export async function generateMetadata({ searchParams }: TiresPageProps): Promise<Metadata> {
  const result = await catalogueFor(searchParams);
  const view = describe(result.params);
  // For the browser tab, history and bookmarks. Not what a screen reader hears
  // after a filter: Next's route announcer fires before streamed metadata has
  // set this title, so it falls back to the h1, which has no count and does not
  // change for most filters. CatalogueToolbar's ResultsAnnouncer says that.
  const title = [
    view.titleText,
    `${result.facets.inStockCount} in stock`,
    result.page > 1 ? `page ${result.page}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return { title, description: view.description };
}

/* ──────────────────────────────────────────────────────────── the parts ── */

const HELP_LINKS = [
  { href: "/fitment", label: "Find by vehicle" },
  { href: "/fitment?tab=size", label: "Search by size" },
  { href: "/fitment?tab=type&choose=1", label: "Help me choose" },
] as const;

/** One slim row in place of the old card, so it never pushes the tabs down. */
function SizeHelp() {
  return (
    <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-s-3 lg:flex-col lg:items-start">
      <p id="tires-size-help" className="text-small text-steel">
        Not sure of your size?
      </p>
      <ul aria-labelledby="tires-size-help" className="-ml-s-1 flex flex-wrap items-center">
        {HELP_LINKS.map((link, index) => (
          <li key={link.href} className="flex items-center">
            {index > 0 ? <span aria-hidden="true" className="mx-s-1 h-[14px] w-px bg-edge" /> : null}
            <Link
              href={link.href}
              className="inline-flex min-h-[44px] items-center px-s-1 text-small font-semibold text-chrome underline decoration-steel underline-offset-4 transition-colors hover:text-torch hover:decoration-torch motion-reduce:transition-none lg:pointer-fine:min-h-[32px]"
            >
              {link.label}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Mono({ children }: { children: ReactNode }) {
  return <span className="font-mono">{children}</span>;
}

function PhoneLink() {
  return (
    <a
      href={SHOP.phoneHref}
      className="font-mono text-chrome underline underline-offset-4 hover:text-torch"
    >
      {SHOP.phone}
    </a>
  );
}

/** Nothing matched. Say why in plain words, and offer the nearest thing that does. */
async function EmptyState({ result, view }: { result: CatalogueResult; view: View }) {
  const { params } = result;
  const { single } = view;

  if (single) {
    const name = midSentence(single.label);
    const others = countActiveFilters(params) - params.categories.length;
    const summaries = await loadCategorySummaries();
    const carried = summaries.find((summary) => summary.slug === single.slug)?.total ?? 0;
    const onlyCategory = `/tires${buildQuery(
      {
        ...params,
        brandSlugs: [],
        rims: [],
        widths: [],
        aspects: [],
        price: null,
        severeSnow: false,
        inStock: false,
        size: null,
        q: null,
      },
      { page: 1 },
    )}`;

    if (carried === 0) {
      return (
        <Card className="mt-s-5 flex flex-col items-start gap-s-4">
          <h2 className="font-display text-heading text-chrome">No {name} tires listed right now</h2>
          <p className="max-w-[56ch] text-body text-steel">
            We can usually have them here the next morning. Call the shop on <PhoneLink /> and we
            will tell you honestly what we can get in your size.
          </p>
          <div className="flex flex-wrap gap-s-3">
            <Button href={clearFiltersHref({ ...params, categories: [] })} variant="secondary">
              See every tire
            </Button>
            <Button href="/fitment?tab=type&choose=1" variant="ghost">
              Help me choose
            </Button>
          </div>
        </Card>
      );
    }

    if (params.size && normaliseSize(params.size)) {
      /* The type and the size, every other filter off. When the size is the
         only other filter, that is this result already. When it is not, one of
         the others may be what emptied the page, and "no winter tires in that
         size" would be untrue. */
      const sizeOnly: CatalogueParams = {
        ...params,
        brandSlugs: [],
        rims: [],
        widths: [],
        aspects: [],
        price: null,
        severeSnow: false,
        inStock: false,
        q: null,
        page: 1,
      };
      const sized = others === 1 ? result : await loadCatalogue(buildQuery(sizeOnly));

      if (sized.total > 0) {
        const filters = others - 1 === 1 ? "that filter" : "those filters";
        const tires = sized.total === 1 ? "tire" : "tires";
        return (
          <Card className="mt-s-5 flex flex-col items-start gap-s-4">
            <h2 className="font-display text-heading text-chrome">
              No {name} tires in <Mono>{params.size}</Mono> match {filters}
            </h2>
            <p className="max-w-[56ch] text-body text-steel">
              We have <Mono>{sized.total}</Mono> {name} {tires} in <Mono>{params.size}</Mono>, just
              none with {filters} as well. Take one off, or see{" "}
              {sized.total === 1 ? "it" : "them all"}.
            </p>
            <div className="flex flex-wrap gap-s-3">
              <Button href={`/tires${buildQuery(sizeOnly)}`} variant="secondary">
                {/* One span, so the words keep ordinary spaces rather than the
                    button's icon gap, and the label still fits a phone. */}
                <span>
                  See {sized.total === 1 ? "the one" : <>all <Mono>{sized.total}</Mono></>}
                  <span className="sr-only">{` ${name} ${tires}`}</span> in{" "}
                  <Mono>{params.size}</Mono>
                </span>
              </Button>
              <Button href="/fitment" variant="ghost">
                Find by vehicle
              </Button>
            </div>
          </Card>
        );
      }

      // Category facet counts ignore the category, so this is every type in that size.
      const otherTypes = sized.facets.categories.reduce((sum, option) => sum + option.count, 0);
      return (
        <Card className="mt-s-5 flex flex-col items-start gap-s-4">
          <h2 className="font-display text-heading text-chrome">
            No {name} tires in <Mono>{params.size}</Mono>
          </h2>
          <p className="max-w-[56ch] text-body text-steel">
            We do not have {name} tires in <Mono>{params.size}</Mono> on the list today
            {otherTypes > 0 ? (
              <>
                , but we do have <Mono>{otherTypes}</Mono> {otherTypes === 1 ? "tire" : "tires"} of
                other types in that size
              </>
            ) : null}
            . Most sizes can be here the next morning — call the shop on <PhoneLink /> and we will
            tell you honestly if yours cannot.
          </p>
          <div className="flex flex-wrap gap-s-3">
            {/* Never offer a way out that leads to another empty page. */}
            {otherTypes > 0 ? (
              <>
                <Button
                  href={`/tires${buildQuery(sizeOnly, { categories: [] })}`}
                  variant="secondary"
                >
                  Every type in <Mono>{params.size}</Mono>
                </Button>
                <Button href={onlyCategory} variant="ghost">
                  All {name} tires
                </Button>
              </>
            ) : (
              <>
                <Button href={onlyCategory} variant="secondary">
                  All {name} tires
                </Button>
                <Button href="/fitment" variant="ghost">
                  Find by vehicle
                </Button>
              </>
            )}
          </div>
        </Card>
      );
    }

    return (
      <Card className="mt-s-5 flex flex-col items-start gap-s-4">
        <h2 className="font-display text-heading text-chrome">
          No {name} tires match {others === 1 ? "that filter" : "those filters"}
        </h2>
        <p className="max-w-[56ch] text-body text-steel">
          We carry <Mono>{carried}</Mono> {name} {carried === 1 ? "tire" : "tires"}, just none with{" "}
          {others === 1 ? "that filter" : "those filters"} as well. Take one off, or see the whole
          range.
        </p>
        <div className="flex flex-wrap gap-s-3">
          <Button href={onlyCategory} variant="secondary">
            See all <Mono>{carried}</Mono> {name} tires
          </Button>
          <Button href="/fitment" variant="ghost">
            Find by vehicle
          </Button>
        </div>
      </Card>
    );
  }

  return (
    <Card className="mt-s-5 flex flex-col items-start gap-s-4">
      <h2 className="font-display text-heading text-chrome">Nothing matches that</h2>
      <p className="max-w-[56ch] text-body text-steel">
        We carry <Mono>{result.catalogueSize}</Mono> tires across six types, but not in that
        combination. Take a filter off, or tell us the vehicle and we will work the size out for
        you.
      </p>
      <div className="flex flex-wrap gap-s-3">
        <Button href={clearFiltersHref(params)} variant="secondary">
          Clear filters
        </Button>
        <Button href="/fitment" variant="ghost">
          Find by vehicle
        </Button>
      </div>
    </Card>
  );
}

/* ─────────────────────────────────────────────────────────────── the page ── */

export default async function TiresPage({ searchParams }: TiresPageProps) {
  const result = await catalogueFor(searchParams);
  const { params } = result;
  const view = describe(params);

  /* One availability call for the whole page, never one per card (section 8).
     The catalogue itself is already filtered to Kaissa's orderable listings,
     so the facet counts and these badges describe the same set of tires. */
  const kaissa = isKaissaEnabled();
  const backorderText = kaissa ? shopSettings().backorderText : "";
  let live: Map<string, CardAvailability> | null = null;
  let reachable = true;
  if (kaissa && result.rows.length > 0) {
    const answer = await availabilityForDisplay(result.rows.map((tire) => tire.sku));
    live = answer.rows;
    reachable = answer.reachable;
  }

  return (
    <Container className="pb-s-9">
      <PageHeader
        compact
        eyebrow="Catalogue"
        title={view.heading}
        lede={view.lede}
        detail={view.detail}
        aside={<SizeHelp />}
      />

      {/* Phone order: header, size help, categories, filters in use, toolbar,
          results. Nothing needed to reach a category is behind a tap. */}
      <CategoryTabs result={result} className="mt-s-3 sm:mt-s-5" />
      <ActiveFilters result={result} className="mt-s-2" />

      {kaissa && result.catalogueSize === 0 ? (
        <CatalogueNotSyncedNotice className="mt-s-4" />
      ) : null}
      {kaissa && !reachable && result.rows.length > 0 ? (
        <AvailabilityPendingNotice className="mt-s-4" />
      ) : null}

      <div className="mt-s-4 grid gap-s-6 lg:mt-s-5 lg:grid-cols-[280px_minmax(0,1fr)] lg:gap-s-7">
        <div className="hidden lg:block">
          <FilterRail result={result} />
        </div>

        <div className="min-w-0">
          <CatalogueToolbar
            result={result}
            filters={
              <FilterSheet
                activeCount={countActiveFilters(params)}
                total={result.total}
                resetKey={buildQuery(params)}
                inlineFocusId={RAIL_HEADING_ID}
              >
                <FilterRail result={result} variant="sheet" idPrefix="sheet-" />
              </FilterSheet>
            }
          />

          {result.rows.length === 0 ? (
            <EmptyState result={result} view={view} />
          ) : (
            <>
              <h2 className="sr-only">Results</h2>
              <ul className="mt-s-4 grid gap-s-4 sm:grid-cols-2 xl:grid-cols-3">
                {result.rows.map((tire) => (
                  <li key={tire.sku} className="flex">
                    <ProductCard
                      tire={tire}
                      availability={kaissa ? (live?.get(tire.sku) ?? null) : undefined}
                      backorderText={backorderText}
                    />
                  </li>
                ))}
              </ul>
              <Pagination result={result} />
            </>
          )}

          <p className="mt-s-6 max-w-[68ch] text-small text-steel">
            Prices are per tire before tax. HST is itemised at checkout, never buried in the sticker
            price. Ontario&rsquo;s tire recycling fee of <Mono>$5.85</Mono> a tire is charged in
            store when you collect, so it is not in the total you pay online. Need them fitted?{" "}
            <Link
              href="/services"
              className="text-chrome underline underline-offset-4 hover:text-torch"
            >
              Mounting and balancing is <Mono>$34.95</Mono> a tire
            </Link>
            .
          </p>
        </div>
      </div>
    </Container>
  );
}
