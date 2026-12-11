/**
 * The demo shop's fixed inputs: the shapes of the catalogue JSON in
 * src/db/seed-data/, the inline fallbacks used when a file is missing, and the
 * small hand-written pools (staff, extra customers, vehicles) the seed draws
 * from.
 *
 * Nothing here touches a database or a random number. Every value is a
 * literal, so the demo is reproducible from this file plus seed-data/.
 */

/* ────────────────────────────────────────────────────────────────────────────
   Input shapes. The JSON is hand-authored; these describe what the seed reads.
   ──────────────────────────────────────────────────────────────────────────*/

export type BrandInput = { id?: string; name: string; house?: boolean; blurb?: string | null };

export type TireInput = {
  sku: string;
  brandId: string;
  line?: string | null;
  name: string;
  category: string;
  treadPattern?: string | null;
  width: number;
  aspect: number;
  rim: number;
  loadIndex?: string | null;
  speedRating?: string | null;
  utqgTreadwear?: number | null;
  utqgTraction?: string | null;
  utqgTemperature?: string | null;
  severeSnow?: boolean;
  mudSnow?: boolean;
  runFlat?: boolean;
  warrantyKm?: number | null;
  priceCents: number;
  compareAtCents?: number | null;
  costCents?: number | null;
  stock?: number;
  vehicleTypes?: string[];
  blurb?: string | null;
  features?: string[];
};

export type ServiceInput = {
  sku: string;
  name: string;
  /** ServiceKind: storage | install | labour. Stored as the product's category. */
  kind: string;
  priceCents: number;
  unit?: string;
  blurb?: string | null;
  features?: string[];
};

export type FitmentInput = {
  year: number;
  make: string;
  model: string;
  trim?: string | null;
  sizes?: { width: number; aspect: number; rim: number; position?: string }[];
};

export type UserInput = {
  email: string;
  name: string;
  /** Honoured for customer accounts only. See privileged passwords in ./index.ts. */
  password?: string;
  role?: "customer" | "staff" | "owner";
  accountType?: "retail" | "trade";
  phone?: string | null;
  city?: string | null;
  notes?: string | null;
};

/* ────────────────────────────────────────────────────────────────────────────
   Inline fallbacks. Only used when the catalogue JSON is absent.
   ──────────────────────────────────────────────────────────────────────────*/

export const FALLBACK_BRANDS: BrandInput[] = [
  { id: "torch", name: "Torch", house: true, blurb: "Our own programme. Built to a spec, not to a price." },
  { id: "meridian", name: "Meridian", house: false, blurb: "Quiet touring rubber for people who commute." },
  { id: "kodiak", name: "Kodiak", house: false, blurb: "Light-truck and all-terrain, built for load." },
];

export const FALLBACK_TIRES: TireInput[] = [
  {
    sku: "TRC-W1-2256517",
    brandId: "torch",
    line: "W-1 Winter",
    name: "Torch W-1 Winter",
    category: "winter",
    treadPattern: "winter",
    width: 225,
    aspect: 65,
    rim: 17,
    loadIndex: "102",
    speedRating: "H",
    utqgTreadwear: null,
    utqgTraction: null,
    utqgTemperature: null,
    severeSnow: true,
    mudSnow: true,
    runFlat: false,
    warrantyKm: 80000,
    priceCents: 24995,
    compareAtCents: 27995,
    costCents: 16200,
    stock: 24,
    vehicleTypes: ["passenger", "suv"],
    blurb: "Dense siping and a directional V. It bites on packed snow and stays quiet on bare pavement.",
    features: ["3PMSF severe snow rated", "Directional V tread", "80,000 km tread warranty"],
  },
  {
    sku: "TRC-A3-2256517",
    brandId: "torch",
    line: "A-3 Touring",
    name: "Torch A-3 Touring",
    category: "all-season",
    treadPattern: "touring",
    width: 225,
    aspect: 65,
    rim: 17,
    loadIndex: "102",
    speedRating: "H",
    utqgTreadwear: 620,
    utqgTraction: "A",
    utqgTemperature: "A",
    severeSnow: false,
    mudSnow: true,
    runFlat: false,
    warrantyKm: 100000,
    priceCents: 21495,
    compareAtCents: null,
    costCents: 13800,
    stock: 32,
    vehicleTypes: ["passenger", "suv"],
    blurb: "Five symmetric ribs, tight gaps. The one you fit and forget for four years.",
    features: ["100,000 km tread warranty", "620 A A UTQG", "Low rolling resistance"],
  },
  {
    sku: "KDK-X2-2657017",
    brandId: "kodiak",
    line: "X-2 All-Terrain",
    name: "Kodiak X-2 All-Terrain",
    category: "all-terrain",
    treadPattern: "allterrain",
    width: 265,
    aspect: 70,
    rim: 17,
    loadIndex: "115",
    speedRating: "S",
    utqgTreadwear: 500,
    utqgTraction: "A",
    utqgTemperature: "B",
    severeSnow: true,
    mudSnow: true,
    runFlat: false,
    warrantyKm: 90000,
    priceCents: 31995,
    compareAtCents: 34995,
    costCents: 21400,
    stock: 16,
    vehicleTypes: ["truck", "suv"],
    blurb: "Chunky staggered rows and reinforced shoulder lugs. Gravel, mud, and the 401 on Monday.",
    features: ["Reinforced shoulder lugs", "3PMSF severe snow rated", "Load range E"],
  },
];

export const FALLBACK_SERVICES: ServiceInput[] = [
  {
    sku: "SVC-STORAGE-SEASON",
    name: "Seasonal tire storage",
    kind: "storage",
    priceCents: 8995,
    unit: "per season",
    blurb: "We take the set you are not running, wash it, bag it and rack it. You never carry a tire again.",
    features: ["Washed and bagged on intake", "Tread depth recorded per tire", "Climate-stable racking"],
  },
  {
    sku: "SVC-INSTALL-TIRE",
    name: "Mount and balance",
    kind: "install",
    priceCents: 2500,
    unit: "per tire",
    blurb: "Mounted, road-force balanced, torqued to spec. Usually under an hour for a set.",
    features: ["Road-force balance", "New valve or TPMS service kit", "Torqued to manufacturer spec"],
  },
];

export const FALLBACK_FITMENT: FitmentInput[] = [
  { year: 2019, make: "Honda", model: "CR-V", trim: "EX", sizes: [{ width: 235, aspect: 65, rim: 17, position: "all" }] },
  { year: 2021, make: "Toyota", model: "RAV4", trim: "XLE", sizes: [{ width: 225, aspect: 65, rim: 17, position: "all" }] },
  { year: 2020, make: "Ford", model: "F-150", trim: "XLT", sizes: [{ width: 265, aspect: 70, rim: 17, position: "all" }] },
];

export const FALLBACK_CUSTOMERS: UserInput[] = [
  { email: "priya.raghunathan@example.com", name: "Priya Raghunathan", password: "demo1234", role: "customer", phone: "905-555-0142", city: "Markham" },
  { email: "daniel.okonkwo@example.com", name: "Daniel Okonkwo", password: "demo1234", role: "customer", phone: "416-555-0188", city: "Scarborough" },
  { email: "meiling.chow@example.com", name: "Mei-Ling Chow", password: "demo1234", role: "customer", phone: "905-555-0219", city: "Richmond Hill" },
];

/** Topped up on to whatever customers.json provides, until there are 10. */
export const EXTRA_CUSTOMERS: UserInput[] = [
  { email: "priya.raghunathan@example.com", name: "Priya Raghunathan", phone: "905-555-0142", city: "Markham" },
  { email: "daniel.okonkwo@example.com", name: "Daniel Okonkwo", phone: "416-555-0188", city: "Scarborough" },
  { email: "meiling.chow@example.com", name: "Mei-Ling Chow", phone: "905-555-0219", city: "Richmond Hill" },
  { email: "andrei.kovalenko@example.com", name: "Andrei Kovalenko", phone: "905-555-0267", city: "Vaughan" },
  { email: "sarah.whitfield@example.com", name: "Sarah Whitfield", phone: "905-555-0304", city: "Markham" },
  { email: "hassan.alrashid@example.com", name: "Hassan Al-Rashid", phone: "905-555-0351", city: "Pickering" },
  { email: "jocelyn.tremblay@example.com", name: "Jocelyn Tremblay", phone: "416-555-0398", city: "Toronto" },
  { email: "rajesh.menon@example.com", name: "Rajesh Menon", phone: "905-555-0427", city: "Ajax" },
  { email: "colleen.byrne@example.com", name: "Colleen Byrne", phone: "905-555-0463", city: "Whitby" },
  {
    email: "tomasz@nowickiauto.example.com",
    name: "Tomasz Nowicki",
    phone: "905-555-0510",
    city: "Stouffville",
    accountType: "trade",
    notes: "Nowicki Auto Repair — trade account, net 30, 10% standing discount.",
  },
];

/**
 * Only used to fill a role customers.json does not supply. The catalogue
 * file already carries its own owner and staff accounts, and those win.
 */
export const STAFF: UserInput[] = [
  {
    email: "owner@bandbtire.ca",
    name: "Dave Kertesz",
    role: "owner",
    phone: "905-555-0100",
    city: "Markham",
    notes: "Owner. Opened the shop in 2007.",
  },
  {
    email: "marco@bandbtire.ca",
    name: "Marco Silva",
    role: "staff",
    phone: "905-555-0101",
    city: "Markham",
    notes: "Lead technician. Bays 1 and 2.",
  },
  {
    email: "nadia@bandbtire.ca",
    name: "Nadia Farouk",
    role: "staff",
    phone: "905-555-0102",
    city: "Markham",
    notes: "Front counter, storage scheduling.",
  },
];

/** How many of each role the demo needs before it looks real. */
export const ROLE_TARGETS = { owner: 1, staff: 2, customer: 10 } as const;

export const STREETS = [
  "Bur Oak Ave", "Castlemore Ave", "Highglen Ave", "Rodick Rd", "Denison St",
  "Kennedy Rd", "Woodbine Ave", "Bayview Ave", "Steeles Ave E", "Major Mackenzie Dr",
];

export type VehicleSpec = { year: number; make: string; model: string; trim: string; sizeCode: string };

export const VEHICLE_POOL: VehicleSpec[] = [
  { year: 2019, make: "Honda", model: "CR-V", trim: "EX", sizeCode: "235/65R17" },
  { year: 2021, make: "Toyota", model: "RAV4", trim: "XLE", sizeCode: "225/65R17" },
  { year: 2020, make: "Ford", model: "F-150", trim: "XLT", sizeCode: "265/70R17" },
  { year: 2018, make: "Subaru", model: "Outback", trim: "Touring", sizeCode: "225/65R17" },
  { year: 2022, make: "Mazda", model: "CX-5", trim: "GS", sizeCode: "225/65R17" },
  { year: 2017, make: "Volkswagen", model: "Golf", trim: "Comfortline", sizeCode: "205/55R16" },
  { year: 2023, make: "Hyundai", model: "Tucson", trim: "Preferred", sizeCode: "235/60R18" },
  { year: 2016, make: "Toyota", model: "Corolla", trim: "LE", sizeCode: "205/55R16" },
  { year: 2021, make: "Nissan", model: "Rogue", trim: "SV", sizeCode: "225/65R17" },
  { year: 2019, make: "Chevrolet", model: "Silverado 1500", trim: "LT", sizeCode: "265/70R17" },
  { year: 2020, make: "Kia", model: "Sorento", trim: "EX", sizeCode: "235/65R17" },
  { year: 2015, make: "Honda", model: "Civic", trim: "EX", sizeCode: "205/55R16" },
];

export const NICKNAMES: (string | null)[] = [null, "The wagon", "Daily", "Work truck", "Mom's car", null, "Winter beater", null];
