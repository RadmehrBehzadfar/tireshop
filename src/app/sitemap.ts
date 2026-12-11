import type { MetadataRoute } from "next";

import { loadTires } from "@/components/shop/catalogue";
import { log } from "@/lib/platform/log";
import { isDemo, isProduction, siteOrigin } from "@/lib/platform/settings";

/**
 * The sitemap: the storefront's public pages and every tire the catalogue
 * currently shows, from the same loader the listing uses — so a SKU Kaissa
 * has stopped listing drops out here too.
 *
 * Empty unless the site is indexable (the same rule as src/app/robots.ts:
 * production, SITE_ORIGIN set, SITE_INDEXABLE=1). A sitemap full of preview
 * URLs is worse than none.
 *
 * Built per request: it reads the database, and the build has none.
 */
export const dynamic = "force-dynamic";

/** Public pages that are not generated from the catalogue. */
const PAGES: { path: string; priority: number; changeFrequency: "daily" | "weekly" | "monthly" }[] = [
  { path: "/", priority: 1, changeFrequency: "daily" },
  { path: "/tires", priority: 0.9, changeFrequency: "daily" },
  { path: "/storage", priority: 0.9, changeFrequency: "monthly" },
  { path: "/services", priority: 0.8, changeFrequency: "monthly" },
  { path: "/fitment", priority: 0.6, changeFrequency: "monthly" },
  { path: "/privacy", priority: 0.2, changeFrequency: "monthly" },
  { path: "/terms", priority: 0.2, changeFrequency: "monthly" },
  { path: "/storage-terms", priority: 0.2, changeFrequency: "monthly" },
];

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const origin = siteOrigin();
  if (process.env.SITE_INDEXABLE !== "1" || !isProduction() || isDemo() || !origin) return [];

  const entries: MetadataRoute.Sitemap = PAGES.map((page) => ({
    url: `${origin}${page.path}`,
    changeFrequency: page.changeFrequency,
    priority: page.priority,
  }));

  try {
    const tires = await loadTires();
    for (const tire of tires) {
      entries.push({
        url: `${origin}/tires/${encodeURIComponent(tire.sku)}`,
        changeFrequency: "weekly",
        priority: 0.7,
      });
    }
  } catch (error) {
    /* The static pages are still worth serving; a crawler retries tomorrow. */
    log.error("sitemap.catalogue_failed", error);
  }
  return entries;
}
