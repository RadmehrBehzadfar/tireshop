/**
 * Kept so `import "./setup.mjs"` in the Kaissa tests keeps working. The one
 * harness setup now lives in src/test/setup.mjs: the TypeScript loader, the
 * `server-only` no-op and the Next runtime stubs, for every test alike.
 */
import "../../../test/setup.mjs";
