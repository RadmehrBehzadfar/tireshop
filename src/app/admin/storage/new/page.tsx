import { Footnote, PageHeader } from "@/components/admin/Shell";
import { StorageIntakeForm } from "@/components/admin/StorageIntakeForm";
import { Button } from "@/components/ui";
import { storageIntakeOptions } from "@/lib/admin/order-reads";
import { createStorageContract, findIntakeCustomers } from "@/lib/admin/storage-actions";
import { requireRole } from "@/lib/auth/session";
import { SERVICE_REMINDER_WORDING_V1 } from "@/lib/compliance/consent";

/**
 * Counter intake: a set left by a customer who walked in or phoned (P-029).
 * Online checkout is no longer the only way a contract — and a bay tag —
 * comes into existence.
 */
export default async function NewStorageContractPage() {
  // storageIntakeOptions checks the role again; neither check relies on the other.
  await requireRole("owner", "staff");

  const options = await storageIntakeOptions();

  return (
    <>
      <PageHeader
        eyebrow="Storage"
        title="Take in a set"
        description="For a customer at the counter or on the phone. Find them or add them, record the set and its tread, put it on a free shelf. The contract and its bay tag are ready the moment you save."
        actions={
          <Button href="/admin/storage" variant="ghost" size="sm">
            The rack
          </Button>
        }
      />

      <StorageIntakeForm
        action={createStorageContract}
        findCustomers={findIntakeCustomers}
        seasons={options.seasons.map((season) => ({ key: season.key, label: season.label, detail: season.detail }))}
        freeBays={options.freeBays}
        reminderWording={SERVICE_REMINDER_WORDING_V1}
        standardFeeCents={options.standardFeeCents}
        canEditPrice={options.actor.isOwner}
      />

      <Footnote>
        A new customer with an email gets a link to claim the account by choosing a password; swap reminders start once
        they have opened it, so a mistyped address never gets them. Without an email, the account holds a placeholder
        that is never written to — the shop calls them, and the owner can add the address later. The season fee is the
        catalogue&rsquo;s standard storage price; only the owner can write another.
        Two counters cannot put two sets on one shelf: the second save is refused. Everything is written to the audit
        log against your account.
      </Footnote>
    </>
  );
}
