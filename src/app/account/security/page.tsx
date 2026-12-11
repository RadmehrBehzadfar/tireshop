import type { Metadata } from "next";

import { ChangePasswordForm, CloseAccountForm } from "@/components/account/SecurityForms";
import { ReplaceRecoveryCodesForm } from "@/components/auth/TwoFactorForms";
import { formatDateTime } from "@/components/shop/format";
import { Rule } from "@/components/ui";
import { revokeSessionAction, signOutEverywhereAction } from "@/lib/auth/account-actions";
import { isStaff, requireUser, sessionsForUser, type DeviceSession } from "@/lib/auth/session";
import { recoveryCodesLeft } from "@/lib/auth/totp";

export const metadata: Metadata = {
  title: "Security",
  robots: { index: false, follow: false },
};

/**
 * A user agent is not something to show a customer raw. This picks the two
 * facts a person actually uses to recognise their own device — roughly what
 * it is, and roughly what browser — and throws the rest away.
 */
function describeDevice(userAgent: string | null): string {
  if (!userAgent) return "Unknown device";
  const ua = userAgent.toLowerCase();

  const platform = ua.includes("iphone")
    ? "iPhone"
    : ua.includes("ipad")
      ? "iPad"
      : ua.includes("android")
        ? "Android"
        : ua.includes("mac os")
          ? "Mac"
          : ua.includes("windows")
            ? "Windows"
            : ua.includes("linux")
              ? "Linux"
              : "Device";

  // Order matters: Edge and Chrome both say "chrome", Safari says both.
  const browser = ua.includes("edg/")
    ? "Edge"
    : ua.includes("firefox")
      ? "Firefox"
      : ua.includes("chrome")
        ? "Chrome"
        : ua.includes("safari")
          ? "Safari"
          : "browser";

  return `${platform} · ${browser}`;
}

function SessionRow({ session }: { session: DeviceSession }) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-s-3 border-t border-edge py-s-4">
      <div className="flex min-w-0 flex-col gap-s-1">
        <span className="flex flex-wrap items-center gap-s-2 text-small text-chrome">
          {describeDevice(session.userAgent)}
          {session.current && (
            <span className="border border-edge px-s-2 py-[1px] font-mono text-[10px] uppercase leading-[16px] tracking-[0.12em] text-confirm">
              This device
            </span>
          )}
        </span>
        <span className="font-mono text-[12px] leading-[16px] text-steel">
          Signed in {formatDateTime(session.createdAt)}
          {session.ip ? ` · ${session.ip}` : ""}
        </span>
      </div>

      {session.current ? (
        <span className="font-mono text-mono-label uppercase text-steel">In use</span>
      ) : (
        <form action={revokeSessionAction}>
          <input type="hidden" name="sessionId" value={session.id} />
          <button
            type="submit"
            className="min-h-[44px] border border-edge px-s-3 font-mono text-mono-label uppercase text-steel chamfer-8 hover:border-torch hover:text-chrome focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch"
          >
            Sign out
          </button>
        </form>
      )}
    </li>
  );
}

function Section({
  title,
  note,
  children,
}: {
  title: string;
  note?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="flex flex-col gap-s-4 border-t border-edge pt-s-5">
      <div className="flex flex-col gap-s-1">
        <h2 className="text-subhead text-chrome">{title}</h2>
        {note && <p className="max-w-[62ch] text-small text-steel">{note}</p>}
      </div>
      {children}
    </section>
  );
}

export default async function SecurityPage() {
  const user = await requireUser();
  const devices = await sessionsForUser(user.id);
  const privileged = isStaff(user);
  const codesLeft = privileged ? await recoveryCodesLeft(user.id) : 0;
  const others = devices.filter((device) => !device.current).length;

  return (
    <div className="flex flex-col gap-s-7">
      <header className="flex flex-col gap-s-3">
        <h1 className="text-heading text-chrome">Security</h1>
        <Rule kind="accent" />
        <p className="max-w-[62ch] text-small text-steel">
          Your password, what is signed in to your account, and what we hold about you.
        </p>
      </header>

      <Section
        title="Password"
        note="Change it here whenever you like. You will need the one you have now."
      >
        <ChangePasswordForm />
      </Section>

      <Section
        title="Signed in"
        note={
          others === 0
            ? "This is the only device signed in to your account."
            : `${others} other ${others === 1 ? "device is" : "devices are"} signed in. If you do not recognise one, sign it out and change your password.`
        }
      >
        <ul className="flex flex-col">
          {devices.map((device) => (
            <SessionRow key={device.id} session={device} />
          ))}
        </ul>

        {others > 0 && (
          <form action={signOutEverywhereAction}>
            <button
              type="submit"
              className="min-h-[44px] border border-edge px-s-4 font-mono text-mono-label uppercase text-steel chamfer-9 hover:border-torch hover:text-chrome focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch"
            >
              Sign out everywhere, including here
            </button>
          </form>
        )}
      </Section>

      {privileged && (
        <Section
          title="Two-step sign-in"
          note="Your staff login asks for a code from your authenticator app. Recovery codes get you in if the phone is lost."
        >
          <ReplaceRecoveryCodesForm left={codesLeft} />
        </Section>
      )}

      <Section
        title="Your data"
        note="Everything the shop holds about you, as a file you can keep: your details, addresses, vehicles, orders, appointments, storage, consent choices, signed-in devices, the emails we sent and your chat history."
      >
        <a
          href="/account/data"
          download
          className="inline-flex min-h-[44px] w-fit items-center border border-edge px-s-4 font-mono text-mono-label uppercase text-chrome chamfer-9 hover:border-steel focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-torch"
        >
          Download my data
        </a>
      </Section>

      {/* Customers only: a staff or owner login is the shop's, removed from the back office. */}
      {!privileged && (
        <Section title="Close your account">
          <CloseAccountForm />
        </Section>
      )}
    </div>
  );
}
