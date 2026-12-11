import { ViewTransition, type ReactNode } from "react";

/**
 * Re-created on every navigation, unlike a layout, which is what gives a page an
 * arrival and a departure. The old page lifts away through the view transition
 * and the new one comes in through .page-rise (src/app/motion.css). The wrapper
 * is display: contents, so it adds no box and changes no layout.
 */
export default function ShopTemplate({ children }: { children: ReactNode }) {
  return (
    <ViewTransition enter="page-in" exit="page-out" default="none">
      <div className="page-rise contents">{children}</div>
    </ViewTransition>
  );
}
