import * as React from "react";

import { cn } from "@/lib/cn";

export type FormAlertTone = "error" | "notice";

/**
 * The whole-form message: a failed sign-in, a rate-limit lockout, a refused
 * page. There is no red in the palette — Torch is the system's attention
 * colour, and an error message is exactly the rare, small, high-signal use it
 * is budgeted for.
 */
export function FormAlert({
  tone = "error",
  title,
  children,
}: {
  tone?: FormAlertTone;
  title?: string;
  children: React.ReactNode;
}) {
  const isError = tone === "error";

  return (
    <div
      role={isError ? "alert" : "status"}
      className={cn(
        "flex flex-col gap-s-1 border bg-panel p-s-4 chamfer-8",
        isError ? "border-torch" : "border-edge",
      )}
    >
      <span
        className={cn(
          "font-mono text-mono-label uppercase",
          isError ? "text-torch" : "text-steel",
        )}
      >
        {title ?? (isError ? "Cannot sign in" : "Notice")}
      </span>
      <p className="text-small text-chrome">{children}</p>
    </div>
  );
}
