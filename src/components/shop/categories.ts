/**
 * The six tire categories, written down once.
 *
 * Client-safe on purpose — pure data, no database — so the finder, the header
 * menu and the catalogue tabs can all read it from either side of the
 * server/client boundary. Counts and prices live in category-summaries.ts,
 * which is server-only.
 *
 * The copy is for someone who does not know tires. Every line answers "is this
 * the one I need?" in plain words, and every claim is true of the category in
 * Ontario, not in general.
 */

import type { TreadPattern } from "./TreadGlyph";

export type CategorySlug =
  | "winter"
  | "all-weather"
  | "all-season"
  | "performance"
  | "all-terrain"
  | "highway-lt";

export type CategoryInfo = {
  slug: CategorySlug;
  label: string;
  /** Four to six words. Has to fit a tile, a tab and a menu row. */
  tagline: string;
  /** One or two plain sentences: what it is, and who it is for. */
  summary: string;
  /** The honest caveat — when this is the wrong choice. */
  caveat: string;
  /** When it belongs on the car, in shop terms. */
  season: string;
  /** Which tread glyph represents it. Matches the seeded treadPattern mapping. */
  pattern: TreadPattern;
};

/** Display order: what a GTA driver is most likely shopping for comes first. */
export const CATEGORIES: readonly CategoryInfo[] = [
  {
    slug: "winter",
    label: "Winter",
    tagline: "Snow, slush and ice",
    summary:
      "A soft compound that stays grippy below 7°C, with deep cuts in the tread to bite on ice. The right tire for most GTA drivers from November to April.",
    caveat:
      "Wears quickly in summer heat — take them off in spring and let us store them.",
    season: "November to April",
    pattern: "winter",
  },
  {
    slug: "all-weather",
    label: "All-weather",
    tagline: "One set, all year",
    summary:
      "Winter-rated like a winter tire, but tough enough to stay on through summer. The choice if you do not want to swap tires twice a year.",
    caveat:
      "Very good in snow, not as sharp on bare ice as a dedicated winter tire.",
    season: "All year",
    pattern: "touring",
  },
  {
    slug: "all-season",
    label: "All-season",
    tagline: "Spring to fall, quiet and long-wearing",
    summary:
      "Quiet, comfortable and slow to wear. In Ontario it is really a three-season tire, so most people pair it with a winter set.",
    caveat:
      "Below about 7°C the rubber hardens and grip drops off. Not a winter tire.",
    season: "April to November",
    pattern: "touring",
  },
  {
    slug: "performance",
    label: "Performance",
    tagline: "Summer grip, sharp steering",
    summary:
      "Stiffer and stickier for strong grip in the dry and the wet when it is warm out. For sporty cars and drivers who notice the difference.",
    caveat:
      "No good in snow or cold — it has to come off the car for winter.",
    season: "May to October",
    pattern: "touring",
  },
  {
    slug: "all-terrain",
    label: "All-terrain",
    tagline: "Trucks and SUVs, gravel and trail",
    summary:
      "Chunky, open tread that grips on gravel and dirt and still drives calmly on the highway. For pickups and SUVs that leave the pavement.",
    caveat:
      "A little louder on the highway. Many are winter-rated — look for the snowflake badge.",
    season: "All year on most",
    pattern: "allterrain",
  },
  {
    slug: "highway-lt",
    label: "Highway LT",
    tagline: "Pickups and vans that haul",
    summary:
      "Heavy-duty light-truck construction for towing and full loads, with a tread built for long highway kilometres.",
    caveat:
      "Rides firmer than a passenger tire. Worth it only if you actually carry weight.",
    season: "Spring to fall",
    pattern: "touring",
  },
];

export const CATEGORY_SLUGS: readonly CategorySlug[] = CATEGORIES.map((category) => category.slug);

export function isCategorySlug(value: string): value is CategorySlug {
  return (CATEGORY_SLUGS as readonly string[]).includes(value);
}

export function categoryInfo(slug: string): CategoryInfo | null {
  return CATEGORIES.find((category) => category.slug === slug) ?? null;
}

/** The one URL a category lives at. Every menu, tab and tile links here. */
export function categoryHref(slug: CategorySlug): string {
  return `/tires?category=${slug}`;
}

/* ─────────────────────────────────────────── "which one do I need?" ─────── */

export type ChooserVehicle = "car" | "suv" | "truck";
export type ChooserSwap = "swap" | "one-set";
export type ChooserDriving = "everyday" | "snow" | "sporty" | "gravel" | "towing";

export type ChooserAnswers = {
  vehicle: ChooserVehicle;
  swap: ChooserSwap;
  driving: ChooserDriving;
};

export type ChooserOption<T extends string> = { value: T; label: string };

/** The three questions, in order, with answers worded the way people talk. */
export const CHOOSER_QUESTIONS = {
  vehicle: {
    question: "What do you drive?",
    options: [
      { value: "car", label: "A car or small crossover" },
      { value: "suv", label: "An SUV" },
      { value: "truck", label: "A pickup or van" },
    ] satisfies ChooserOption<ChooserVehicle>[],
  },
  swap: {
    question: "Are you OK swapping tires in spring and fall?",
    options: [
      { value: "swap", label: "Yes — or you store them for me" },
      { value: "one-set", label: "No, I want one set all year" },
    ] satisfies ChooserOption<ChooserSwap>[],
  },
  driving: {
    question: "What kind of driving?",
    options: [
      { value: "everyday", label: "Mostly city and highway" },
      { value: "snow", label: "Rural roads, lots of snow" },
      { value: "sporty", label: "I like a sharp, sporty drive" },
      { value: "gravel", label: "Gravel, cottage roads or trails" },
      { value: "towing", label: "Towing or hauling heavy loads" },
    ] satisfies ChooserOption<ChooserDriving>[],
  },
} as const;

export type Recommendation = {
  /** The category to show first. */
  primary: CategorySlug;
  /** The other half of a two-set plan, or null when one set covers it. */
  pairedWith: CategorySlug | null;
  /** One or two sentences a shop owner would actually say. */
  reason: string;
};

/**
 * Plain rules, not a score. A customer asked "why that one?" should get the
 * same answer a person at the counter would give, and so should the owner
 * reading this function.
 */
export function recommendCategory(answers: ChooserAnswers): Recommendation {
  const { vehicle, swap, driving } = answers;
  const swaps = swap === "swap";
  const bigVehicle = vehicle === "suv" || vehicle === "truck";

  if (driving === "towing" && bigVehicle) {
    return swaps
      ? {
          primary: "highway-lt",
          pairedWith: "winter",
          reason:
            "Light-truck tires carry the weight safely for most of the year. Put a winter set on from November and we will store the other set.",
        }
      : {
          primary: "all-terrain",
          pairedWith: null,
          reason:
            "For one set that tows and handles winter, a heavy-duty all-terrain with the snowflake badge is the practical answer.",
        };
  }

  if (driving === "gravel" && bigVehicle) {
    return swaps
      ? {
          primary: "all-terrain",
          pairedWith: "winter",
          reason:
            "All-terrains for gravel and trail through the warm months, and a proper winter set for the icy ones.",
        }
      : {
          primary: "all-terrain",
          pairedWith: null,
          reason:
            "Pick an all-terrain with the snowflake badge and you have one set that handles gravel and a GTA winter.",
        };
  }

  if (driving === "sporty") {
    return swaps
      ? {
          primary: "performance",
          pairedWith: "winter",
          reason:
            "Performance tires for the warm months — they are the ones you will feel. They cannot stay on in winter, so pair them with a winter set.",
        }
      : {
          primary: "all-weather",
          pairedWith: null,
          reason:
            "A performance tire cannot stay on through an Ontario winter. If it has to be one set, all-weather is the safe choice.",
        };
  }

  if (driving === "snow") {
    return swaps
      ? {
          primary: "winter",
          pairedWith: "all-season",
          reason:
            "With a lot of snow, nothing beats a dedicated winter tire. Run all-seasons the rest of the year and we will store whichever set is off.",
        }
      : {
          primary: "all-weather",
          pairedWith: null,
          reason:
            "All-weather tires are winter-rated and can stay on all year. On bare ice a dedicated winter tire is still better, if you ever change your mind.",
        };
  }

  /* A car does not take truck tires. Answer the question that was actually
     asked, rather than silently falling through to the everyday advice. */
  if (driving === "gravel") {
    return swaps
      ? {
          primary: "winter",
          pairedWith: "all-season",
          reason:
            "All-terrain tires are made for trucks and SUVs, not cars. For gravel and cottage roads, winter tires for the cold months and all-seasons the rest of the year grip well.",
        }
      : {
          primary: "all-weather",
          pairedWith: null,
          reason:
            "All-terrain tires are made for trucks and SUVs, not cars. One all-weather set handles gravel roads and winter together.",
        };
  }

  if (driving === "towing") {
    return swaps
      ? {
          primary: "winter",
          pairedWith: "all-season",
          reason:
            "Cars do not need heavy-duty truck tires to tow a light trailer — they need the right load rating, which we check at the counter. Winters for the cold months, all-seasons for the rest.",
        }
      : {
          primary: "all-weather",
          pairedWith: null,
          reason:
            "Cars do not need heavy-duty truck tires to tow a light trailer — they need the right load rating, which we check at the counter. One all-weather set covers the year.",
        };
  }

  // Everyday city and highway driving — which is most people.
  return swaps
    ? {
        primary: "winter",
        pairedWith: "all-season",
        reason:
          "Two sets is still the best answer in Ontario: winter tires from November to April, all-seasons the rest of the year. We store the set that is off the car.",
      }
    : {
        primary: "all-weather",
        pairedWith: null,
        reason:
          "All-weather tires are winter-rated and made to stay on all year, so there is nothing to swap and nothing to store.",
      };
}
