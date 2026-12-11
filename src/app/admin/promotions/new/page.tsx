import { notFound } from "next/navigation";

import { PromotionEditor } from "@/components/admin/PromotionEditor";
import { PromotionSimulator } from "@/components/admin/PromotionSimulator";
import { Footnote, PageHeader, Section } from "@/components/admin/Shell";
import { Button } from "@/components/ui";
import { savePromotion, searchCatalogueProducts, simulateCart } from "@/lib/admin/actions";
import { draftToValues } from "@/lib/admin/promotion-form";
import { getPromotionEditor } from "@/lib/admin/queries";
import type { SimulatorCatalogue } from "@/lib/admin/types";
import { requireRole } from "@/lib/auth/session";

/**
 * A blank promotion.
 *
 * Same editor as the edit page, seeded from `emptyDraft()` rather than a
 * stored row — there is one form for this, not a "create" one and an "edit"
 * one that drift apart. `savePromotion` redirects to the new promotion's page
 * once it has an id, so the create flow ends where the edit flow lives.
 *
 * Owner only, checked here and again inside `getPromotionEditor` and again
 * inside `savePromotion`. A staff member who types this URL is redirected
 * before a query runs.
 */
export default async function NewPromotionPage() {
  await requireRole("owner");

  const data = await getPromotionEditor(null);
  if (data == null) notFound();

  return (
    <>
      <PageHeader
        eyebrow="Promotions"
        title="New promotion"
        description="Pick the mechanic, point it at the products it should touch, set the window. The panel on the right says what you have built in plain English as you type, and lists the exact rules that will be written."
        actions={
          <Button href="/admin/promotions" variant="ghost" size="sm">
            Back to promotions
          </Button>
        }
      />

      <PromotionEditor
        action={savePromotion}
        search={searchCatalogueProducts}
        promotionId={null}
        initialValues={draftToValues(data.draft)}
        lookup={data.lookup}
        catalogue={data.catalogue}
      />

      <Section
        title="Price a basket through the real engine"
        description="This runs the same pricing code the checkout runs — same lines, same storefront prices, same audience rules, same HST, and the recycling fee left for the counter exactly as online orders leave it. It prices against the promotions that are live right now; the one above is not among them until you save it."
        className="mt-s-6"
      >
        <PromotionSimulator
          action={simulateCart}
          search={searchCatalogueProducts}
          catalogue={data.catalogue}
          initialLines={starterBasket(data.catalogue)}
          title="Price a basket"
        />
      </Section>

      <Footnote>
        Nothing is written until you press Create. Money is entered in dollars and stored as
        whole cents; percentages are stored as basis points, so 15% is 1500 and never 0.1499999.
      </Footnote>
    </>
  );
}

/**
 * A believable basket to open the simulator on: a set of four tires and the
 * mount-and-balance that goes with them. Derived from the catalogue rather
 * than hard-coded, so it survives a reseed.
 */
function starterBasket(catalogue: SimulatorCatalogue): { sku: string; qty: number }[] {
  const tires = catalogue.products.filter((product) => product.kind === "tire");
  const tire = tires.find((product) => product.category === "winter") ?? tires[0];
  const service =
    catalogue.products.find(
      (product) => product.kind === "service" && product.category === "install",
    ) ?? catalogue.products.find((product) => product.kind === "service");

  const lines: { sku: string; qty: number }[] = [];
  if (tire != null) lines.push({ sku: tire.sku, qty: 4 });
  if (service != null) lines.push({ sku: service.sku, qty: 4 });
  return lines.length > 0 ? lines : [{ sku: "", qty: 4 }];
}
