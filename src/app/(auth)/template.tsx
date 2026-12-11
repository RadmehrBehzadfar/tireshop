import { ViewTransition, type ReactNode } from "react";

/** Sign-in pages arrive the same way the shop does. See src/app/(shop)/template.tsx for why this is a template. */
export default function AuthTemplate({ children }: { children: ReactNode }) {
  return (
    <ViewTransition enter="page-in" exit="page-out" default="none">
      <div className="page-rise contents">{children}</div>
    </ViewTransition>
  );
}
