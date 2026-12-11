import type { Metadata } from "next";

import { loadLegalDocument } from "@/lib/compliance/legal";

import { LegalDocumentPage } from "../_components/LegalDocument";

export const metadata: Metadata = {
  title: "Privacy policy",
  description: "What personal information the shop keeps, why, who processes it, how long it is kept and how to see or remove it.",
};

export default function PrivacyPage() {
  return (
    <LegalDocumentPage
      document={loadLegalDocument("privacy")}
      lede="What we keep about you, why we keep it, who else handles it for us, and how to see it, correct it or have it removed."
    />
  );
}
