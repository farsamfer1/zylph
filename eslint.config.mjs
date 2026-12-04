import { defineConfig, globalIgnores } from "eslint/config";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

/**
 * Zylph lint config (flat config, ESLint 9/10).
 *
 * The dependency-boundary rules are the point of this file, not the style rules.
 * They encode the process boundaries:
 *
 *   renderer  -> shared only (+ window.zylph at runtime); never electron/node/main/preload
 *   main      -> shared + main internals; never React/DOM/renderer
 *   preload   -> shared + electron only
 *   shared    -> nothing app-specific (no electron, no node:*, no React, no app dirs)
 *
 * Every boundary is an `error`. A warning would let a violation land in CI unnoticed.
 * They are also checked by a deliberate violation in the task report (eslint --stdin).
 */

/** Node builtins that only main/preload/workers/configs may import. */
const NODE_BUILTINS = [
  "node:*",
  "assert",
  "assert/*",
  "buffer",
  "child_process",
  "cluster",
  "crypto",
  "dgram",
  "dns",
  "events",
  "fs",
  "fs/*",
  "http",
  "http2",
  "https",
  "module",
  "net",
  "os",
  "path",
  "path/*",
  "perf_hooks",
  "process",
  "querystring",
  "readline",
  "stream",
  "stream/*",
  "timers",
  "tls",
  "url",
  "util",
  "v8",
  "vm",
  "worker_threads",
  "zlib",
];

/** React packages main/preload/shared must never import. */
const REACT = ["react", "react/*", "react-dom", "react-dom/*"];

/** Directories outside the app graph; nothing in src/** may import them. */
const NON_APP = ["design/**", "spike/**", "test/**", "scripts/**", "artifacts/**"];

/** Electron is allowed in exactly two places: preload (its only job) and main. */
const APP_DIRS = ["**/main/**", "**/preload/**", "**/renderer/**"];

/** DOM globals that only renderer code may touch. */
const DOM_GLOBALS = [
  "window",
  "document",
  "localStorage",
  "sessionStorage",
  "navigator",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "HTMLElement",
  "Element",
  "NodeList",
  "CustomEvent",
  "alert",
  "confirm",
  "prompt",
];

/** Node globals that renderer code must never see (contextIsolation is the real wall). */
const NODE_GLOBALS = ["process", "require", "module", "exports", "__dirname", "__filename", "Buffer", "global"];

export default defineConfig(
  globalIgnores([
    "node_modules/**",
    "out/**",
    "dist/**",
    "release/**",
    "artifacts/**",
    "coverage/**",
    ".tsbuild/**",
    "test-results/**",
    "playwright-report/**",
    // Local design material and prototypes: never imported, never packaged.
    "design/**",
    "spike/**",
  ]),

  // ---------- TypeScript + TSX (the app) ------------------------------------
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx,mts,cts}"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
    },
    rules: {
      // Keep the shared types/contracts honest: `any` erases the IPC boundary.
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" },
      ],
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "inline-type-imports", disallowTypeAnnotations: false },
      ],
      "no-console": "off",
    },
  },
  {
    files: ["**/*.tsx"],
    languageOptions: {
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
  },

  // ---------- renderer: shared only, no electron/node/main ------------------
  {
    files: ["src/renderer/**/*.{ts,tsx}"],
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "electron",
              message: "renderer must not import Electron — go through window.zylph.",
            },
          ],
          patterns: [
            {
              // npm packages (react, zustand, virtual) are fine; app internals outside
              // shared/ + renderer/ are what the boundary forbids.
              group: ["electron/*", ...NODE_BUILTINS, "**/main/**", "**/preload/**", ...NON_APP],
              message:
                "renderer may only import src/shared/** and its own subtree; Electron, Node builtins, main/ and preload/ are forbidden (§3).",
            },
          ],
        },
      ],
      "no-restricted-globals": [
        "error",
        ...NODE_GLOBALS.map((name) => ({
          name,
          message: "renderer runs with contextIsolation and no Node integration (§2); use window.zylph.",
        })),
      ],
    },
  },

  // ---------- main process (and its workers): no React, no DOM --------------
  {
    files: ["src/main/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [...REACT, "**/renderer/**", "**/preload/**", ...NON_APP, "**/*.css", "**/*.scss"],
              message: "main/workers may only import shared/ + main internals; never React, renderer/ or preload/ (§3).",
            },
          ],
        },
      ],
      "no-restricted-globals": [
        "error",
        ...DOM_GLOBALS.map((name) => ({
          name,
          message: "main process has no DOM; this is renderer-only API (§3).",
        })),
      ],
    },
  },

  // ---------- preload: shared + electron only -------------------------------
  {
    files: ["src/preload/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [...NODE_BUILTINS, ...REACT, ...APP_DIRS, "**/*.css", "**/*.scss"],
              message: "preload imports electron + shared only so sandboxed preloading stays valid (§3, §9).",
            },
          ],
        },
      ],
      "no-restricted-globals": [
        "error",
        ...DOM_GLOBALS.map((name) => ({
          name,
          message: "preload has no DOM; it only exposes window.zylph.",
        })),
      ],
    },
  },

  // ---------- shared: pure, no electron/node/React/app imports --------------
  {
    files: ["src/shared/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["electron", "electron/*", ...NODE_BUILTINS, ...REACT, ...APP_DIRS, ...NON_APP],
              message:
                "src/shared/** is pure types/constants/helpers: no Electron, no Node I/O, no React, no app-internal imports (§3).",
            },
          ],
        },
      ],
      "no-restricted-globals": [
        "error",
        ...[...DOM_GLOBALS, ...NODE_GLOBALS].map((name) => ({
          name,
          message: "src/shared/** must stay environment-agnostic (imported by both main and renderer, §3).",
        })),
      ],
    },
  },

  // ---------- tests and tooling: Node is fine here -------------------------
  {
    files: ["test/**/*.{ts,tsx}", "*.config.{ts,mts,mjs}", "scripts/**/*.mjs"],
    languageOptions: {
      globals: {
        process: "readonly",
        console: "readonly",
        __dirname: "readonly",
        __filename: "readonly",
        Buffer: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        URL: "readonly",
      },
    },
    rules: {
      // Playwright/Vitest helpers legitimately use non-null assertions and conditionals.
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },
);
