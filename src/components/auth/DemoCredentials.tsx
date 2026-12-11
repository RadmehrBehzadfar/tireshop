"use client";

import Link from "next/link";
import { Rule } from "@/components/ui";

/**
 * The client is being walked through this demo in person and needs to get in
 * without being handed a password over the shoulder. A quiet Panel, not a
 * banner: it states the seeded accounts, and clicking one fills the form.
 *
 * RENDERED ONLY IN THE HOSTED DEMO (isDemo(), passed down by the login page
 * as `showDemo`). A real shop never lists a login on its sign-in page.
 *
 * CUSTOMER ACCOUNTS ONLY. The owner and staff logins used to be listed here
 * too, one click from a filled form and labelled "Full admin" — which is a
 * convenience on a laptop and a self-service admin console on a public URL.
 * They are seeded with DEMO_ADMIN_PASSWORD (privilegedPasswordFromEnvironment
 * in src/db/seed/index.ts); this panel is not where that password goes.
 *
 * The account below is a seeded customer and keeps the published demo
 * password, which is the whole point of it.
 */

type DemoAccount = {
  email: string;
  name: string;
  role: string;
  detail: string;
};

const ACCOUNTS: DemoAccount[] = [
  {
    email: "amara.osei@example.ca",
    name: "Amara Osei",
    role: "Customer",
    detail: "6 orders · 2 storage sets",
  },
];

export const DEMO_PASSWORD = "demo1234";

export function DemoCredentials({
  onUse,
}: {
  /** Fills the sign-in form with the chosen account. */
  onUse: (email: string, password: string) => void;
}) {
  return (
    <section
      aria-label="Demo accounts"
      className="border border-edge bg-panel p-s-5 chamfer-14"
    >
      <div className="flex items-baseline justify-between gap-s-3">
        <h2 className="font-mono text-mono-label uppercase text-steel">
          Demo access
        </h2>
        <span className="font-mono text-[12px] leading-[16px] text-steel">
          password{" "}
          <span className="text-chrome">{DEMO_PASSWORD}</span>
        </span>
      </div>

      <Rule className="my-s-4" />

      <ul className="flex flex-col gap-s-1">
        {ACCOUNTS.map((account) => (
          <li key={account.email}>
            <button
              type="button"
              onClick={() => onUse(account.email, DEMO_PASSWORD)}
              className="flex w-full cursor-pointer items-center justify-between gap-s-4 border border-transparent px-s-3 py-s-2 text-left hover:border-edge hover:bg-panel-2"
            >
              <span className="flex min-w-0 flex-col">
                <span className="truncate font-mono text-[13px] leading-[18px] text-chrome">
                  {account.email}
                </span>
                <span className="truncate text-small text-steel">
                  {account.name} · {account.detail}
                </span>
              </span>
              <span className="shrink-0 font-mono text-mono-label uppercase text-steel">
                {account.role}
              </span>
            </button>
          </li>
        ))}
      </ul>

      <p className="mt-s-4 text-small text-steel">
        This demo sends no real email. Sign-up links, password resets and order confirmations are in
        the{" "}
        <Link href="/demo/inbox" className="text-chrome underline underline-offset-4 hover:text-torch">
          demo inbox
        </Link>
        .
      </p>
    </section>
  );
}
