import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  /* ── The async gate ──────────────────────────────────────────────────────
     Every database call is async. A missed await still compiles, and the
     result is quietly wrong rather than loudly broken: `if (!claimToken())`
     tests a Promise, which is always truthy, so the check it guarded is off.
     These rules need type information, which is why they are scoped here and
     not left to the default set. They are errors, not warnings: this is the
     gate that has to hold before a money path ships. */
  {
    files: ["src/**/*.ts", "src/**/*.tsx"],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/no-misused-promises": [
        "error",
        // An async onClick is idiomatic React; a Promise in a condition is a bug.
        { checksVoidReturn: false, checksConditionals: true, checksSpreads: true },
      ],
      "@typescript-eslint/require-await": "off",
    },
  },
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
