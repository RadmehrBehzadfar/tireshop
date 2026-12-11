/**
 * The one place the shop's own particulars are written down. Header, footer,
 * checkout copy, the confirmation page, emails and the error pages all read
 * from here, so a change of phone number is a single setting.
 *
 * ── WHERE THE VALUES COME FROM ──────────────────────────────────────────────
 * The environment, as NEXT_PUBLIC_SHOP_* variables. They are public on
 * purpose: this is the address on the shop's sign, and the error pages — which
 * are client components — need the phone number too. Next inlines each
 * `process.env.NEXT_PUBLIC_…` reference at BUILD time, which is why every one
 * below is written out literally (a computed name would not be inlined), and
 * why changing one needs a redeploy, not just a restart.
 *
 * The privacy officer (NEXT_PUBLIC_SHOP_PRIVACY_OFFICER, _PRIVACY_EMAIL) has
 * no development value: PIPEDA wants a person accountable, and nobody can be
 * named on the owner's behalf.
 *
 * With a variable unset, the value below it is used. Those are DEVELOPMENT
 * values: the phone is in the reserved fictional 555-01xx block and the domain
 * is a placeholder for the new name's, which the shop has not registered yet. shopParticularsProblems()
 * names every one still in use, and production refuses to boot while any is
 * (src/lib/platform/boot.ts). The Consumer Protection Act (O.Reg 17/05 s.32)
 * and CASL both require real supplier contact details, so this is not
 * cosmetic.
 * ────────────────────────────────────────────────────────────────────────────
 */

/** A trimmed value, or null when unset or blank. */
function setting(value: string | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed === "" ? null : trimmed;
}

/* Written out one by one: see "WHERE THE VALUES COME FROM" above. */
const CONFIGURED = {
  legalName: setting(process.env.NEXT_PUBLIC_SHOP_LEGAL_NAME),
  operatingName: setting(process.env.NEXT_PUBLIC_SHOP_OPERATING_NAME),
  street: setting(process.env.NEXT_PUBLIC_SHOP_STREET),
  city: setting(process.env.NEXT_PUBLIC_SHOP_CITY),
  postalCode: setting(process.env.NEXT_PUBLIC_SHOP_POSTAL_CODE),
  phone: setting(process.env.NEXT_PUBLIC_SHOP_PHONE),
  email: setting(process.env.NEXT_PUBLIC_SHOP_EMAIL),
  hstNumber: setting(process.env.NEXT_PUBLIC_SHOP_HST_NUMBER),
  serviceArea: setting(process.env.NEXT_PUBLIC_SHOP_SERVICE_AREA),
  privacyOfficer: setting(process.env.NEXT_PUBLIC_SHOP_PRIVACY_OFFICER),
  privacyEmail: setting(process.env.NEXT_PUBLIC_SHOP_PRIVACY_EMAIL),
} as const;

/** The development values. Every one of these is refused in production except the service area. */
const DEVELOPMENT = {
  legalName: "BandB",
  street: "1180 Rodick Road, Unit 4",
  city: "Markham",
  postalCode: "L3R 8E1",
  /** Reserved fictional 555-01xx block, matching the seeded customer numbers. */
  phone: "905-555-0100",
  email: "shop@bandbtire.ca",
  serviceArea: "Markham, Richmond Hill, Scarborough, North York, Vaughan and the rest of the GTA",
} as const;

/** "905-555-0100" -> "tel:+19055550100". North American numbers only, which is all the shop has. */
function telHref(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  const national = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  return `tel:+1${national}`;
}

const phone = CONFIGURED.phone ?? DEVELOPMENT.phone;
const legalName = CONFIGURED.legalName ?? DEVELOPMENT.legalName;

export const SHOP = {
  /** The registered name the customer contracts with. Printed on receipts and emails. */
  legalName,
  /** The name on the sign, where it differs from the legal name. Defaults to the legal name. */
  operatingName: CONFIGURED.operatingName ?? legalName,
  established: 2007,
  positioning: "Order online. We install. We store. We swap every season.",
  street: CONFIGURED.street ?? DEVELOPMENT.street,
  city: CONFIGURED.city ?? DEVELOPMENT.city,
  province: "ON",
  postalCode: CONFIGURED.postalCode ?? DEVELOPMENT.postalCode,
  phone,
  phoneHref: telHref(phone),
  email: CONFIGURED.email ?? DEVELOPMENT.email,
  /** GST/HST registration number (BN + RT account), e.g. "123456789 RT0001". Null until supplied. */
  hstNumber: CONFIGURED.hstNumber,
  serviceArea: CONFIGURED.serviceArea ?? DEVELOPMENT.serviceArea,
  /**
   * The person accountable for personal information (PIPEDA principle 4.1):
   * a name or a title, e.g. "Jane Doe, Owner". Null until supplied; the boot
   * check refuses production without it.
   */
  privacyOfficer: CONFIGURED.privacyOfficer,
  /** Where privacy questions and access requests go. Falls back to the shop's address. */
  privacyEmail: CONFIGURED.privacyEmail ?? CONFIGURED.email ?? DEVELOPMENT.email,
} as const;

/** Written out rather than derived: the Saturday close is not a rule, it is a fact. */
export const HOURS: readonly { days: string; open: string }[] = [
  { days: "Mon–Fri", open: "07:30 – 18:00" },
  { days: "Saturday", open: "08:00 – 16:00" },
  { days: "Sunday", open: "Closed" },
];

export const ADDRESS_LINES = [
  SHOP.street,
  `${SHOP.city}, ${SHOP.province} ${SHOP.postalCode}`,
] as const;

/**
 * Who is asking, in one line, for the words beside a consent checkbox: CASL
 * wants the person seeking consent identified, with a way to reach them, at
 * the moment it is sought. The same text as CONSENT_IDENTITY in
 * src/lib/compliance/consent.ts (which is server-only, so the forms cannot
 * import it); a test holds the two together.
 */
export const SHOP_IDENTITY_LINE = `${SHOP.legalName}, ${ADDRESS_LINES.join(", ")}. ${SHOP.email} · ${SHOP.phone}.`;

/* ────────────────────────────────────────────────────────── the boot check ── */

/** The reserved fictional exchange: 555-0100 to 555-0199 never ring. */
const FICTIONAL_PHONE = /555[\s.-]*01\d\d$/;
/** The domain of the name being retired. Nothing customer-facing may point at it. */
const RETIRED_DOMAIN = /fahrenheittire\.ca/i;
/** Nine-digit business number, RT program, four-digit account: 123456789 RT0001. */
const HST_NUMBER = /^\d{9}\s?RT\s?\d{4}$/i;

type Particulars = {
  legalName: string | null;
  street: string | null;
  city: string | null;
  postalCode: string | null;
  phone: string | null;
  email: string | null;
  hstNumber: string | null;
  privacyOfficer?: string | null;
  privacyEmail?: string | null;
};

/**
 * Every particular that is still a development value or a placeholder, as a
 * sentence an operator can act on. Empty means the shop can be identified to a
 * customer as the law requires.
 *
 * `configured` defaults to what this build was given; tests pass their own.
 * `fallbackHst` is the server-only SHOP_HST_NUMBER the email templates read —
 * either spelling satisfies the check.
 */
export function shopParticularsProblems(
  configured: Particulars = CONFIGURED,
  fallbackHst: string | null = null,
): string[] {
  const problems: string[] = [];
  const unset: [keyof Particulars, string][] = [
    ["legalName", "NEXT_PUBLIC_SHOP_LEGAL_NAME"],
    ["street", "NEXT_PUBLIC_SHOP_STREET"],
    ["city", "NEXT_PUBLIC_SHOP_CITY"],
    ["postalCode", "NEXT_PUBLIC_SHOP_POSTAL_CODE"],
    ["phone", "NEXT_PUBLIC_SHOP_PHONE"],
    ["email", "NEXT_PUBLIC_SHOP_EMAIL"],
  ];
  const missing = unset.filter(([key]) => !configured[key]).map(([, name]) => name);
  if (missing.length > 0) {
    problems.push(
      `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not set, so the site shows the development ` +
        "placeholder instead of the shop's real particulars. These are build-time settings: set them, then redeploy.",
    );
  }
  if (configured.phone && FICTIONAL_PHONE.test(configured.phone)) {
    problems.push("NEXT_PUBLIC_SHOP_PHONE is a fictional 555-01xx number. Customers would be given a number that cannot ring.");
  }
  if (configured.phone && configured.phone.replace(/\D/g, "").replace(/^1/, "").length !== 10) {
    problems.push("NEXT_PUBLIC_SHOP_PHONE is not a ten-digit North American number, e.g. 905-555-1234.");
  }
  for (const [key, name] of [
    ["email", "NEXT_PUBLIC_SHOP_EMAIL"],
    ["legalName", "NEXT_PUBLIC_SHOP_LEGAL_NAME"],
  ] as const) {
    const value = configured[key];
    if (value && RETIRED_DOMAIN.test(value)) {
      problems.push(`${name} still uses fahrenheittire.ca, the domain of the retired business name.`);
    }
  }
  if (configured.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(configured.email)) {
    problems.push("NEXT_PUBLIC_SHOP_EMAIL is not an email address.");
  }
  /* PIPEDA principle 4.1: an accountable person, and a way to reach them,
     named in the privacy policy. Both are asked for explicitly: the shop's
     general inbox is not a decision anybody made. */
  const privacy = [
    ["privacyOfficer", "NEXT_PUBLIC_SHOP_PRIVACY_OFFICER"],
    ["privacyEmail", "NEXT_PUBLIC_SHOP_PRIVACY_EMAIL"],
  ] as const;
  const privacyMissing = privacy.filter(([key]) => !configured[key]).map(([, name]) => name);
  if (privacyMissing.length > 0) {
    problems.push(
      `${privacyMissing.join(" and ")} ${privacyMissing.length === 1 ? "is" : "are"} not set. The privacy policy must name ` +
        "the person accountable for customers' personal information (a name or a title) and an email for privacy requests.",
    );
  }
  if (configured.privacyEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(configured.privacyEmail)) {
    problems.push("NEXT_PUBLIC_SHOP_PRIVACY_EMAIL is not an email address.");
  } else if (configured.privacyEmail && RETIRED_DOMAIN.test(configured.privacyEmail)) {
    problems.push("NEXT_PUBLIC_SHOP_PRIVACY_EMAIL still uses fahrenheittire.ca, the domain of the retired business name.");
  }
  const hst = configured.hstNumber ?? fallbackHst;
  if (!hst) {
    problems.push(
      "NEXT_PUBLIC_SHOP_HST_NUMBER is not set. Receipts and order confirmations must carry the GST/HST registration number.",
    );
  } else if (!HST_NUMBER.test(hst.trim())) {
    problems.push('The HST registration number is not in the form "123456789 RT0001".');
  }
  return problems;
}
