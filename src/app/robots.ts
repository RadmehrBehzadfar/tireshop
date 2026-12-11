import type { MetadataRoute } from "next";

import { isDemo, isProduction, siteOrigin } from "@/lib/platform/settings";

/**
 * Search engines index the shop only when it is the real, finished shop:
 * production, on the domain in SITE_ORIGIN, with SITE_INDEXABLE=1 set on
 * purpose. Anything else — a preview, a demo on *.vercel.app, a production
 * deployment still carrying the name the shop is retiring — says "nothing
 * here". A crawl of the wrong name puts it in search results that outlive the
 * decision to drop it, which is tedious to unwind; so opening up is an explicit
 * switch, not something that happens because a deploy went to production.
 *
 * Opening crawling also adds catalogue page views, and in Kaissa mode those
 * spend the storefront key's request budget; the listing cache absorbs most.
 *
 * Read per request (see `dynamic` below), so flipping SITE_INDEXABLE takes
 * effect on the next deploy's first request, not at build time.
 */
export const dynamic = "force-dynamic";

/** Areas with nothing for a search engine: private, transactional or internal. */
const PRIVATE_PATHS = [
  "/admin",
  "/account",
  "/api/",
  "/cart",
  "/checkout",
  "/login",
  "/register",
  "/forgot",
  "/reset/",
  "/invite/",
  "/verify/",
  "/email-change/",
  "/unsubscribe/",
  "/studio",
];

function isSiteIndexable(): boolean {
  return process.env.SITE_INDEXABLE === "1" && isProduction() && !isDemo() && siteOrigin() !== null;
}

export default function robots(): MetadataRoute.Robots {
  const origin = siteOrigin();
  if (!isSiteIndexable() || !origin) {
    return { rules: { userAgent: "*", disallow: "/" } };
  }
  return {
    rules: { userAgent: "*", allow: "/", disallow: PRIVATE_PATHS },
    sitemap: `${origin}/sitemap.xml`,
    host: origin,
  };
}
