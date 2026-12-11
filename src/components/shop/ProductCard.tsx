import Link from "next/link";
import { ViewTransition } from "react";

import { Odometer } from "@/components/motion/Odometer";
import { Card, Chip, SpecBadge } from "@/components/ui";
import { formatCents } from "@/lib/money";

import type { CatalogueTire } from "./catalogue";
import { categoryLabel, loadSpeed } from "./format";
import { RecyclingFeeNote } from "./KaissaNotice";
import { PromoBadge } from "./PromoBadge";
import { kaissaStockState, StockDot, type StockDotOverride } from "./StockDot";
import { TreadGlyph } from "./TreadGlyph";

/** Tires sell in sets. The set price is the number a shopper is actually deciding on. */
const SET = 4;

/**
 * What one card needs from a live availability call. The page makes ONE call
 * for every SKU on it (spec section 8) and hands each card its own row, so a
 * card never reaches for Kaissa itself.
 */
export type CardAvailability = {
  orderable: boolean;
  stocked: boolean | null;
  inStock: boolean;
  available: number | null;
  backorderable: boolean;
  /** Kaissa's published web price. Null keeps the catalogue price. */
  webPriceCents: number | null;
};

export function ProductCard({
  tire,
  availability,
  backorderText = "",
}: {
  tire: CatalogueTire;
  /**
   * Kaissa mode only. Undefined means the page made no live call; null means
   * it did and Kaissa did not answer, which the dot says rather than guessing.
   */
  availability?: CardAvailability | null;
  backorderText?: string;
}) {
  const index = loadSpeed(tire.loadIndex, tire.speedRating);

  /* A page that made no live call still has Kaissa's own last synced listing
     to go on, which is the "last catalogue we read" section 8 allows. Only in
     demo mode is `listing` null and the local stock count the right answer. */
  const listing = tire.listing;
  const kaissa = availability !== undefined || listing != null;
  const row: CardAvailability | null =
    availability !== undefined
      ? availability
      : listing != null
        ? { ...listing, webPriceCents: null }
        : null;

  const priceCents = row?.webPriceCents ?? tire.priceCents;
  const override: StockDotOverride | null = kaissa
    ? kaissaStockState(row, backorderText)
    : null;
  const soldOut = kaissa ? override?.tone === "out" : tire.stock <= 0;

  return (
    <Card
      padding="none"
      as="article"
      className="group relative flex flex-col transition-colors hover:border-steel"
    >
      <div className="flex items-stretch gap-s-4 border-b border-edge">
        <TreadGlyph pattern={tire.treadPattern} className="w-s-7 shrink-0 self-stretch" />
        <div className="flex min-w-0 flex-1 flex-col justify-center gap-s-1 py-s-4 pr-s-5">
          <p className="font-mono text-mono-label text-steel uppercase">
            {tire.brandName}
            {tire.brandHouse ? " · House" : ""}
          </p>
          {/* The stretched pseudo-element makes the whole card the hit area
              without nesting anything inside the anchor. */}
          <h3 className="text-subhead text-chrome">
            <Link
              href={`/tires/${encodeURIComponent(tire.sku)}`}
              className="after:absolute after:inset-0 after:content-[''] group-hover:text-torch motion-safe:transition-colors"
            >
              {/* The same name on the product page: it travels there rather than
                  being replaced, so it reads as going deeper into one thing. */}
              <ViewTransition name={`tire-${tire.sku}`} share="tire-morph" default="none">
                <span className="inline-block">{tire.name}</span>
              </ViewTransition>
            </Link>
          </h3>
        </div>
      </div>

      <div className="flex flex-1 flex-col gap-s-4 p-s-5">
        <div className="flex flex-wrap items-center gap-s-2">
          <SpecBadge label="Size" value={tire.sizeCode} chamfered />
          {index ? <SpecBadge label="Index" value={index} chamfered /> : null}
        </div>

        <div className="flex flex-wrap items-center gap-s-2">
          {tire.severeSnow ? <Chip>3PMSF</Chip> : null}
          {tire.runFlat ? <Chip>Run-flat</Chip> : null}
          <Chip>{categoryLabel(tire.category)}</Chip>
        </div>

        <div className="mt-auto flex flex-col gap-s-2">
          {tire.badge ? <PromoBadge badge={tire.badge} className="self-start" /> : null}

          <div className="flex flex-wrap items-baseline gap-x-s-3 gap-y-s-1">
            <Odometer
              value={formatCents(priceCents)}
              className="font-mono text-[24px] leading-[28px] font-medium tracking-[0.01em] text-chrome"
            />
            {tire.compareAtCents != null && tire.compareAtCents > priceCents ? (
              <span className="font-mono text-mono-spec text-steel line-through">
                {formatCents(tire.compareAtCents)}
              </span>
            ) : null}
            <span className="font-mono text-[12px] tracking-[0.08em] text-steel uppercase">
              per tire
            </span>
          </div>

          <p className="font-mono text-[12px] leading-[16px] tracking-[0.08em] text-steel uppercase">
            Set of {SET} <span className="text-chrome">{formatCents(priceCents * SET)}</span>
          </p>

          <RecyclingFeeNote />

          <StockDot
            stock={tire.stock}
            override={override}
            className={soldOut ? "opacity-80" : undefined}
          />
        </div>
      </div>
    </Card>
  );
}

export default ProductCard;
