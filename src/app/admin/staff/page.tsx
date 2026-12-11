/**
 * /admin/staff — who has a back-office login (P-026). Owner only.
 *
 * Onboarding a hire, promoting a manager, cutting off a leaver and getting a
 * colleague back in after a lost phone used to take SQL on the production
 * database. Every one of them is a button here, each an owner-only server
 * action (lib/admin/staff-actions.ts) that re-checks the role, keeps at least
 * one owner, signs the changed login out everywhere and writes an audit line.
 *
 * The page shows sign-in STATE only — whether the invite was taken up, whether
 * an authenticator is enrolled, when they last signed in. It never shows a
 * link, a password or a secret, because none of those is stored anywhere it
 * could read.
 */

import { Footnote, PageHeader, Section } from "@/components/admin/Shell";
import { StatGrid, StatTile } from "@/components/admin/Stat";
import { StaffInviteForm, StaffMemberActions, StaffReinstateForm } from "@/components/admin/StaffForms";
import { StatusPill } from "@/components/admin/StatusPill";
import { EmptyState } from "@/components/admin/Table";
import { Card } from "@/components/ui";
import { listStaff, type StaffMember } from "@/lib/admin/queries";
import {
  changeStaffRoleAction,
  deactivateStaffAction,
  inviteStaffAction,
  reinstateStaffAction,
  resendStaffInviteAction,
  resetStaffTwoFactorAction,
} from "@/lib/admin/staff-actions";
import { formatDay, formatDayGap, formatDayTime } from "@/lib/admin/time";
import { requireRole } from "@/lib/auth/session";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Staff · BandB",
};

function MemberStatus({ member, now }: { member: StaffMember; now: number }) {
  if (member.emailVerifiedAt == null) {
    return (
      <StatusPill
        label={member.inviteExpiresAt == null ? "Invite expired" : "Invited"}
        tone="attention"
      />
    );
  }
  if (member.totpEnabledAt == null) return <StatusPill label="No authenticator yet" tone="attention" />;
  return (
    <StatusPill
      label={member.lastLoginAt != null && now - member.lastLoginAt < 30 * 86_400_000 ? "Active" : "Quiet"}
      tone={member.lastLoginAt != null && now - member.lastLoginAt < 30 * 86_400_000 ? "good" : "neutral"}
    />
  );
}

function statusLine(member: StaffMember, now: number): string {
  if (member.emailVerifiedAt == null) {
    return member.inviteExpiresAt == null
      ? "Has not taken up the invitation and the link has run out. Send a new set-password link."
      : `Invitation out; the link expires ${formatDayTime(member.inviteExpiresAt)}.`;
  }
  if (member.totpEnabledAt == null) return "Has a password but no authenticator: the next sign-in sets one up.";
  return `Authenticator since ${formatDay(member.totpEnabledAt)}. ${
    member.lastLoginAt == null ? "Never signed in." : `Last signed in ${formatDayGap(now, member.lastLoginAt)}.`
  }`;
}

export default async function StaffPage() {
  // Owner only, here and again in the query and in every action.
  const user = await requireRole("owner");
  const { members, removed, ownerCount, usableOwnerCount, now } = await listStaff();

  const staffCount = members.length - ownerCount;
  const invited = members.filter((member) => member.emailVerifiedAt == null).length;
  const noFactor = members.filter(
    (member) => member.emailVerifiedAt != null && member.totpEnabledAt == null,
  ).length;

  return (
    <>
      <PageHeader
        eyebrow="Admin · staff"
        title="Staff and owners"
        description="Everyone who can sign in to this back office. Owners run the business — prices, refunds, promotions and this page. Staff run the counter."
      />

      <StatGrid columns={4} className="mb-s-5">
        <StatTile
          label="Owners"
          value={String(ownerCount)}
          hint={
            usableOwnerCount < ownerCount
              ? `${ownerCount - usableOwnerCount} not set up yet: they do not count as the shop's owner until they accept.`
              : ownerCount === 1
                ? "One owner. A second one is a spare key."
                : "There is always at least one who can sign in."
          }
          accent
        />
        <StatTile label="Staff" value={String(staffCount)} hint="Counter, bays and storage." />
        <StatTile
          label="Invited"
          value={String(invited)}
          hint={invited === 0 ? "Every invitation has been taken up." : "Waiting for them to choose a password."}
        />
        <StatTile
          label="No authenticator"
          value={String(noFactor)}
          hint={noFactor === 0 ? "Every login has two-step sign-in." : "Asked to enrol one at the next sign-in."}
        />
      </StatGrid>

      <Section
        title="Invite someone"
        description="They get a one-time link to choose a password (it lasts three days), then set up an authenticator app on their phone. New logins start as staff; make them an owner afterwards if they need it."
        className="mt-0"
      >
        <Card padding="s-5">
          <StaffInviteForm action={inviteStaffAction} />
        </Card>
      </Section>

      <Section
        title={`Logins · ${members.length}`}
        description="Changing someone's role or removing their login signs them out everywhere, at once. Every change here is in the audit log."
      >
        {members.length === 0 ? (
          <EmptyState title="Nobody yet">Invite the first member of staff above.</EmptyState>
        ) : (
          <ol className="flex flex-col gap-s-4">
            {members.map((member) => {
              const isSelf = member.id === user.id;
              return (
                <li key={member.id}>
                  <article className="chamfer-14 border border-edge bg-panel p-s-5">
                    <header className="flex flex-wrap items-start justify-between gap-s-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-s-2">
                          <h3 className="font-body normal-case text-body text-chrome">{member.name}</h3>
                          {/* Neutral: Torch is kept for the states that need someone to act. */}
                          <StatusPill label={member.role} tone="neutral" />
                          <MemberStatus member={member} now={now} />
                          {isSelf && <StatusPill label="You" tone="neutral" />}
                        </div>
                        <p className="mt-s-1 font-mono text-[12px] text-steel">{member.email}</p>
                        <p className="mt-s-2 text-small text-steel">{statusLine(member, now)}</p>
                      </div>
                      <dl className="grid shrink-0 grid-cols-3 gap-s-4 text-right">
                        <div>
                          <dt className="font-mono text-mono-label uppercase text-steel">Sessions</dt>
                          <dd className="mt-s-1 font-mono text-mono-spec text-chrome">{member.liveSessions}</dd>
                        </div>
                        <div>
                          <dt className="font-mono text-mono-label uppercase text-steel">Last change</dt>
                          <dd className="mt-s-1 font-mono text-mono-spec text-chrome">
                            {member.lastActionAt == null ? "—" : formatDay(member.lastActionAt)}
                          </dd>
                        </div>
                        <div>
                          <dt className="font-mono text-mono-label uppercase text-steel">Since</dt>
                          <dd className="mt-s-1 font-mono text-mono-spec text-chrome">
                            {formatDay(member.createdAt)}
                          </dd>
                        </div>
                      </dl>
                    </header>

                    <div className="mt-s-4 border-t border-edge pt-s-4">
                      <StaffMemberActions
                        userId={member.id}
                        name={member.name}
                        role={member.role}
                        isSelf={isSelf}
                        enrolled={member.totpEnabledAt != null}
                        verified={member.emailVerifiedAt != null}
                        otherUsableOwners={
                          usableOwnerCount -
                          (member.role === "owner" && member.emailVerifiedAt != null ? 1 : 0)
                        }
                        changeRole={changeStaffRoleAction}
                        resendLink={resendStaffInviteAction}
                        resetTwoFactor={resetStaffTwoFactorAction}
                        remove={deactivateStaffAction}
                      />
                    </div>
                  </article>
                </li>
              );
            })}
          </ol>
        )}
      </Section>

      <Section
        title={`Removed logins · ${removed.length}`}
        description="Logins taken away from people who have left. They cannot sign in; their name stays on every order, note and stock movement they recorded."
      >
        {removed.length === 0 ? (
          <EmptyState title="None">Nobody&rsquo;s access has been removed.</EmptyState>
        ) : (
          <ul className="chamfer-14 flex flex-col border border-edge bg-panel">
            {removed.map((member) => (
              <li
                key={member.id}
                className="flex flex-wrap items-start justify-between gap-s-3 border-t border-edge p-s-4 first:border-t-0"
              >
                <div className="min-w-0">
                  <p className="text-body text-chrome">{member.name}</p>
                  <p className="mt-s-1 font-mono text-[12px] text-steel">
                    {member.email} · removed {member.removedAt == null ? "—" : formatDay(member.removedAt)}
                    {member.lastActionAt != null && ` · last change ${formatDay(member.lastActionAt)}`}
                  </p>
                </div>
                <StaffReinstateForm userId={member.id} action={reinstateStaffAction} />
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Footnote>
        Lost every owner login? Whoever holds the production database credentials runs{" "}
        <code className="font-mono text-chrome">npm run db:create-owner -- --email … --name … --force</code>, which
        prints a one-time password and asks for a new authenticator at first sign-in.
      </Footnote>
    </>
  );
}
