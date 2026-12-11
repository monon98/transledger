# Architecture Audit — Round 4 (re-verification of Round 3 leftovers)

Baseline: `16829bb` (Round 3 refactor) with one subsequent docs-only commit
`e279358` ("docs: consolidate duplicate documentation into archive").
`git diff --name-only 16829bb e279358` touches **only** `README.md` + 48 files
under `docs/` (49 files, +1868/−1687); the non-docs diff is **0 files**.
Every code/config number below is therefore identical at `16829bb` and at
current `HEAD e279358`; only the docs census differs (54 → 31 files under
`docs/`). Tracked files: 182 at HEAD (205 at `16829bb`).

Method (re-runnable, read-only): `git ls-files --eol`, `git ls-tree/show` blob
counts, regex censuses over tracked `.ts` files, and the baseline command runs
in §0. No production code was changed for this audit.

## 0. Baseline on `e279358` (= `16829bb` for code)

| Check | Command | Result |
|---|---|---|
| tsc main | `npx tsc -p tsconfig.json --noEmit` | exit 0 |
| tsc test | `npx tsc -p tsconfig.test.json --noEmit` | exit 0 |
| tsc web | `npx tsc -p tsconfig.web.json --noEmit` | exit 0 (vacuous for web src — see §1) |
| ESLint | `npx eslint .` (JSON: 132 files) | **0 errors, 0 warnings** — but see §4.4: the noisy rules are `off` |
| vitest | `npx vitest run` | **26 files / 214 tests passed** |
| Vite build | `npx vite build --config web/vite.config.ts` | exit 0, 18 modules, `dist-web/assets/index-*.js` 66.44 kB; one warning: `/web/styles.css doesn't exist at build time, it will remain unchanged to be resolved at runtime` (publicDir copy) |

`package.json` `lint` = `eslint .` + all three `tsc -p … --noEmit`;
`build` = `tsc -p tsconfig.json && vite build`. CI (`.github/workflows/ci.yml`)
runs `pnpm lint`, `pnpm test`, `pnpm build` on Node 20.

## 1. Web `@ts-nocheck` + `tsconfig.web` strictness (Round 3 leftover)

### 1.1 `@ts-nocheck` census — 16 of 16 web source files, plus 1 test harness

Every `.ts` file under `web/src/` carries exactly one `// @ts-nocheck`
(first lines). No file under `web/src/` is type-checked today.
`web/vite.config.ts` has none (it is ordinary Node-side config).

| File | Lines | File | Lines |
|---|---|---|---|
| `web/src/main.ts` | 759 | `web/src/pages/artifacts.ts` | 52 |
| `web/src/state.ts` | 22 | `web/src/pages/audit.ts` | 8 |
| `web/src/ui.ts` | 49 | `web/src/pages/glossary.ts` | 137 |
| `web/src/utils.ts` | 118 | `web/src/pages/logs.ts` | 31 |
| `web/src/api.ts` | 35 | `web/src/pages/nodes.ts` | 39 |
| `web/src/auth.ts` | 31 | `web/src/pages/proxy.ts` | 133 |
| `web/src/globals.d.ts` | 18 | `web/src/pages/retranslate.ts` | 98 |
|  |  | `web/src/pages/review.ts` | 140 |
|  |  | `web/src/pages/tasks.ts` | 153 |

Total web/src: **1,038 lines** under `@ts-nocheck` (984 excluding
`globals.d.ts`). One more tracked `@ts-nocheck`: `tests/unit/web/runtime-smoke.test.ts`
(167 lines, DOM-stub harness, 16 `as any`).

Why removal is not a sed job — `web/src/globals.d.ts` is itself
`@ts-nocheck` and declares 14 browser globals as `any`
(`document, window, location, localStorage, fetch, FileReader, WebSocket,
confirm, alert, URL, setTimeout, clearTimeout, setInterval, clearInterval`;
15 `any` tokens incl. the comment). Web sources reference DOM APIs 184 times
(`document.`/`window.`/`localStorage`/`addEventListener` …) and would fail
en masse with the current lib set even after deleting the comments.

### 1.2 `tsconfig.web.json` strict flags — state

Current `tsconfig.web.json`: `strict:false`, `noImplicitAny:false`,
`noImplicitThis:false`, `strictNullChecks:false`, `lib:["ES2022"]` (no DOM),
`moduleResolution:"bundler"`, `noEmit:true`, `skipLibCheck:true`,
include = `web/src/**/*.ts` + `web/vite.config.ts`.

Contrast `tsconfig.json` (daemon): `strict:true`,
`noUncheckedIndexedAccess:true`, `exactOptionalPropertyTypes:true`,
`lib:["ES2022"]`. So the web project differs in three stacked ways:
(1) strict family off, (2) indexed-access/optional exactness off,
(3) **no DOM lib at all** — replaced by the `any` stubs in `globals.d.ts`.

### 1.3 Recommended removal sequence (for Round 4 execution)

1. Add `"DOM", "DOM.Iterable"` to `lib` in `tsconfig.web.json`; delete
   `globals.d.ts` (or shrink it to only genuinely missing declarations).
   Keep `strict:false` for this step — expect a first error wave concentrated
   in `main.ts` (759 lines) and `pages/tasks.ts`.
2. Remove `@ts-nocheck` file-by-file, smallest first: `pages/audit.ts` (8),
   `state.ts` (22), `auth.ts`/`logs.ts` (31), `api.ts` (35), `pages/nodes.ts`
   (39), `ui.ts` (49), `pages/artifacts.ts` (52), `pages/retranslate.ts` (98),
   `utils.ts` (118), `pages/proxy.ts` (133), `pages/glossary.ts` (137),
   `pages/review.ts` (140), `pages/tasks.ts` (153), `main.ts` (759) last.
   Gate each step with `tsc -p tsconfig.web.json`.
3. Then tighten in order: `strictNullChecks:true` → `noImplicitAny:true` →
   `strict:true` → `noUncheckedIndexedAccess:true` (last; indexed DOM lookups
   are the long tail). `exactOptionalPropertyTypes` only if cheap.
4. Fix `tests/unit/web/runtime-smoke.test.ts` last (its stub `any`s are
   deliberate; typing it is optional and lowest value).

Risk: `main.ts` holds most inline `onclick`/`location` logic (see
`web/index.html:269` module entry); expect several hours of null-guard edits
there. Do not flip `strict:true` in the same commit as the first nocheck
removals — keep steps bisectable.

## 2. EOL / lone-LF census (recomputed)

Authoritative source: `git ls-files --eol` on the working tree (blob LF is
*normal* here: `.gitattributes` `*.ts/*.js/*.mjs/*.json/*.md eol=crlf`
normalizes blobs to LF and checks out CRLF — do not "renormalize" blobs).

HEAD totals (182 tracked): `i/lf w/crlf` 131 · `i/crlf w/crlf` 34 ·
`i/lf w/lf` **16** · `i/mixed w/mixed` **1**.

### 2.1 Working-tree pure-LF files (16) — grouped by enforcement gap

| Group | Files |
|---|---|
| Named in task (code) | `scripts/verify-nodes.ts` (18 LF), `vitest.config.ts` (10 LF) |
| Named in task (docs, still LF) | `docs/architecture/20-performance.md` (29), `docs/architecture/21-duckdb.md` (16), `docs/design/23-translation-failure-proxy-subscription.md` (396), `docs/implementation/13-test-cases.md` (68), `docs/product/09-multi-task-isolation.md` (14) |
| Mixed (1) | `docs/design/18-proxy-pool.md` (121 CRLF + 4 lone LF) |
| Other `eol=crlf`-attributed but LF in tree | `config/profiles/default.json` (7), `tsconfig.test.json` (7) |
| No attribute, LF (recommend explicit `eol=lf` or leave) | `.dockerignore`, `.gitignore`, `.github/workflows/ci.yml`, `docker-compose.yml`, `ecosystem.config.cjs`, `pnpm-lock.yaml` (3014), `pnpm-workspace.yaml` |

Note on the "31 docs" premise: at `16829bb` there were 54 files under
`docs/`; `e279358` deleted 23 and rewrote the survivors (CRLF on rewrite).
Of the **31 docs files remaining at HEAD**, only the 5 above are pure-LF and
1 is mixed — the other 25 are already `w/crlf`. The Round 4 docs job is
therefore 6 files, not 31.

### 2.2 Web files named in task

| File | `--eol` | Attribute | ESLint `linebreak-style` |
|---|---|---|---|
| `web/src/**/*.ts` (16) | `i/lf w/crlf` | `*.ts eol=crlf` | covered (`web/src/**/*.ts`) |
| `web/vite.config.ts` | `i/lf w/crlf` | `*.ts eol=crlf` | **not covered** (outside `web/src/**`) |
| `web/index.html` | `i/crlf w/crlf` | **none** | not covered (not linted) |
| `web/styles/styles.css` | `i/crlf w/crlf` | **none** | not covered (not linted) |

Current CRLF in `index.html`/`styles.css` is committed-state luck
(`i/crlf`), not policy: nothing prevents an LF rewrite. Also stale comment
in `eslint.config.mjs` (~line 65) still says web is "intentionally excluded
until t7" although the block already includes `web/src/**/*.ts`.

### 2.3 Enforcement gaps & fix options

- ESLint `linebreak-style:["error","windows"]` covers only
  `src/**`, `tests/**`, `web/src/**`. `scripts/**` is in ESLint `ignores`
  entirely; `vitest.config.ts` (root) and `web/vite.config.ts` fall outside
  every `files` glob. All three are `*.ts eol=crlf` in `.gitattributes`, so
  a fresh checkout converts them — the LF state is local drift, invisible
  to `git status` (index LF = tree LF after normalization).
- Fix (one small commit): convert the 6 docs + `scripts/verify-nodes.ts` +
  `vitest.config.ts` + `tsconfig.test.json` + `config/profiles/default.json`
  to CRLF in the tree; extend the `linebreak-style` block to
  `web/vite.config.ts`, `vitest.config.ts`, `scripts/**/*.ts` (remove
  `scripts/**` from ignores or add a dedicated block); add
  `*.html text eol=crlf` and `*.css text eol=crlf` to `.gitattributes`.
  Leave lockfile/CI/Docker LF files alone (explicit `eol=lf` if desired);
  forcing CRLF there buys nothing and churns diffs.

## 3. `classify.ts` / domain leftovers

`src/domain/` has 7 files. Importer census (src + tests):

| File | Lines | Src importers | Test importers | Verdict |
|---|---|---|---|---|
| `term/cluster.ts` | 376 | `application/term/term-normalizer.ts` | 2 | live |
| `term/normalize.ts` | 163 | `term-normalizer.ts` | 1 | live |
| `text/special.ts` | 97 | `presentation/http/routes.ts`, `application/queue/queue-service.ts` | 2 (incl. classify test) | live |
| `translation/api-schemas.ts` | 258 | 13 files (nodes, storage, proxy, run-translation, task-import) | — | live (but misplaced: DB-row + upstream-response Zod schemas in `domain/`) |
| `translation/node-port.ts` | 17 | 14 files (factory, registry, all nodes, verifier, run-translation) | — | live |
| `translation/classify.ts` | 25 | **0** | 1 (`tests/unit/translation/classify.test.ts`) | **test-only dead** |
| `translation/entry.ts` | 53 | 0 direct (only `classify.ts` imports its `EntryKind` type) | 0 | **quasi-dead** |

Detail on the two dead files:

- `classify.ts` exports only `classifyEntry(text): EntryKind`. Its sole
  importer is its own unit test. Production no-translation handling already
  goes through `domain/text/special.ts:isNoTranslationText` (used by
  `queue-service.ts`/`routes.ts`), which `classifyEntry`'s "number" branch
  merely wraps. (Unrelated namesakes are live and must not be confused:
  `application/translation/failure-classifier.ts:classifyTranslationFailure`,
  used by `run-translation.ts`; `candidate-extractor.ts:classifyKind`.)
- `entry.ts` defines `EntryKind` (9 variants:
  `normal|placeholder|code|short|long|adult|abnormal|term|number`) plus
  `Entry`, `TranslationResult`, `GlossaryTerm` — the last three have zero
  importers anywhere. A *different, incompatible* `EntryKind`
  (`plain|adult|code|keep`) is defined in `application/scheduler/types.ts:12`
  and is the one the scheduler actually uses.

Recommendation (Round 4): delete `classify.ts` + `classify.test.ts` +
`entry.ts` in one commit (or, if the team wants the classification, wire
`classifyEntry` into the import pipeline first and keep the test — do not
keep the test-only state). Optional, separate: move `api-schemas.ts` to
`infrastructure/storage/schemas.ts` (it is persistence/upstream contract,
not domain) — 13 importer updates, pure churn, defer unless touching anyway.
No other dead domain files remain (the 5 Round-2 dead files are already gone).

## 4. Schema / cast / SQL census refresh

### 4.1 Fastify route schemas — 66 routes, 50 schemed, 16 intentionally schemaless

Route registrations (`app.get/post/…`) under `src/presentation/http/`:
**66 total**; `schema:` present on the registration line for **50**.
`schema:` occurrences by file: proxy-routes 11, tasks-routes 11, ops-routes 9,
glossary-routes 8, ledger-routes 5, task-import-routes 3, nodes-routes 2,
auth 1 = 50.

The 16 schemaless routes all take **no** body/query/params input and are
intentionally schemaless, not gaps:

- No-input GETs: `GET /nodes`, `GET /audit`, `GET /audit/export`,
  `GET /settings/artifacts`, `GET /settings/entry-concurrency`,
  `GET /settings/logs`, `GET /proxy`, `GET /proxy/settings`,
  `GET /health` (server-app.ts:56)
- No-input POSTs (action-only): `POST /logs/refresh`, `POST /proxy/health`,
  `POST /proxy/pick`
- Static/WS: `GET /ui`, `GET /app`, `GET /web/*` (static-web.ts:11-13),
  `GET /ws` (routes.ts:110, websocket upgrade)

`GET /web/*` reads `req.params['*']` — the one schemaless route with a
param; it sanitizes `..` and confines to `dist-web/` manually (§5).
Optional hardening: add a params schema there; low value.

Zod boundary parsing (`*.parse(`/`.safeParse(`) in `src/`: **46 sites in
23 files** — run-translation.ts 16, proxy-fetch/task-import-service 3 each,
migrations/ledger/checkpoint/bing-node 2 each, 15 files × 1. Schemas live in
`domain/translation/api-schemas.ts` (row + upstream response shapes).

### 4.2 Type-escape casts

- `as unknown as` — **2 real sites**, both documented choke points:
  `src/infrastructure/storage/statement-cache.ts:29` (`.all() as unknown as T[]`)
  and `:33` (`.get() as unknown as T | undefined`). (A 3rd textual hit at
  :27 is the explanatory comment; `eslint.config.mjs` mentions are rule
  messages.) This matches the Rule B design: escapes confined to storage.
  Note `cachedAll/cachedGet/cachedPrepare` are used from 17 src files
  (132 call-site lines incl. repositories) — the *generic* escapes
  concentrate correctly, but callers still choose row shapes by hand.
- `as any` in `src/`: **1 site** — `presentation/http/routes/auth.ts:47`
  `(app as any).__tokenCleanup = tokenCleanup`.
- `: any` annotations are densest in tests and in three server files
  (`server-app.ts` 7, `static-web.ts` 5, `auth.ts` 5; run-translation 5) —
  mostly Fastify `req:any/reply:any` handler params. `app.use`-style
  official-typed casts (`as Env`, `as Record<string,unknown>`, response
  schema casts in node adapters) are the remaining `as` population
  (~100 ` as ` lines in src, dominated by import aliases and `as const`).

### 4.3 `prepare` / `SELECT *` (daemon src vs tests)

`.prepare(` — **src 89** (run-translation.ts 46, task-import-service.ts 14,
migrations.ts 8, node-service.ts 5, queue.ts 5, proxy-fetch.ts 3,
storage/ledger.ts 3, checkpoint.ts 2, statement-cache.ts 1,
audit-service.ts 1, cli/run.ts 1); tests 82 (task-import.test.ts 70,
storage.test.ts 12); web/scripts 0.

`SELECT *` — regex hits in src = 10, of which **real SQLite sites = 7**:
`storage/ledger.ts:50,64`, `proxy/proxy-fetch.ts:76`,
`application/node/node-service.ts:60,65`, `application/audit/audit-service.ts:44,45`.
The other 3 hits are not SQLite: header comments in
`repositories/nodes.ts:2`/`tasks.ts:2` ("explicit column list, replaces
SELECT *") and a DuckDB view string in `audit/duckdb-export.ts:25`.
Tests add 2 (`storage.test.ts` proxy tables). The 7 real sites are all
small/stable tables read through Zod row schemas — acceptable, but
`ledger.ts` (hot path) is the one worth listing columns for.

### 4.4 ESLint warnings — 0, with caveats

`eslint .` reports **0 errors / 0 warnings** across 132 files. That is
partly by construction: for `src/**`+`web/src/**` and `tests/**`, the config
turns **off** `@typescript-eslint/no-explicit-any`, `no-unused-vars`,
`ban-ts-comment`, `no-empty`, `no-control-regex`, `no-useless-escape`,
`no-undef`, `no-useless-assignment`, `prefer-const`. Rule A/B architecture
guards (layering + `as unknown` confinement) are the enforced subset.
Round 4 option: re-enable `no-unused-vars` and `no-explicit-any` as
*warnings* for `src/**` only, and count the fallout before promoting.

## 5. G1 — frontend build smoke gap: options

Current coverage of the built frontend:

- `pnpm build` (CI + Dockerfile) runs `vite build` — so a *build failure*
  is caught in CI. `dist-web/index.html` + `dist-web/assets/index-*.js`
  (66.44 kB) + `styles.css` (publicDir copy) are produced.
- `tests/unit/web/runtime-smoke.test.ts` loads the **source** modules
  (`web/src/state`, `web/src/main`) under a hand-rolled DOM stub — it never
  touches `dist-web/`. It is also `@ts-nocheck`.
- `src/presentation/http/static-web.ts` serves `dist-web/index.html` at
  `/ui` & `/app` and assets under `/web/*` with plain `readFile`; **no test
  references `dist-web` at all** (only static-web.ts, vite.config, Dockerfile,
  eslint ignores mention it).

Gap: nothing asserts the built bundle exists, is referenced by the served
HTML, or boots. A broken `base:'/web/'`, `publicDir`, or entry path (e.g.
`web/index.html:269` `<script type="module" src="/src/main.ts">`,
`:7` `/web/styles.css`) would pass lint+tests and fail only in a browser.
The vite warning "/web/styles.css doesn't exist at build time" shows the
styles link is resolved only at runtime — exactly the class of thing a
smoke test should pin.

Options:

| # | Option | Cost | Catches |
|---|---|---|---|
| A (recommended) | Vitest integration test: run `vite build` to a temp `outDir` (or reuse `pnpm build` output in CI), then Fastify `inject` `GET /ui`, the hashed asset path parsed from the built HTML, and `GET /web/styles.css`; assert 200 + content-type + asset filename present in HTML | ~1 test file, no new deps, +~1 s build in one test (mark slow/serial) | missing bundle, wrong base/publicDir, static-web regressions |
| B | Post-build node script (`scripts/smoke-web.mjs`) asserting `dist-web/index.html` exists, references an existing `assets/*.js`, and `styles.css` was copied; wire into `package.json` `build` or CI after `pnpm build` | smallest; not a test — CI-only signal unless run locally | packaging mistakes only, not serving |
| C | Playwright/headless browser against the daemon + built UI | new devDep + browser download in CI; heaviest | real boot/DOM errors; also the only option that exercises `main.ts` rendering |

Recommendation: **A now, B as its cheap pre-check inside A, C deferred**
until web typing is strict (§1) — a browser smoke over `any`-typed code
has poor signal-to-maintenance ratio today. Note A must not depend on a
pre-existing `dist-web/` from a previous local build (stale-artifact false
passes); build into `os.tmpdir()` via `--outDir` override or assert mtime.

## 6. Prioritized Round 4 execution order + risks

| P | Item | Size | Risk |
|---|---|---|---|
| P0 | §2 EOL: convert 6 docs + `scripts/verify-nodes.ts` + `vitest.config.ts` + `tsconfig.test.json` + `config/profiles/default.json`; extend `linebreak-style` to `web/vite.config.ts`/`vitest.config.ts`/`scripts/**`; add `*.html`/`*.css` to `.gitattributes`; fix stale eslint comment | small, mechanical | Low — tree-only normalization; verify `git status` clean after (index unchanged) |
| P0 | §3 delete dead `classify.ts`+`entry.ts`+`classify.test.ts` (or wire `classifyEntry` into import — pick one, no test-only state) | small | Low — confirm no importer beyond test (census above); update `docs/architecture/module-map.md:46` / traceability F8 wording |
| P1 | §5 G1 smoke option A (+B assertions) | small-medium | Low-medium — temp-outDir build inside vitest; keep out of the fast unit path |
| P1 | §1 web typing step 1–2: DOM lib, drop `globals.d.ts`, remove `@ts-nocheck` smallest→largest (`main.ts` last), `tsc -p tsconfig.web.json` per file | **largest item** | Medium-high — 1,038 lines unchecked; `main.ts` long tail; keep commits per-file-group, no strict flip in same commit |
| P2 | §1 step 3 strict tightening (`strictNullChecks`→`noImplicitAny`→`strict`→`noUncheckedIndexedAccess`); §4.4 re-enable `no-unused-vars`/`no-explicit-any` as src warnings; §4.3 explicit columns in `storage/ledger.ts` SELECTs; optional `GET /web/*` params schema; optional `api-schemas.ts` relocation | medium | Medium — each is independently revertible; do after P1 typing lands |

Cross-cutting risks: (1) CRLF churn — batch EOL conversions into their own
commit so code diffs stay reviewable, and re-run `git ls-files --eol` as the
acceptance check rather than eyeballing diffs; (2) the `e279358` docs
consolidation means Round 3 audit references (`docs/audits/architecture-audit-round3.md`)
now live inside `docs/audits/architecture-audit-archive.md` — update links
when touching docs; (3) `tsconfig.web.json` and `globals.d.ts` changes
interact with `runtime-smoke.test.ts`'s DOM stub — if DOM lib lands first,
the smoke harness's `(globalThis as any)` stubs still compile under
`tsconfig.test.json` (which has no DOM lib either), so sequence §1.3 step 1
with a smoke-test run.

## Appendix — reproduction commands

```bash
git rev-parse HEAD                     # e279358…; code-identical to 16829bb
git diff --name-only 16829bb HEAD -- ':!docs' ':!README.md'   # (empty)
npx tsc -p tsconfig.json --noEmit      # 0
npx tsc -p tsconfig.test.json --noEmit # 0
npx tsc -p tsconfig.web.json --noEmit  # 0 ( nocheck-vacuous for web/src )
npx eslint .                           # 0 errors / 0 warnings (132 files)
npx vitest run                         # 26 files / 214 tests passed
npx vite build --config web/vite.config.ts   # 0, dist-web/assets/index-*.js 66.44 kB
git ls-files --eol                     # 131 i/lf w/crlf · 34 i/crlf w/crlf · 16 w/lf · 1 mixed
grep -rn '@ts-nocheck' web tests --include='*.ts'   # 16 web/src + 1 test
grep -rn 'schema:' src/presentation/http/routes/*.ts src/presentation/http/routes.ts src/presentation/http/server-app.ts src/presentation/http/static-web.ts  # 50
grep -rn 'as unknown as' src --include='*.ts'       # statement-cache.ts:29,33 (+comment :27)
grep -rn 'SELECT \*' src --include='*.ts'           # 7 real SQLite sites (§4.3)
```
