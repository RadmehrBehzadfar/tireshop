import type { NextConfig } from "next";

const SECURITY_HEADERS = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // For browsers that predate CSP frame-ancestors (set in src/proxy.ts).
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  {
    key: "Permissions-Policy",
    // Nothing on the site uses any of these. The studio's clipboard write is same-origin and unaffected.
    value:
      "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=(), bluetooth=(), browsing-topics=()",
  },
  /* Two years, subdomains included. Only from a production server: sent over
     https to localhost by `next dev --experimental-https`, it would pin every
     other local app to https for two years. `preload` is left off until the
     owner confirms no subdomain of the final domain still serves plain http. */
  ...(process.env.NODE_ENV === "production"
    ? [{ key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" }]
    : []),
];

/* Pages whose URL carries a one-time token: password reset, staff invite,
   email verification, email-change confirmation, unsubscribe, and a guest's
   order confirmation (?k=). */
const SECRET_URL_SOURCES = [
  "/checkout/confirmation/:path*",
  "/reset/:path*",
  "/invite/:path*",
  "/verify/:path*",
  "/email-change/:path*",
  "/unsubscribe/:path*",
];

const nextConfig: NextConfig = {
  /* PGlite is Postgres compiled to WebAssembly, and loads its .wasm and data
     files from beside its own module at runtime. A bundler that inlines it
     loses those files, so it is required from node_modules on the server
     instead. It only runs in DEMO_MODE; production uses postgres-js. */
  serverExternalPackages: ["@electric-sql/pglite"],

  /* The seeded demo database, for DEMO_MODE. src/db/client.ts builds its path
     at runtime, which the file tracer cannot follow, so it is included
     explicitly. Harmless when absent: a production build has no snapshot. */
  outputFileTracingIncludes: {
    /* content/legal: the privacy policy and terms, read at runtime by
       src/lib/compliance/legal.ts (the pages, checkout's terms version and the
       boot check). A deployment without them refuses to start. */
    "/**": ["./data/demo-snapshot.tar.gz", "./content/legal/**"],
  },

  /* media/ and screens/ are gitignored, so they are not in a deployment clone
     to begin with — this is what stops them mattering if somebody force-adds
     them later. */
  outputFileTracingExcludes: {
    "/**": ["./media/**", "./screens/**", "./designPrototype/**", "./docs/**"],
  },

  /* The dev overlay badge sits bottom-left, directly over the hero CTA. Off so
     what we screenshot and demo is what ships. */
  devIndicators: false,

  /* "X-Powered-By: Next.js" tells a scanner which advisories to try first. */
  poweredByHeader: false,

  /* Static security headers, on every response including files and API
     routes. The Content-Security-Policy is NOT here: it carries a per-request
     nonce, so src/proxy.ts sets it. */
  async headers() {
    return [
      { source: "/:path*", headers: SECURITY_HEADERS },
      /* A reset, invite, verification or unsubscribe link carries its token in the path. With
         the default policy, clicking any link off that page would send the
         path to the next site as the Referer. Listed after the catch-all:
         when two entries set the same header, the later one wins. */
      ...SECRET_URL_SOURCES.map((source) => ({
        source,
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      })),
    ];
  },
};

export default nextConfig;
