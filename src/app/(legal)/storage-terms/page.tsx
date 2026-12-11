import type { Metadata } from "next";

import { loadLegalDocument } from "@/lib/compliance/legal";

import { LegalDocumentPage } from "../_components/LegalDocument";

export const metadata: Metadata = {
  title: "Storage terms",
  description: "The terms the shop stores your off-season tires under: care, liability, renewal and collection.",
};

export default function StorageTermsPage() {
  return (
    <LegalDocumentPage
      document={loadLegalDocument("storage-terms")}
      lede="The terms we hold your off-season set under: how it is looked after, what we are responsible for, renewal, and what happens to a set nobody collects."
    />
  );
}
