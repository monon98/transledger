// eslint.config.mjs
// Flat ESLint config for translate.
// Rationale: encode architectural layering boundaries introduced in Round 2 refactor
// (storage repositories only, no type-escape outside storage, no concrete infra node
// imports in presentation route files) plus sensible rules for plain web ES modules.
// See docs/audits/architecture-audit-round2.md.

import js from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

export default tseslint.config(
  {
    ignores: [
      "node_modules/**",
      "dist/**",
      "dist-web/**",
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
    files: ["src/**/*.ts", "web/src/**/*.ts"],
    rules: {
      "@typescript-eslint/ban-ts-comment": "off",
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
  // t13 (Round 4): explicit `any` eradicated from src/** (fresh census 25 sites -> 0:
    // precise types / unknown+boundary parsing / inferred Fastify handler params).
    // Error-level here guards regression. web/src keeps "off" from the combined block
    // above (covered by t5 web typing; tighten separately if desired).
    {
      files: ["src/**/*.ts"],
      rules: {
        "@typescript-eslint/no-explicit-any": "error",
      },
    },
    {
      files: ["web/src/**/*.ts"],
      rules: {
        "@typescript-eslint/no-explicit-any": "error",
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
  // CRLF line endings enforced by ESLint (t15, Round 3): replaces one-off
  // conversion scripts. Covers src/tests TS, root *.mjs, web/src TS, scripts/*.ts,
  // vitest.config.ts, web/vite.config.ts, web/index.html, web/styles/styles.css.
  // Web TS migrated (t5/t7); html/css enforced via .gitattributes eol=crlf + noop
  // parser block below. Keep aligned with .gitattributes.
  {
    files: [
      "src/**/*.ts",
      "tests/**/*.ts",
      "web/src/**/*.ts",
      "scripts/**/*.ts",
      "vitest.config.ts",
      "web/vite.config.ts",
    ],
    rules: {
      "linebreak-style": ["error", "windows"],
    },
  },
  // Rule B (error, non-daemon src + tests): `as unknown` / `as unknown as` type
  // escapes only allowed in the storage layer.
  // Promoted warn->error (t8, Round 3): t3 census reached 0 outside
  // src/infrastructure/storage/** (the only remaining `as unknown` casts are the
  // two documented node:sqlite choke points in storage/statement-cache.ts, which
  // this block ignores). Keep the storage exemption; if a new cast is needed
  // outside storage, model the boundary type instead of reverting severity.
  // Daemon files get Rule B too, but from the combined daemon block below -
  // in flat config a later block's `no-restricted-syntax` REPLACES an earlier
  // block's for the same files, so splitting A and B into separate blocks for
  // daemon files silently dropped Rule A (verified via --print-config on
  // ws-push.ts/server.ts: only B's selector survived). Keep ONE selector list
  // per file set.
  {
    files: ["src/**/*.ts", "tests/**/*.ts"],
    ignores: ["src/infrastructure/storage/**", "src/runtime/daemon/**", "src/presentation/http/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "TSAsExpression[typeAnnotation.type='TSUnknownKeyword']",
          message:
            "`as unknown` (and `as unknown as`) type escapes are restricted to src/infrastructure/storage/**; model boundary types explicitly instead.",
        },
      ],
    },
  },
  // Rules A+B+C (error): ALL daemon presentation files (src/runtime/daemon/*.ts
  // bootstrap/wiring remaining after t12 + src/presentation/http/**/*.ts HTTP
  // layer moved by t12 - routes, server, auth, static-web, ws-push, cleanup-jobs,
  // task-runtime, http-helpers, ...), in a single combined block:
  //   A: no direct storage.db.prepare in daemon code; use repositories.
  //   B: no `as unknown` escapes outside the storage layer (see above).
  //   C: no concrete infrastructure node imports (static via
  //      no-restricted-imports, dynamic import() via the ImportExpression selector).
  // Promoted warn->error (t8, Round 3) after:
  //   A: repository migration (t18) + t12 restructure left 0 storage.db.prepare in daemon scope.
  //   B: t3 boundary-typing closed non-storage `as unknown` casts to 0 (storage
  //      exempt); daemon/http scope is also 0.
  //   C: t2 wired glossary/ledger translate actions through NodeRegistry/factory;
  //      no concrete infrastructure/nodes/{free,paid,local} import remains in scope.
  // Re-check counts before any future scope expansion; if a rule must be relaxed
  // for a specific migration, do it in a narrowly-scoped override with a TODO,
  // not by demoting the whole block.
  {
    files: ["src/runtime/daemon/*.ts", "src/presentation/http/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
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
        "error",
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
  // t7: web JS sources were migrated to TS under web/src; the web/**/*.js
  // glob only matches nothing now, web/src/**/*.ts is covered by the earlier
  // src/web/src blocks. This block is kept for any residual web JS.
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

  // HTML/CSS files: only enforce CRLF line endings (no JS parsing).
  {
    files: ["web/index.html", "web/styles/styles.css"],
    languageOptions: {
      parser: { parseForESLint() { return { ast: { type: "Program", body: [], sourceType: "script", loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } }, range: [0, 0], tokens: [], comments: [] } }; } },
    },
    rules: {
      "linebreak-style": ["error", "windows"],
    },
  },
);
