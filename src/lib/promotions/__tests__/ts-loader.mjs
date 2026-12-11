/**
 * Kept so existing tests' `import "./ts-loader.mjs"` keeps working. The loader
 * itself now lives in scripts/lib/register-ts.mjs, shared with the database
 * scripts, so there is one resolver for the `@/` alias rather than two.
 */
/* Tests only: the shell's settings (NODE_ENV=production, APP_ENV, a real
   EMAIL_PROVIDER...) must not leak into them. See src/test/isolate-env.mjs. */
import "../../../test/isolate-env.mjs";
import "../../../../scripts/lib/register-ts.mjs";
