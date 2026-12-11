/**
 * Kept so `import ".../admin/__tests__/setup.mjs"` keeps working.
 *
 * This file used to map next/headers to a stub that THREW, so no admin action
 * or guard could ever be driven from a test. The shared harness setup
 * (src/test/setup.mjs) replaces it: cookies() and headers() are real per
 * request, and runAs() (src/test/session.mjs) signs a fixture user in, so the
 * admin and owner guards run exactly as in production.
 */
import "../../../test/setup.mjs";
