import { cn } from "@/lib/cn";

/**
 * The tread crops in `public/backdrop`. Both are close crops of real tread —
 * blocks, sipes and grooves only. No sidewall, no moulded text, no maker's
 * name, which is the rule in CLAUDE.md and also the only way a photograph
 * sits in this system without reading as a supplier's ad.
 */
export type Tread = "touring" | "winter";

/** Where the texture comes from and how it dissolves before it reaches copy. */
export type TreadAnchor = "hero" | "band";

interface Placement {
  /** The region the image is allowed to occupy inside its section. */
  box: string;
  /** Which part of the crop survives the cover-crop. */
  origin: string;
  /** Alpha mask. The tread is at full strength at the anchor and gone by the copy. */
  mask: string;
  /**
   * Peak opacity. Set per placement, not globally: the winter crop carries
   * packed snow and is far brighter than the touring one, and the storage band
   * sits on Panel rather than Void, so each combination needs its own number
   * to land on the same perceived weight.
   */
  opacity: number;
}

const PLACEMENT: Record<TreadAnchor, Placement> = {
  /* Right edge, vertically centred: the gutter beside the headline on a phone,
     the space around the tire panel on a desktop. Never under the finder. */
  hero: {
    box: "inset-y-0 right-0 w-[72%] md:w-[58%]",
    origin: "object-[70%_center]",
    mask: "radial-gradient(78% 118% at 100% 46%, #000 0%, rgba(0,0,0,0.55) 40%, transparent 76%)",
    opacity: 0.11,
  },
  /* Top-right corner of a full-bleed band, falling away from the numbered
     steps so the hairline rules between them stay the strongest edge. */
  band: {
    box: "inset-y-0 right-0 w-[62%]",
    origin: "object-[60%_20%]",
    mask: "radial-gradient(92% 104% at 100% 0%, #000 0%, rgba(0,0,0,0.5) 42%, transparent 78%)",
    opacity: 0.08,
  },
};

/**
 * A photograph of tire tread laid behind a section as texture.
 *
 * It is decoration, so it is hidden from assistive tech, ignores the pointer,
 * and sits on a negative z-index — the host section needs `relative isolate`
 * so that stays scoped to the section and above its own background. It never
 * reaches a tenth of its own contrast, and the mask retires it well before any
 * text, so nothing on the page loses a point of contrast to it.
 */
export function TreadBackdrop({
  tread,
  anchor,
  className,
}: {
  tread: Tread;
  anchor: TreadAnchor;
  className?: string;
}) {
  const place = PLACEMENT[anchor];

  return (
    <div
      aria-hidden
      className={cn("pointer-events-none absolute -z-10 overflow-hidden", place.box, className)}
    >
      <picture>
        <source srcSet={`/backdrop/tread-${tread}.avif`} type="image/avif" />
        {/* Plain <img>, not next/image: this is a fixed decorative asset with
            no layout contribution and no art direction to negotiate, and the
            <picture> already does the AVIF/WebP handoff the optimiser would. */}
        <img
          src={`/backdrop/tread-${tread}.webp`}
          alt=""
          decoding="async"
          /* Decoration never competes with the headline: the hero's loads at
             low priority, and anything further down the page waits until it
             is nearly in view. */
          loading={anchor === "hero" ? "eager" : "lazy"}
          fetchPriority="low"
          className={cn("parallax absolute inset-0 h-full w-full object-cover", place.origin)}
          style={{
            opacity: place.opacity,
            maskImage: place.mask,
            WebkitMaskImage: place.mask,
          }}
        />
      </picture>
    </div>
  );
}
