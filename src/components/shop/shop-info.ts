/**
 * The one place the shop's own particulars are written down. Header, footer,
 * checkout copy and the confirmation page all read from here so a change of
 * hours or phone number is a single edit.
 */

export const SHOP = {
  legalName: "Fahrenheit Tire",
  established: 2007,
  positioning: "Order online. We install. We store. We swap every season.",
  street: "1180 Rodick Road, Unit 4",
  city: "Markham",
  province: "ON",
  postalCode: "L3R 8E1",
  /** Reserved fictional 555-01xx block, matching the seeded customer numbers. */
  phone: "905-555-0100",
  phoneHref: "tel:+19055550100",
  email: "shop@fahrenheittire.ca",
  serviceArea: "Markham, Richmond Hill, Scarborough, North York, Vaughan and the rest of the GTA",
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
