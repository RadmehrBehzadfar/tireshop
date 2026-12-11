/**
 * Kept so an `import "./checkout-setup.mjs"` keeps working. What it used to
 * do — map next/headers, next/cache and next/navigation to stubs with one
 * global cookie jar — is now src/test/setup.mjs, whose stubs give every
 * request its own cookies (src/test/next-stubs.mjs). Import that instead.
 */
import "../../../test/setup.mjs";
