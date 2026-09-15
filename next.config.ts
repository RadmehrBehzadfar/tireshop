import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* better-sqlite3 is a native addon: it resolves a .node binary at runtime,
     which a bundler cannot follow. Keep it external so it is require()d from
     node_modules on the server instead of being traced into a chunk. */
  serverExternalPackages: ["better-sqlite3"],

  /* Pin the seeded database into every server function. src/db/client.ts
     writes its path out as a literal so the file tracer can follow it, but the
     tracer is not handed the build environment and so cannot tell that the
     deployed server opens /tmp instead. This makes the include unconditional
     rather than inferred. Demo-only: it goes when the data moves to Supabase. */
  outputFileTracingIncludes: {
    "/**": ["./data/fahrenheit.db*"],
  },

  /* Belt for the braces. media/ and screens/ are gitignored, so they are not in
     a deployment clone to begin with — this is what stops them mattering if
     somebody force-adds them later. */
  outputFileTracingExcludes: {
    "/**": ["./media/**", "./screens/**", "./designPrototype/**", "./docs/**"],
  },

  /* The dev overlay badge sits bottom-left, directly over the hero CTA. Off so
     what we screenshot and demo is what ships. */
  devIndicators: false,
};

export default nextConfig;
