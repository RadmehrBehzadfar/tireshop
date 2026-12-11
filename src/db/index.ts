/**
 * The database entry point. Import from "@/db", not from "./client" or
 * "./schema" directly, so there is one place to change if the driver moves.
 *
 *   import { db, schema } from "@/db";
 *   import { eq } from "drizzle-orm";
 *
 *   const tires = await db.select().from(schema.products)
 *     .where(eq(schema.products.kind, "tire"));
 *
 * A client component that needs an enum list must import "@/db/enums" instead:
 * that module has no imports, whereas this one opens a database connection.
 */

export { db, databaseMode, isDatabaseReady, closeDatabase } from "./client";
export type { Db, Tx, DatabaseMode } from "./client";
export { rows, firstRow, affected } from "./rows";

export * as schema from "./schema";

// Table objects are re-exported flat, because most call sites want `products`
// rather than `schema.products`. Enum lists and helpers come through the
// schema's own re-export of ./enums.
export {
  brands,
  products,
  fitmentVehicles,
  fitmentSizes,
  users,
  sessions,
  addresses,
  vehicles,
  carts,
  cartLines,
  orders,
  orderLines,
  orderDiscounts,
  storageContracts,
  appointments,
  promotions,
  promotionRules,
  coupons,
  promotionRedemptions,
  inventoryMovements,
  auditLog,
  authTokens,
  chatConversations,
  chatMessages,
  kaissaSyncRuns,
  kaissaListings,
  payments,
  kaissaOrders,
  emailOutbox,
  refunds,
  consentEvents,
  rateLimits,
  jobRuns,
  appointmentReferenceSeq,
  storageReferenceSeq,
} from "./schema";

export * from "./enums";

export type {
  Brand,
  NewBrand,
  Product,
  NewProduct,
  FitmentVehicle,
  FitmentSize,
  User,
  NewUser,
  Session,
  Address,
  Vehicle,
  Cart,
  CartLine,
  Order,
  NewOrder,
  OrderLine,
  OrderDiscount,
  StorageContract,
  Appointment,
  Promotion,
  PromotionRule,
  Coupon,
  PromotionRedemption,
  InventoryMovement,
  AuditLogRow,
  AuthTokenRow,
  RefundRow,
  ConsentEventRow,
  RateLimitRow,
  JobRunRow,
  ChatConversationRow,
  NewChatConversation,
  ChatMessageRow,
  NewChatMessage,
  KaissaSyncRun,
  NewKaissaSyncRun,
  KaissaListing,
  NewKaissaListing,
  Payment,
  NewPayment,
  KaissaOrderRow,
  NewKaissaOrderRow,
  EmailOutboxRow,
  NewEmailOutboxRow,
} from "./schema";
