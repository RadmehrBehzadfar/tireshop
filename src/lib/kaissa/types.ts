/**
 * Kaissa storefront API — wire types, API version 1.x.
 *
 * Copied from docs/KAISSA_STOREFRONT_INTEGRATION.md section 4, which was
 * checked against Kaissa's source. Where Kaissa's own STOREFRONT_API.md
 * disagrees, the integration doc (and therefore this file) is right.
 *
 * Types only, so it is safe to `import type` from anywhere. Everything that
 * talks to Kaissa lives beside it and is server-only.
 *
 * Kaissa returns money as JSON numbers in CAD dollars. Never store or add them
 * as floats: convert with `centsFromKaissa()` in ./money the moment they arrive.
 */

export type Envelope = {
  success: true;
  requestId: string;
  api_version: string;
  deprecated_after: string | null;
};

/** Codes Kaissa returns, plus the client's own for failures with no Kaissa body. */
export type KaissaErrorCode =
  | "AUTH_002"
  | "RATE_001"
  | "NF_ROUTE"
  | "NF_SKU"
  | "NF_ORDER"
  | "VAL_LIMIT"
  | "VAL_CURSOR"
  | "VAL_UPDATED_SINCE"
  | "VAL_SKU"
  | "VAL_SKUS"
  | "VAL_SKUS_MAX"
  | "VAL_JSON"
  | "VAL_SIZE"
  | "VAL_EXTERNAL_ORDER_ID"
  | "VAL_ORDER_LINES"
  | "VAL_ORDER_UNFULFILLABLE"
  | "VAL_CHANNEL_INACTIVE"
  | "SRV_CONFIG"
  | "SRV_001"
  // Client-side: no usable response from Kaissa.
  | "NETWORK"
  | "NOT_CONFIGURED"
  | "API_MAJOR_MISMATCH"
  | "UNKNOWN";

export type KaissaErrorBody = {
  success: false;
  error: {
    class: string;
    code: string;
    message: string;
    userMessage: string;
    requestId: string;
    timestamp: string;
    details?: Record<string, unknown>;
  };
};

export type ProductAttributes = {
  tire_size?: string;
  season?: string;
  load_index?: string;
  speed_rating?: string;
  tire_class?: string;
  rim_diameter?: number | string;
  model?: string;
};

export type Product = {
  id: string;
  /** Website SKU. Order against this. Skip the product if it is null. */
  sku: string | null;
  /** The shop's internal code. Display only — never order against it. */
  custom_sku: string | null;
  name: string;
  brand: string | null;
  category: string | null;
  subcategory: string | null;
  /** CAD dollars, before tax. The web price if set, otherwise the till price. */
  price: number | null;
  currency: "CAD";
  /** Only these keys are ever returned. */
  attributes: ProductAttributes;
  /** e.g. "225/65R17" */
  tire_size: string | null;
  /** Values seen: winter, all_season, all_weather, summer. */
  season: string | null;
  load_index: string | null;
  speed_rating: string | null;
  /** "each" when not set. */
  unit_of_measure: string;
  /** False for a service such as mount-and-balance. */
  stocked: boolean;
  /** Public URL, no signing needed. May be null — use a placeholder. */
  image_url: string | null;
  /** Units Kaissa may promise. Null when stocked is false. */
  available: number | null;
  /** Describes the shelf. Always true when stocked is false. */
  in_stock: boolean;
  /** The shop can order it in from the distributor. */
  backorderable: boolean;
  /** Whether POST /orders will accept it. This alone drives Add to cart. */
  orderable: boolean;
  updated_at: string;
};

export type CatalogPage = Envelope & {
  channel: string;
  data: Product[];
  page: { limit: number; count: number; has_more: boolean; next_cursor: string | null };
};

export type CatalogOne = Envelope & { channel: string; product: Product };

export type AvailabilityRow =
  | {
      sku: string;
      known: true;
      product_id: string;
      /** Published web price only. Null means keep the catalogue price. */
      price: number | null;
      stocked: boolean;
      available: number | null;
      in_stock: boolean;
      backorderable: boolean;
      orderable: boolean;
    }
  | {
      sku: string;
      /** No active listing on this channel. */
      known: false;
      product_id: null;
      stocked: null;
      available: 0;
      in_stock: false;
      backorderable: false;
      orderable: false;
    };

export type Availability = Envelope & {
  channel: string;
  data: AvailabilityRow[];
  unknown_skus: string[];
};

export type OrderStatus = "received" | "accepted" | "fulfilled" | "cancelled" | "returned";

export type OrderLine = {
  channel_sku: string;
  description: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  product_catalog_id: string | null;
};

export type Order = {
  id: string;
  external_order_id: string;
  /** "OC-" + channel code + "-" + first 24 chars of external_order_id */
  order_number: string;
  status: OrderStatus;
  currency: string;
  subtotal: number;
  shipping_total: number;
  tax_total: number;
  grand_total: number;
  channel_reported_total: number | null;
  customer_name: string | null;
  customer_email: string | null;
  placed_at: string;
  accepted_at: string | null;
  fulfilled_at: string | null;
  cancelled_at: string | null;
  returned_at: string | null;
  created_at: string;
  updated_at: string;
  online_order_lines: OrderLine[];
};

/**
 * Replaying POST /orders with a key that lacks orders:read returns only these
 * fields and no exceptions. All four scopes are required for this integration,
 * but the code must not assume the rest is there.
 */
export type OrderSummary = Pick<Order, "id" | "external_order_id" | "order_number" | "status">;

export type OrderException = {
  /** Includes oversell, price_mismatch, total_mismatch. Handle unknown kinds. */
  kind: string;
  /** "error" or "warning". */
  severity: string;
  detail: string;
  context: Record<string, unknown>;
  status: string;
  created_at: string;
};

export type CreateOrderLine = {
  sku: string;
  quantity: number;
  /** Always sent, equal to what the customer saw. Omitted, Kaissa uses the web price or 0. */
  unit_price: number;
  /** 300 characters maximum; staff see it. */
  description?: string;
};

export type CreateOrderRequest = {
  /** Created once per checkout, saved before the first call, reused on every retry. At most 24 chars. */
  external_order_id: string;
  /** ISO 8601. An unparseable value silently becomes "now". */
  placed_at?: string;
  /** Kaissa stores only name and email. first_name, last_name and phone are dropped. */
  customer?: { name?: string; email?: string };
  lines: CreateOrderLine[];
  /** Negative or non-numeric silently becomes 0 — validate before sending. */
  shipping_total?: number;
  /** Negative or non-numeric silently becomes 0 — validate before sending. */
  tax_total?: number;
  /** The website's grand total. Kaissa compares it with its own. */
  channel_total?: number;
};

export type OrderResponse = Envelope & {
  channel: string;
  idempotent_replay: boolean;
  order: Order | OrderSummary;
  exceptions: OrderException[];
};

export type OrderLookup = Envelope & {
  channel: string;
  order: Order;
  exceptions: OrderException[];
};

export type Health = Envelope & { ok: true };

/** details.lines on 422 VAL_ORDER_UNFULFILLABLE */
export type UnfulfillableLine = {
  sku: string;
  reason: "unknown_sku" | "insufficient_stock";
  requested?: number;
  available?: number;
};

/** details.lines on 400 VAL_ORDER_LINES */
export type MalformedLine = {
  index: number;
  sku?: string;
  reason: string;
};

/** Hard limits from section 3. */
export const KAISSA_LIMITS = {
  catalogPageMax: 100,
  availabilitySkusMax: 200,
  orderLinesMax: 100,
  /** Kaissa accepts 120, but order_number keeps only the first 24 characters. */
  externalOrderIdMax: 24,
  customerNameMax: 200,
  customerEmailMax: 320,
  lineDescriptionMax: 300,
} as const;
