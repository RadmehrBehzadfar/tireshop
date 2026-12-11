"use client";

/**
 * What an admin page shows when one of its reads fails.
 *
 * The reads used to swallow errors and render zeros — "0 orderable listings",
 * an empty outbox — which reads as a quiet shop rather than a broken query.
 * They now throw (lib/admin/queries logs the sanitised cause first), and this
 * says so plainly. The error's message never carries SQL or customer data,
 * and in production Next replaces it with a digest anyway; the digest is what
 * to look up in the logs.
 */

import { Button } from "@/components/ui";

export default function AdminError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="chamfer-14 border border-edge bg-panel px-s-5 py-s-7">
      <p className="font-mono text-mono-label uppercase text-torch">This page could not load</p>
      <p className="mt-s-3 max-w-[68ch] text-body text-chrome">
        A read from the database failed, so nothing here would have been accurate. Nothing was
        changed. Try again; if it keeps failing, the database connection is the first thing to
        check.
      </p>
      {error.digest != null && (
        <p className="mt-s-3 font-mono text-[11px] text-steel">reference {error.digest}</p>
      )}
      <div className="mt-s-4">
        <Button type="button" variant="secondary" size="sm" onClick={() => reset()}>
          Try again
        </Button>
      </div>
    </div>
  );
}
