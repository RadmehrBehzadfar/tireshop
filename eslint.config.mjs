import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Approved design reference bundle, kept verbatim for lookup. Not source.
    "designPrototype/**",
    // Vendored verbatim from the design bundle — reformatting it would break
    // the "reuse directly, do not reimplement" contract in its README.
    "src/lib/tire/tire-model.js",
    "src/lib/tire/three-d-stage.js",
  ]),
]);

export default eslintConfig;
