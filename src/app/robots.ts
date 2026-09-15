import type { MetadataRoute } from "next";

/**
 * Nothing here gets indexed.
 *
 * This is a demo on a *.vercel.app URL, carrying a business name the shop is
 * in the middle of retiring. A crawl now puts the old name in search results
 * that outlive the decision to drop it, which is tedious to unwind.
 *
 * Open this up at launch, on the real domain, alongside a sitemap.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      disallow: "/",
    },
  };
}
