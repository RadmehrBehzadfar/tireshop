/**
 * The test harness, in one import.
 *
 *   import "../../../test/setup.mjs";            // FIRST: loader and Next stubs
 *   import { setupTestDatabase, createUser, runAs, outcome } from "../../../test/index.mjs";
 *
 *   setupTestDatabase();
 *   const { someAction } = await import("@/lib/...");
 *
 * setup.mjs stays a separate, first import on purpose: static imports are all
 * resolved before any module body runs, so the hooks it registers must exist
 * before the `await import()` of anything under "@/".
 *
 *   ./db.mjs          createTestDatabase · resetTestDatabase · closeTestDatabase ·
 *                     setupTestDatabase (alias useTestDatabase) · snapshotTables · tableCounts ·
 *                     assertNoTransactionMisuse
 *   ./fixtures.mjs    createUser · seedProduct · seedCart · seedOrder · seedPayment ·
 *                     seedPromotion · seedCoupon · seedStorageContract ·
 *                     seedAppointment · seedVehicle · seedAddress · seedBrand ·
 *                     rowsOf · rowOf
 *   ./session.mjs     signInAs · runAs · newBrowser
 *   ./next-stubs.mjs  outcome · RedirectError · HttpFallbackError · cookieJar ·
 *                     revalidated · flushAfter · withRequest · outsideRequest ·
 *                     resetRequestState
 *   ./env.mjs         withEnv · withFrozenTime
 */

export * from "./db.mjs";
export * from "./fixtures.mjs";
export * from "./session.mjs";
export * from "./env.mjs";
export {
  cookieJar,
  currentRequest,
  defaultTestBrowser,
  flushAfter,
  HttpFallbackError,
  outcome,
  outsideRequest,
  RedirectError,
  redirectOf,
  resetRequestState,
  revalidated,
  TestBrowser,
  TestRequest,
  withRequest,
} from "./next-stubs.mjs";
