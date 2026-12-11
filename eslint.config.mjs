// eslint.config.mjs
// Flat ESLint config for translate.
// Rationale: encode architectural layering boundaries introduced in Round 2 refactor
// (storage repositories only, no type-escape outside storage, no concrete infra node
// imports in presentation route files) plus sensible rules for plain web ES modules.
// See docs/architecture-audit-round2.md.

import js from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

export default tseslint.config(
  {
    ignores: [
      "node_modules/**",
      "dist/**",
      "tmp/**",
      "tmp_run/**",
      "tmp_verify/**",
      "tmp_verify*/**",
      "data/**",
      ".agent-teams/**",
      ".orchestrator/**",
      "old/**",
      "work/**",
      "ecosystem.config.*",
      "scripts/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  // NOTE: no parserOptions.project — every rule enabled below is syntactic
  // (non-type-aware), and `project` made tests/** fail to parse at all
  // (tsconfig.test.json inherits the base tsconfig's tests exclude, so test
  // files were "not found in any provided project"). Type checking stays with
  // the tsc scripts in `npm run lint` (tsconfig.json + tsconfig.test.json).
  {
    files: ["src/**/*.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": "off",
      "no-empty": "off",
      "no-control-regex": "off",
      "no-useless-escape": "off",
      "no-undef": "off",
      "no-useless-assignment": "off",
      "prefer-const": "off",
    },
  },
  {
    files: ["tests/**/*.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": "off",
      "no-empty": "off",
      "no-control-regex": "off",
      "no-useless-escape": "off",
      "no-undef": "off",
      "no-useless-assignment": "off",
      "prefer-const": "off",
      "@typescript-eslint/ban-ts-comment": "off",
    },
  },
  // Rule B (warn, non-daemon src + tests): `as unknown` / `as unknown as` type
  // escapes only allowed in the storage layer.
  // Why warn: legacy call sites outside storage still use casts; migrate to typed helpers.
  // Promote to "error" once all non-storage casts are removed.
  // Daemon files get Rule B too, but from the combined daemon block below —
  // in flat config a later block's `no-restricted-syntax` REPLACES an earlier
  // block's for the same files, so splitting A and B into separate blocks for
  // daemon files silently dropped Rule A (verified via --print-config on
  // ws-push.ts/server.ts: only B's selector survived). Keep ONE selector list
  // per file set.
  {
    files: ["src/**/*.ts", "tests/**/*.ts"],
    ignores: ["src/infrastructure/storage/**", "src/runtime/daemon/**"],
    rules: {
      "no-restricted-syntax": [
        "warn",
        {
          selector: "TSAsExpression[typeAnnotation.type='TSUnknownKeyword']",
          message:
            "`as unknown` (and `as unknown as`) type escapes are restricted to src/infrastructure/storage/**; model boundary types explicitly instead.",
        },
      ],
    },
  },
  // Rules A+B+C (warn): ALL daemon presentation files (src/runtime/daemon/*.ts —
  // routes, server bootstrap, auth, static-web, ws-push, cleanup-jobs,
  // task-runtime, http-helpers, …), in a single combined block:
  //   A: no direct storage.db.prepare in daemon code; use repositories.
  //   B: no `as unknown` escapes outside the storage layer (see above).
  //   C: no concrete infrastructure node imports (static via
  //      no-restricted-imports, dynamic import() via the ImportExpression selector).
  // Why warn (captain decision, t21): the repository migration (t18) is still in
  // progress — daemon code still contains direct prepares and glossary/ledger
  // lazy-import concrete nodes — so error-level would block every build until
  // the migration finishes. Coverage completeness is the point of this repair.
  // Promotion path: A → error once daemon storage.db.prepare count reaches 0
  // (all daemon modules route through src/infrastructure/storage/repositories);
  // B → error once non-storage `as unknown` casts are removed; C → error once
  // daemon node creation goes entirely through the registry/factory. Re-check
  // counts at each promotion and tighten file scopes if a rule reaches zero.
  {
    files: ["src/runtime/daemon/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "warn",
        {
          // Rule A
          selector:
            "CallExpression[callee.type='MemberExpression'][callee.property.name='prepare'][callee.object.type='MemberExpression'][callee.object.property.name='db']",
          message:
            "Do not call storage.db.prepare in daemon files; use a storage repository (src/infrastructure/storage/repositories).",
        },
        {
          // Rule B
          selector: "TSAsExpression[typeAnnotation.type='TSUnknownKeyword']",
          message:
            "`as unknown` (and `as unknown as`) type escapes are restricted to src/infrastructure/storage/**; model boundary types explicitly instead.",
        },
        {
          // Rule C (dynamic import() of a concrete node implementation)
          selector:
            "ImportExpression[source.type='Literal'][source.value=/infrastructure\\/nodes\\/(free|paid|local)\\//]",
          message:
            "Daemon presentation files must depend on the node registry/factory, not concrete infrastructure node implementations (dynamic import).",
        },
      ],
      // Rule C (static imports)
      "no-restricted-imports": [
        "warn",
        {
          patterns: [
            {
              group: ["**/infrastructure/nodes/free/**", "**/infrastructure/nodes/paid/**", "**/infrastructure/nodes/local/**"],
              message:
                "Daemon presentation files must depend on the node registry/factory, not concrete infrastructure node implementations.",
            },
          ],
        },
      ],
    },
  },
  // web/** plain JS ES modules: sensible browser globals + warn on unused vars.
  {
    files: ["web/**/*.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: { ...globals.browser },
    },
    rules: {
      "no-undef": "error",
      "no-unused-vars": "warn",
      // tseslint's recommended config enables its own no-unused-vars (error)
      // for JS files too; without this the same unused var is reported twice,
      // once as a build-breaking error. The core rule above is the single
      // warn-level source for web/**.
      "@typescript-eslint/no-unused-vars": "off",
      "no-empty": "off",
    },
  },
);
