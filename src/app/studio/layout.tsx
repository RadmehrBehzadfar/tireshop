import type { ReactNode } from "react";

import { guardStudio } from "./guard";

/** Every /studio page is behind guardStudio(): a 404 in production unless deliberately enabled, and owner-only then. */
export default async function StudioLayout({ children }: { children: ReactNode }) {
  await guardStudio();
  return children;
}
