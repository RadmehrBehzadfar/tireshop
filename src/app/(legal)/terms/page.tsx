import type { Metadata } from "next";

import { loadLegalDocument } from "@/lib/compliance/legal";

import { LegalDocumentPage } from "../_components/LegalDocument";

export const metadata: Metadata = {
  title: "Terms of sale",
  description: "How an order works: prices and tax, paying, appointments, cancelling, refunds and returns.",
};

export default function TermsPage() {
  return (
    <LegalDocumentPage
      document={loadLegalDocument("terms")}
      lede="How an order works, from reserving tires online to paying at the counter: prices and tax, appointments, cancelling, refunds and returns."
    />
  );
}
