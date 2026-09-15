/**
 * STAND-IN KAISSA — catalogue fixtures. This is NOT Kaissa.
 *
 * Builds the channel's listings from the website's own demo seed data
 * (src/db/seed-data/tires.json and services.json) so every website SKU in the
 * demo database has a matching listing, plus the edge-case fixtures the
 * acceptance checks in docs/KAISSA_STOREFRONT_INTEGRATION.md section 10 need.
 *
 * Money is integer cents in here. The server converts to dollars only when it
 * writes a response, the way Kaissa returns JSON numbers in CAD.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SEED_DIR = path.resolve(HERE, "..", "..", "src", "db", "seed-data");

/** Channel code. Kaissa's order_number is "OC-" + this + "-" + first 24 chars of external_order_id. */
export const CHANNEL_CODE = "WEB";

/** Every fixture SKU the README documents. Change one here and the README is wrong. */
export const FIXTURES = Object.freeze({
  /** Backorderable tire, none on the shelf: available 0, in_stock false, orderable true. */
  backorderable: "BRL-CF-2356018",
  /** Stocked, not backorderable, none on the shelf: available 0, in_stock false, orderable false. */
  unorderable: "KSL-VEC-2454518",
  /** Stocked, not backorderable, available 2 ("Only 2 left"). */
  onlyTwoLeft: "HLD-KVA-2555520",
  /** Mount-and-balance service: stocked false, available null, in_stock true, orderable true. */
  installService: "SVC-MOUNT-BALANCE",
  /** custom_sku of the product published without a website SKU. Listed with sku null. */
  nullSkuCustomSku: "ACC-VCAP-4",
  /** No web price: catalogue price is the till price ($10 above the demo price), availability price is null. */
  noWebPrice: "TRC-A3-2256517",
  /** Web price below the till price: catalogue shows the web price. Also the one listing with an image_url. */
  webPriceBelowTill: "TRC-W1-2256517",
  /** Its custom_sku is another listing's website SKU (TRC-W1-1856515): proves website SKU matches first. */
  customSkuCollision: "ZTK-SNL-1856515",
  /** Ontario tire stewardship fee. Never listed: 404 NF_SKU, known:false, unknown_sku on orders. */
  fee: "FEE-ON-TIRE-RECYCLE",
});

const BASE_UPDATED_AT = Date.UTC(2026, 8, 1, 12, 0, 0);
const MINUTE = 60_000;

/** Stable UUID-shaped id per product, so ids survive a reset and a restart. */
export function stableUuid(seed) {
  const hex = createHash("sha1").update(`kaissa-mock:${seed}`).digest("hex");
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function readSeed(fileName) {
  return JSON.parse(readFileSync(path.join(SEED_DIR, fileName), "utf8"));
}

const TIRE_SUBCATEGORY = {
  winter: "Winter",
  "all-season": "All-season",
  "all-weather": "All-weather",
  performance: "Summer performance",
  "all-terrain": "All-terrain",
  "highway-lt": "Highway LT",
};

function seasonOf(tire) {
  switch (tire.category) {
    case "winter":
      return "winter";
    case "all-weather":
      return "all_weather";
    case "performance":
      return "summer";
    case "all-terrain":
      return tire.severeSnow ? "all_weather" : "all_season";
    default:
      return "all_season";
  }
}

const SERVICE_SUBCATEGORY = { storage: "Storage", install: "Installation", labour: "Labour" };
const SERVICE_UOM = { "per tire": "each", "per season": "season", "per vehicle": "vehicle" };

function emptyProductFields() {
  return {
    brand: null,
    subcategory: null,
    attributes: {},
    tire_size: null,
    season: null,
    load_index: null,
    speed_rating: null,
    unit_of_measure: "each",
    image_url: null,
    backorderable: false,
    active: true,
    isFee: false,
  };
}

/**
 * A fresh, fully mutable catalogue. A record carries both product fields
 * (name, brand, till price: changing them moves updated_at) and listing fields
 * (web price, active, backorderable, stock: Kaissa's updated_since does not see
 * those, and neither does this stand-in).
 *
 * @param {{ imageOrigin: string }} opts origin the image fixture points at, e.g. http://127.0.0.1:54321
 */
export function buildCatalog({ imageOrigin }) {
  const tires = readSeed("tires.json");
  const services = readSeed("services.json");
  const brands = new Map(readSeed("brands.json").map((b) => [b.id, b.name]));

  const records = [];
  let serial = 0;
  const nextCustomSku = () => `FH-${String(++serial).padStart(5, "0")}`;
  const nextUpdatedAt = () => new Date(BASE_UPDATED_AT + records.length * MINUTE).toISOString();

  for (const tire of tires) {
    const size = `${tire.width}/${tire.aspect}R${tire.rim}`;
    const lightTruck = String(tire.loadIndex).includes("/");
    const season = seasonOf(tire);
    records.push({
      ...emptyProductFields(),
      id: stableUuid(tire.sku),
      sku: tire.sku,
      custom_sku: nextCustomSku(),
      name: `${tire.name} ${lightTruck ? "LT" : ""}${size} ${tire.loadIndex}${tire.speedRating}`,
      brand: brands.get(tire.brandId) ?? null,
      category: "Tires",
      subcategory: TIRE_SUBCATEGORY[tire.category] ?? null,
      tillPriceCents: tire.priceCents,
      webPriceCents: tire.priceCents,
      attributes: {
        tire_size: size,
        season,
        load_index: String(tire.loadIndex),
        speed_rating: tire.speedRating,
        tire_class: lightTruck ? "light_truck" : "passenger",
        rim_diameter: tire.rim,
        model: tire.line,
      },
      tire_size: size,
      season,
      load_index: String(tire.loadIndex),
      speed_rating: tire.speedRating,
      stocked: true,
      onHand: tire.stock,
      updated_at: nextUpdatedAt(),
    });
  }

  for (const service of services) {
    records.push({
      ...emptyProductFields(),
      id: stableUuid(service.sku),
      sku: service.sku,
      custom_sku: nextCustomSku(),
      name: service.name,
      category: "Services",
      subcategory: SERVICE_SUBCATEGORY[service.kind] ?? null,
      tillPriceCents: service.priceCents,
      webPriceCents: service.priceCents,
      unit_of_measure: SERVICE_UOM[service.unit] ?? "each",
      stocked: false,
      onHand: null,
      updated_at: nextUpdatedAt(),
    });
  }

  records.push({
    ...emptyProductFields(),
    id: stableUuid("accessory:valve-caps"),
    sku: null,
    custom_sku: FIXTURES.nullSkuCustomSku,
    name: "Valve cap set, black, 4 pack",
    category: "Accessories",
    tillPriceCents: 995,
    webPriceCents: 995,
    unit_of_measure: "pack",
    stocked: true,
    onHand: 25,
    updated_at: nextUpdatedAt(),
  });

  records.push({
    ...emptyProductFields(),
    id: stableUuid(FIXTURES.fee),
    sku: FIXTURES.fee,
    custom_sku: "ON-TSF",
    name: "Ontario tire stewardship fee",
    category: "Fees",
    tillPriceCents: 585,
    webPriceCents: 585,
    stocked: false,
    onHand: null,
    isFee: true,
    updated_at: nextUpdatedAt(),
  });

  const bySku = new Map(records.filter((r) => r.sku).map((r) => [r.sku, r]));
  const fixture = (sku) => {
    const record = bySku.get(sku);
    if (!record) throw new Error(`Stand-in Kaissa: fixture SKU ${sku} is missing from the seed data.`);
    return record;
  };

  Object.assign(fixture(FIXTURES.backorderable), { onHand: 0, backorderable: true });
  Object.assign(fixture(FIXTURES.unorderable), { onHand: 0, backorderable: false });
  Object.assign(fixture(FIXTURES.onlyTwoLeft), { onHand: 2, backorderable: false });

  const noWeb = fixture(FIXTURES.noWebPrice);
  noWeb.webPriceCents = null;
  noWeb.tillPriceCents += 1000;

  const belowTill = fixture(FIXTURES.webPriceBelowTill);
  belowTill.tillPriceCents += 2000;
  belowTill.image_url = `${imageOrigin}/storage/v1/object/public/product-images/${encodeURIComponent(belowTill.sku)}.png`;

  fixture(FIXTURES.customSkuCollision).custom_sku = "TRC-W1-1856515";

  return records;
}
