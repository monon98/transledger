# Round 3 Architecture Audit — re-verification of Round 2 leftovers vs HEAD a159ba2

- Baseline commit: `a159ba21c13e7c79a9c17ef8fde3be7c49165063` (`a159ba2`)
- Scope of this document: audit only. No production code was changed for Round 3 item (t1); the sole intended change is this file.
- Method: fresh textual census over tracked files (`git ls-files`, 203 tracked files) + ESLint JSON output (`npx eslint . -f json`) + route-registration scan of `src/runtime/daemon/*.ts`. Counts below are reproduced from those runs, not carried over from Round 2.
- Baseline re-verified green at audit time: `npx tsc -p tsconfig.json --noEmit` exit 0; `npx tsc -p tsconfig.test.json --noEmit` exit 0; `npx vitest run` = **25 test files / 206 tests passed**. Matches the Round 2 closing baseline exactly.

## Whole-repo lint at a159ba2 (context for items 1, 2, 6)

`npx eslint .` → **188 warnings, 0 errors**, split exactly:

| Rule / source | Count |
|---|---:|
| Rule B — type escapes (`as unknown` / `as unknown as`) outside `src/infrastructure/storage/**` | 44 (43 in `src` + 1 in tests) |
| Rule C — dynamic `import()` of concrete infrastructure | 27 |
| Rule A — direct `db.prepare` in daemon route files | **0** |
| `no-unused-vars` in `web/**` | 117 |
| **Total** | **188** |

All three custom rules are still configured as `warn` (`eslint.config.mjs`); promotion to `error` is a Round 3 task gated on the counts below reaching zero.

---

## 1. Rule C — dynamic-import violations in glossary/ledger routes: CONFIRMED, 27 sites

| File | Sites | Lines | Shape |
|---|---:|---|---|
| `src/runtime/daemon/glossary-routes.ts` | 19 | 102, 106–114, 177–185 | Two duplicated `adapterMap` constructions (translate-single handler ~L97 and translate-all handler ~L169), each dynamically importing 9 node classes; `google-free` appears twice (L102 + inside the map) |
| `src/runtime/daemon/ledger-routes.ts` | 8 | 74–81 | One `adapterMap` in translate-candidates handler, 8 classes (no LocalLlama) |

Notes for the fix task:

- There are **no static Rule C imports**; every violation is a runtime `import()` of `src/infrastructure/nodes/{free,local}/*.js` from the presentation layer.
- `NodeRegistry` exists at `src/infrastructure/nodes/registry.ts` but is only a collection (`add` / `list` / `enabled` / `get`, 18 lines) — it has **no factory / create-by-id**. Wiring the routes through it therefore requires adding a factory (e.g. `createNodeById(id)` / `buildDefaultRegistry()`) in infrastructure and injecting it, not merely swapping imports. The two duplicated maps in glossary-routes are the main de-duplication win.
- Constructor shapes are heterogeneous (some nodes take config/deps), so the factory must preserve per-class construction used today; verify against each node's constructor before promoting the rule.

## 2. `as unknown as` census: 46 occurrences / 45 lines in `src` (Round 2 closed at 45 *lines*)

The Round 2 figure "45 in src" is a **line** count. Fresh textual census: **46 occurrences on 45 lines** — the difference is `src/application/translation/run-translation.ts:307`, which carries two casts on one line.

### 2a. By file (occurrences)

| File | Count |
|---|---:|
| `src/application/translation/run-translation.ts` | 19 |
| `src/application/task/task-import-service.ts` | 7 |
| `src/infrastructure/proxy/proxy-fetch.ts` | 3 |
| `src/infrastructure/storage/statement-cache.ts` | 2 |
| `src/infrastructure/storage/ledger.ts` | 2 |
| `src/infrastructure/storage/migrations.ts` | 2 |
| `src/application/node/node-service.ts` | 2 |
| `src/application/audit/audit-service.ts` | 1 |
| `src/application/proxy/proxy-pool.ts` | 1 |
| `src/infrastructure/nodes/free/alibaba-node.ts` | 1 |
| `src/infrastructure/nodes/free/lara-node.ts` | 1 |
| `src/infrastructure/nodes/free/lingvanex-node.ts` | 1 |
| `src/infrastructure/nodes/free/mymemory-node.ts` | 1 |
| `src/infrastructure/storage/queue.ts` | 1 |
| `src/presentation/cli/merge.ts` | 1 |
| `src/presentation/cli/run.ts` | 1 |
| **Total** | **46 occurrences / 45 lines** |

Of these, 7 occurrences are inside `src/infrastructure/storage/**` (ledger 2 + migrations 2 + queue 1 + statement-cache 2), where Rule B explicitly permits them. The 39 occurrences outside storage are all flagged by ESLint.

### 2b. Bare `as unknown` (Rule B visible, not part of the 46)

| Site | Form |
|---|---|
| `src/application/task/task-import-service.ts:80` | `as unknown` |
| `src/infrastructure/nodes/free/bing-node.ts:74` | `as unknown` |
| `src/infrastructure/nodes/free/google-internal-node.ts:41` | `as unknown` |
| `src/infrastructure/nodes/free/google-node.ts:26` | `as unknown` |
| `src/application/task/task-import-service.ts:81` (×2) | `as unknown[]` — **not** matched by the Rule B selector (`TSUnknownKeyword` does not fire inside `TSArrayType`) |
| `src/infrastructure/nodes/free/google-internal-node.ts:46` | `as unknown[]` — same selector blind spot |

Total `as unknown` tokens in `src` = 46 + 4 + 3 = **53**. ESLint Rule B sees 43 in `src` (39 `as-as` + 4 bare) + 1 in `tests/integration/daemon/schema-validation.test.ts:47` = 44. The three `as unknown[]` sites are invisible to the current rule and should be fixed (or the selector widened) before Rule B is promoted to error, otherwise promotion silently blesses them.

### 2c. `run-translation.ts` casts (19 of the 39 non-storage `as-as`)

Lines 77, 99, 116, 119, 226, 246, 256, 259, 277, 290, 293, 307 (×2), 322, 334, 337, 399, 407, 417. The dominant shape is `storage.db.prepare(...).get/all(...) as unknown as Row` — i.e. the application service talks to SQLite directly and casts rows, bypassing `src/infrastructure/storage/repositories/*`. Fixing these properly means routing those reads through repositories with typed row mappers (storage layer), which also removes the Rule A smell in the application layer (see §8, finding D-4); a purely cosmetic cast-removal would leave the layering problem intact.

### 2d. `batch[0]!` x10: CONFIRMED, all in one file

`src/application/translation/run-translation.ts` lines **108, 109, 111, 114, 116, 119, 124, 138, 139, 381** — exactly 10 `batch[0]!` non-null assertions. (Other `[0]!` sites exist outside this scope and are not counted here: `src/domain/term/normalize.ts:138` `dp[0]!`, `bing-node.ts:34,36`, plus test files.) With `noUncheckedIndexedAccess` on, each `batch[0]!` is a runtime crash if the batch is empty; the fix task should replace them with an explicit emptiness guard/early-return rather than a different assertion.

## 3. Route validation census: CONFIRMED 28 validated; total is 66 (not 67)

Counting `app.get/post/delete/put/patch(...)` registrations in `src/runtime/daemon/*.ts` (including the template-literal registration loop at `tasks-routes.ts:294`, `app.post(\`/tasks/:id/${action}\`)`):

- **Total registrations: 66** (25 GET + 41 non-GET). The Round 2/task figure of 67 is off by one; no 66th+ registration exists in the daemon sources — the discrepancy is a prior counting artefact. False positives excluded: `.get('google-free')` on a `Map` in glossary-routes.
- **Validated (`schema:` present in the registration options): 28** — unchanged from Round 2.
- **Unvalidated: 38** = 24 GET + 14 non-GET.

Validated by file: auth 1, glossary 5, ledger 3, nodes 2, ops 4, proxy 11, task-import 2. Zero-schema files: `tasks-routes.ts` (0 of 10), `routes.ts` (`/ws`), `server.ts` (`/health`), `static-web.ts` (all 3).

**All 24 GET routes are unvalidated** (params/querystring never schema-checked):
`GET /glossary`, `GET /ledger`, `GET /nodes`, `GET /audit`, `GET /audit/export`, `GET /artifacts`, `GET /artifacts/:id`, `GET /artifacts/:id/download`, `GET /settings/artifacts`, `GET /settings/entry-concurrency`, `GET /settings/logs`, `GET /logs`, `GET /proxy`, `GET /proxy/settings`, `GET /ws`, `GET /health`, `GET /ui`, `GET /app`, `GET /web/*`, `GET /tasks`, `GET /tasks/:id/export`, `GET /tasks/:id/progress`, `GET /tasks/:id/versions`, `GET /tasks/:id/retranslate-entries`.

Unvalidated non-GET (14): `DELETE /glossary/:term`, `POST /glossary/:term/retranslate-affected`, `POST /ledger/:taskId/:idx/translate-candidates`, `DELETE /artifacts/:id`, `POST /logs/refresh`, `POST /proxy/health`, `POST /proxy/pick`, `POST /tasks/:id/terms/extract`, and the `tasks-routes.ts` mutations (`retry-failed`, `retranslate-marked`, `versions/:versionId/select`, `versions/:idx/clear-selection`, `DELETE /tasks/:id`, plus the `/tasks/:id/${action}` loop).

Note for the validation task: for GET routes the missing schema is `params`/`querystring`, not `body` — most handlers currently hand-parse `req.query`/`req.params` with ad-hoc casts (the `import('fastify').FastifyRequest<{...}>` inline generics). Schema completion and those casts should be done together.

## 4. `tsconfig` declaration/sourceMap vs dist consumers: NO consumer exists

- `tsconfig.json`: `declaration: true`, `sourceMap: true`, `outDir: dist`, `rootDir: src`, `strict` + `noUncheckedIndexedAccess` + `exactOptionalPropertyTypes`.
- `dist/` (git-ignored, present on disk) contains 88 `.js` + 88 `.d.ts` + 88 `.js.map`.
- Nothing consumes the declarations: `package.json` has **no `types`, no `exports`, no `bin`**, and `main: dist/index.js` is **stale** — there is no `src/index.ts` and `dist/index.js` does not exist (the real entry is `dist/runtime/daemon/server.js`). The runtime image (`Dockerfile`) copies all of `dist/` including the `.d.ts`/`.map` files.
- Recommendation: `declaration: false` (revisit only if this ever becomes a published library), keep `sourceMap` only if production stack traces are wanted — otherwise `false` too; and either fix `main` to the real entry or delete the field. This is a one-line tsconfig change plus `package.json` cleanup; it should not gate on anything else.

## 5. EOL: 123 LF / 77 CRLF / 3 mixed; no `.gitattributes` — policy decision required

Byte-level census over all 203 tracked text files (blob content):

| Class | Count |
|---|---:|
| LF-only | 123 |
| CRLF-only | 77 |
| Mixed | 3 |
| Binary / empty | 0 |

Mixed files: `docs/11-web-ui.md` (10 lone LF / 35 CRLF), `docs/18-proxy-pool.md` (4 / 121), `tests/results/verification-alibaba.md` (14 / 2).

There is **no `.gitattributes`** (`git check-attr text eol` → `unspecified` for sampled files) and no repo-level `core.autocrlf`/`core.eol` setting, so the current split is purely historical: older `src` files are CRLF (e.g. `run-translation.ts`, `task-import-service.ts`, `nodes/free/*`, scheduler) while newer files are LF (most docs, `presentation/cli/*`, watchdog, worker, newer domain files). Editors/agents that normalize on save therefore produce whole-file churn diffs.

Recommendation (Round 3 EOL task): add `.gitattributes` with `* text=auto eol=lf` (explicit `binary` markers for any future binary assets), then renormalize in a **dedicated commit** that contains no other change, ideally before the directory restructure (§8) so move diffs stay readable. Do not fold renormalization into functional commits.

## 6. Web unused imports: CONFIRMED 117 warnings (all in `web/**`)

`npx eslint web -f json` filtered to `no-unused-vars` = **117**. By file:

| File | Count | Dominant pattern |
|---|---:|---|
| `web/js/pages/audit.js` | 16 | unused page-boilerplate imports |
| `web/app.js` | 13 | `todayStr, statusZh, failureTypeZh, isNoTranslateStatus, reviewStatusOf/Zh, statusBadge, downloadWithAuth, parseTxtEntries` + locals `_ , fileName, btn, done` |
| `web/js/pages/nodes.js` | 13 | boilerplate + `state, pager` |
| `web/js/pages/logs.js` | 12 | boilerplate |
| `web/js/pages/retranslate.js` | 12 | boilerplate + unused catch params `e` ×3 |
| `web/js/pages/glossary.js` | 11 | boilerplate + `kindLabel` |
| `web/js/pages/proxy.js` | 11 | boilerplate |
| `web/js/pages/artifacts.js` | 9 | boilerplate |
| `web/js/pages/tasks.js` | 8 | boilerplate |
| `web/js/pages/review.js` | 7 | boilerplate + catch `e` |
| `web/js/auth.js` | 3 | `_` placeholders |
| `web/js/api.js` | 2 | `_getToken, currentToken` |

Pattern: every page module imports the same `utils.js`/`state.js`/`api.js`/`ui.js` bundle (Round 1/2 modularization copied the import lists) and uses only a subset. Cleanup is mechanical per file; the TS migration (§7) will surface the same list as compiler diagnostics, so doing the JS cleanup first (or letting t7 absorb it) is equivalent — but the 117 must reach zero before `no-unused-vars` can be promoted for `web/**`. Non-import leftovers (`_`, `e`, `kindLabel`, `selMark`, `ctx`) need case-by-case removal, not just import-line edits.

## 7. TS+Vite decision status: NO decision note exists; in-repo docs still say "no Vite"

Fresh search over tracked docs/code for "Vite":

- Current-state docs assert the opposite of migration: `docs/00-overview.md:46`, `docs/03-technology-stack.md:9,20,36`, `docs/11-web-ui.md:4`, `docs/15-decisions.md:5` all state native HTML/JS, **non-React/Vite, no build chain**, served from `/web/*`.
- The decision was explicitly deferred twice: `docs/architecture-audit-backlog.md:108` and `docs/architecture-audit-round2.md:190,247` ("是否上 TS+Vite 仍为独立决策，牵动 Dockerfile 的 `COPY web`").
- `PLAN.md:9,217` still describes a React/Vite plan — stale, contradicts the shipped UI (see §8, D-6).
- `package.json` has no `vite` dependency; `pnpm-workspace.yaml` contains only build-approval settings (`dangerouslyAllowAllBuilds`, `onlyBuiltDependencies: [esbuild]`) — no workspace packages, no Vite.

So as of a159ba2 there is no decision record to implement against; Round 3 t7 *is* the decision+implementation. This audit's only input to t7 is the recommended target web layout in §8.4 (per task contract, web internal layout ownership sits with t7). Whichever way t7 lands, `docs/03`, `docs/11`, `docs/15` and `PLAN.md` must be updated in the same change, and the served-path contract in §8.3 must be preserved or updated atomically.

---

## 8. Directory structure audit (NEW)

### 8.1 Current tree (tracked files only)

```
src/                                                        (88 .ts + 1 .sql)
  application/   analytics audit checkpoint incremental node pipeline proxy
                 quality queue scenario scheduler task term translation
  domain/        glossary quality ratelimit term text translation
  infrastructure/
    config/env.ts          profile/profile-loader.ts
    logging/logger.ts      proxy/proxy-fetch.ts
    nodes/registry.ts      nodes/free/* (8) nodes/local/llama.ts nodes/paid/paid-api.ts
    storage/  db ledger migrations queue seeds statement-cache storage checkpoint .ts
              migrations/001_init.sql      repositories/* (11 files)
  presentation/
    api/                   <- EMPTY directory (untracked, nothing tracked beneath it)
    cli/  merge.ts run.ts  <- the ONLY tracked presentation code
  runtime/
    daemon/  server.ts auth.ts routes.ts *-routes.ts (glossary ledger nodes ops
             proxy task-import tasks) static-web.ts ws-push.ts http-helpers.ts
             cleanup-jobs.ts task-runtime.ts        (15 files)
    watchdog/watchdog.ts   worker/worker.ts
web/             index.html app.js(775 lines) utils.js apm.js(3-line shim) styles.css
                 js/{api,auth,state,ui}.js  js/pages/{9 page modules}.js
tests/           setup.ts
                 unit/{audit,frontend,incremental,node,proxy,quality,scenario,
                       scheduler,term,text,translation}/
                 integration/{checkpoint,daemon,storage,task}/
                 results/verification-*.md (9 generated reports, tracked)
docs/            00–27 numbered .md (two "19-" files) + 04-modules/ (9) + README
                 + architecture-audit-{backlog,round2}.md        (41 files)
scripts/         verify-nodes.ts
config/          default.json  profiles/default.json
root             DESIGN.md PLAN.md README.md Dockerfile docker-compose.yml
                 ecosystem.config.js AND ecosystem.config.cjs (duplicate pair)
                 eslint.config.mjs tsconfig.json tsconfig.test.json
                 vitest.config.ts pnpm-workspace.yaml .github/workflows/ci.yml
                 .gitignore .dockerignore
```

`src/presentation/api/` is an empty, untracked directory — `git ls-files src/presentation` returns only the two CLI files. On-disk but untracked/ignored workspace dirs: `data/`, `dist/`, `work/`, `old/`, `.pnpm-store/` (all git-ignored) and `tmp/`, `tmp_run/`, `.orchestrator/` (**not** in `.gitignore`; currently empty so `git status` stays clean by luck).

### 8.2 Findings vs full-stack Node/Fastify conventions

- **D-1 Presentation layer is split across two roots.** HTTP routes, auth, static serving and WS live in `src/runtime/daemon/*`, while only CLI lives in `src/presentation/`. A reader (or a Fastify scaffold convention) expects routes/bootstrap under presentation; `runtime/daemon` mixes bootstrap (`server.ts` listen), presentation (routes/static/ws) and app-wiring (`task-runtime.ts`, `cleanup-jobs.ts`) in one flat folder.
- **D-2 No top-level `config/` code home.** Env parsing is `src/infrastructure/config/env.ts`, profile loading is `src/infrastructure/profile/profile-loader.ts`, and runtime JSON data is root `config/`. Code-config and data-config are in different conventions; `config/default.json` is additionally read by a hard relative path (`task-import-service.ts`) — see §8.3.
- **D-3 `runtime/` is a mixed bag.** Daemon (HTTP presentation + bootstrap), watchdog (standalone script process) and worker are siblings with no shared "runtime" concern; conventionally these are entrypoints. Only the daemon entrypoint path is load-bearing (§8.3).
- **D-4 Layering leak (not a move, a wiring fix):** application services (`run-translation.ts`, `task-import-service.ts`) call `storage.db.prepare(...)` directly (Rule A only polices `daemon/*`, which is clean at 0). The restructure should not paper over this; route those reads through `storage/repositories/*` as part of the §2c cast removal.
- **D-5 Tests mirror by feature, not by src path, and contain generated output.** `tests/unit/<feature>` / `tests/integration/{daemon,task,storage,checkpoint}` loosely echo src areas but there are no paths mirroring `src/{application,domain,infrastructure,presentation,runtime}`; several src areas have no direct unit counterpart (e.g. most `application/*` services, `infrastructure/nodes/*` beyond verifier, `runtime/daemon` HTTP surface is covered only via `integration/daemon/*`). `tests/results/verification-*.md` (9 files) are generated reports tracked in git: 8 written by `scripts/verify-nodes.ts`, and `verification-mock.md` is (re)written by its own test (`tests/unit/node/verification-report.test.ts:14-21` writes to `tests/results/`). Generated artifacts inside `tests/` will keep producing noise diffs.
- **D-6 Root clutter & duplicates.** `DESIGN.md` and stale `PLAN.md` (React/Vite plan, superseded by shipped native UI) sit at root instead of `docs/`. `ecosystem.config.js` and `ecosystem.config.cjs` are a duplicate pair differing only in `DB_PATH`/`max_memory_restart`; with `"type": "module"` in package.json the `.js` file's `module.exports` is the wrong format — `.cjs` is the safe keeper (verify PM2 loads it, then delete `.js` and fix the README reference). `.dockerignore` has a stray `.data` line next to `data`. `.gitignore` lacks `tmp/`, `tmp_run/`, `.orchestrator/`.
- **D-7 Dead file.** `src/infrastructure/storage/migrations/001_init.sql` (69 lines) has **zero code references** — migrations actually run from the inline `MIGRATION_SQL` string in `migrations.ts`. The `.sql` file is a stale duplicate snapshot; delete it or make it the single source (decision for the restructure task; deleting is the low-risk option since nothing reads it).
- **D-8 Web assets have no build/output separation (pre-t7 state).** Source, entry HTML and runtime-served files are the same `web/` tree, served verbatim by path from repo cwd. `web/apm.js` is a 3-line re-export shim with **no importer** (only a "// moved from apm.js" comment in `web/js/auth.js:1`; `index.html` loads `/web/app.js` only) — safe delete candidate in t7, modulo the public `/web/apm.js` URL. `web/utils.js` sits at web root while sibling modules live under `web/js/` — inconsistent even before any migration.
- **D-9 Size hotspots to split opportunistically during moves (no logic change):** `web/app.js` 775 lines, `src/runtime/daemon/proxy-routes.ts` 465, `src/application/translation/run-translation.ts` 438, `src/application/proxy/proxy-pool.ts` 414, `src/domain/term/cluster.ts` 376, `src/application/task/task-import-service.ts` 331, `src/runtime/daemon/glossary-routes.ts` 322, `src/runtime/daemon/tasks-routes.ts` 305. Moves are the cheap moment to split; do not gold-plate beyond that.

### 8.3 Must NOT move (contracts) — or move only atomically with all listed updates

1. **Daemon static serving:** `src/runtime/daemon/static-web.ts` serves `web/index.html` then `dist-web/index.html` for `/ui` and `/app`, and resolves `/web/*` as `path.resolve(process.cwd(), 'web')` with a traversal guard. `Dockerfile` does `COPY web ./web`. Moving/renaming `web/` or the Vite output dir breaks serving unless `static-web.ts` + `Dockerfile` (+ compose/ecosystem cwd assumptions) change in the **same** task. This coupling belongs to t7; the restructure task (§8.5) must not move `web/` on its own.
2. **Entry-point dist paths:** `package.json` scripts (`start`, `watchdog`), `Dockerfile` CMD and both ecosystem files hardcode `dist/runtime/daemon/server.js` and `dist/runtime/watchdog/watchdog.js`; `dev` runs `tsx src/runtime/daemon/server.ts`. Moving `server.ts` or `watchdog.ts` changes the dist path and therefore requires updating **all** of: `package.json` (start/watchdog/dev), `Dockerfile` CMD, the surviving ecosystem file, and any docs quoting the path — atomically.
3. **`main: dist/index.js`** already points at a non-existent file (§4): fix-or-delete it in whichever task touches package.json; do not preserve it as a "contract". There is **no `bin`** field, so no bin-path contract exists (`cli`/`merge` scripts use `tsx src/presentation/cli/run.ts` etc. — moves of those need the script updates only).
4. **Root `config/` data path:** `src/application/task/task-import-service.ts` reads `config/default.json` by cwd-relative path, and `Dockerfile` copies `config/` into the runtime image. Moving root `config/` requires updating that read **and** the Dockerfile in the same commit. (Recommended target below keeps root `config/` as data — see §8.4 note.)
5. **`tests/results/` pair:** `scripts/verify-nodes.ts` (`mkdirSync('tests/results')`) and `tests/unit/node/verification-report.test.ts` both write there. If the output dir moves, both writers move together; the 9 tracked reports themselves are generated output and can be deleted once the dir is git-ignored (mock report is regenerated by its test).

### 8.4 Target tree (recommended) and per-directory responsibilities

Design choice: **keep the two load-bearing entrypoint paths stable** (`src/runtime/daemon/server.ts` as the daemon bootstrap file, `src/runtime/watchdog/watchdog.ts`) so `dist/runtime/daemon/server.js` / `dist/runtime/watchdog/watchdog.js` do not change; move everything else to conventional homes. This gets the separation benefits without an atomic 4-file path-change gamble.

```
src/
  config/                 env.ts (from infrastructure/config/env.ts)
                          profile-loader.ts (from infrastructure/profile/profile-loader.ts)
                          -- code config only; runtime JSON data stays in root config/ (§8.3.4)
  domain/                 UNCHANGED (glossary quality ratelimit term text translation)
  application/            UNCHANGED (13 feature folders)
  infrastructure/
    logging/logger.ts     UNCHANGED
    nodes/                registry.ts + free/ local/ paid/ (UNCHANGED; factory added here for §1)
    proxy/proxy-fetch.ts  UNCHANGED
    storage/              as today, minus migrations/001_init.sql (delete, D-7)
                          repositories/ UNCHANGED
  presentation/
    http/                 NEW home for the daemon HTTP layer:
      server-app.ts       buildApp()/register* wiring extracted from runtime/daemon/server.ts
      routes.ts           (from runtime/daemon/routes.ts)
      routes/             auth.ts glossary-routes.ts ledger-routes.ts nodes-routes.ts
                          ops-routes.ts proxy-routes.ts tasks-routes.ts
                          task-import-routes.ts
      static-web.ts       (from runtime/daemon/static-web.ts — move with §8.3.1 caution)
      ws-push.ts          (from runtime/daemon/ws-push.ts)
      http-helpers.ts     (from runtime/daemon/http-helpers.ts)
    cli/                  merge.ts run.ts (UNCHANGED)
  runtime/
    daemon/server.ts      STAYS: bootstrap only — create app via presentation/http,
                          register plugins/jobs, listen. Path-stable (§8.3.2).
    daemon/task-runtime.ts, daemon/cleanup-jobs.ts
                          STAY for now (app-wiring tied to bootstrap); revisit only
                          if server.ts extraction makes their home ambiguous.
    watchdog/watchdog.ts  UNCHANGED (path-stable)
    worker/worker.ts      UNCHANGED
tests/
  unit/{application,domain,infrastructure,presentation,web}/   mirror src layer paths
                          (existing feature-named files move to their mirrored home;
                           new coverage from the test-blind-spots task lands here)
  integration/{http,storage,task,checkpoint}/   integration/daemon/* moves to
                          integration/http/* (name follows presentation/http)
  results/                git-ignored output dir (or artifacts/); tracked .md deleted (D-5)
web/                      t7 owns internal layout — recommended target in §8.4.1
scripts/
  verify-nodes.ts         STAYS (conventional); output path updated only if §8.3.5 applies
config/ (root)            default.json profiles/default.json — STAYS (data, §8.3.4)
docs/                     + architecture-audit-round3.md (this file)
                          DESIGN.md -> docs/design.md ; PLAN.md -> docs/plan.md (marked superseded)
root                      ONE ecosystem file survives: ecosystem.config.cjs (D-6)
```

#### 8.4.1 Recommended `web/` target layout (for t7 to adopt or explicitly override)

```
web/
  src/                    TS sources (entry main.ts replaces app.js; pages/ api/ auth/ state/ ui/ utils.ts)
  index.html              Vite entry (moved from web/ root once build exists)
  public/                 static passthrough if any (none needed today)
web-dist/  (or dist-web/) Vite build output — name it to match static-web.ts fallback
                          (dist-web/index.html is already the second-choice path in §8.3.1)
```
Rationale: sources under `web/src` mirror the backend's `src/` convention and keep `web/` from mixing source+output; build output gets the already-anticipated `dist-web/` name so `static-web.ts` needs only its `/web/*` root pointed at the output (plus Dockerfile `COPY` updated in t7). If t7 instead keeps sources at `web/` root, the non-negotiables remain: single build output dir, `COPY` in Dockerfile updated atomically, `/ui` + `/web/*` serving verified end-to-end. Internal module layout beyond this is t7's call.

### 8.5 Explicit move list for the follow-up restructure task (from → to)

Server-side moves (import paths updated by the restructure task; no behaviour change):

| From | To |
|---|---|
| `src/runtime/daemon/routes.ts` | `src/presentation/http/routes.ts` |
| `src/runtime/daemon/auth.ts` | `src/presentation/http/routes/auth.ts` |
| `src/runtime/daemon/glossary-routes.ts` | `src/presentation/http/routes/glossary-routes.ts` |
| `src/runtime/daemon/ledger-routes.ts` | `src/presentation/http/routes/ledger-routes.ts` |
| `src/runtime/daemon/nodes-routes.ts` | `src/presentation/http/routes/nodes-routes.ts` |
| `src/runtime/daemon/ops-routes.ts` | `src/presentation/http/routes/ops-routes.ts` |
| `src/runtime/daemon/proxy-routes.ts` | `src/presentation/http/routes/proxy-routes.ts` |
| `src/runtime/daemon/tasks-routes.ts` | `src/presentation/http/routes/tasks-routes.ts` |
| `src/runtime/daemon/task-import-routes.ts` | `src/presentation/http/routes/task-import-routes.ts` |
| `src/runtime/daemon/static-web.ts` | `src/presentation/http/static-web.ts` (only together with §8.3.1 check; serving roots unchanged) |
| `src/runtime/daemon/ws-push.ts` | `src/presentation/http/ws-push.ts` |
| `src/runtime/daemon/http-helpers.ts` | `src/presentation/http/http-helpers.ts` |
| `src/runtime/daemon/server.ts` (app-wiring portion) | `src/presentation/http/server-app.ts`; bootstrap remainder stays at `src/runtime/daemon/server.ts` |
| `src/infrastructure/config/env.ts` | `src/config/env.ts` |
| `src/infrastructure/profile/profile-loader.ts` | `src/config/profile-loader.ts` |
| `src/infrastructure/storage/migrations/001_init.sql` | **delete** (dead duplicate of inline `MIGRATION_SQL`, D-7) |

Stays put (explicitly): `src/runtime/daemon/server.ts` (bootstrap file), `task-runtime.ts`, `cleanup-jobs.ts`, `runtime/watchdog/`, `runtime/worker/`, all of `domain/`, `application/`, `infrastructure/{nodes,proxy,logging,storage}`, root `config/`, `scripts/`, `web/` tree (t7).

Housekeeping moves (same restructure task or a trivial follow-up):

| From | To |
|---|---|
| `DESIGN.md` | `docs/design.md` |
| `PLAN.md` | `docs/plan.md` (+ superseded banner) |
| `ecosystem.config.js` | **delete** (keep `.cjs`; fix README reference) |
| `tests/results/verification-*.md` (9 tracked) | **delete from git**; add `tests/results/` to `.gitignore` |
| `tests/integration/daemon/*.test.ts` | `tests/integration/http/*.test.ts` |
| `tests/unit/frontend/runtime-smoke.test.ts` | `tests/unit/web/runtime-smoke.test.ts` (coordinate with t7 if it moves web sources first) |
| `.gitignore` | add `tmp/`, `tmp_run/`, `.orchestrator/` |
| `.dockerignore` | remove stray `.data` line |

Explicitly **not** in the restructure move list: renumbering the `docs/00–27` sequence (two `19-` files, `04-` namespace collision with `04-modules/`) — worth a docs-only cleanup later, but it would churn every cross-reference for no runtime benefit; and `web/utils.js` → `web/js/utils.js` normalization, which t7 should absorb into its layout decision rather than being half-done here.

### 8.6 Sequencing advice for the captain

1. **Do not run the restructure in parallel with the Rule C (§1), cast (§2) or validation (§3) tasks** — they touch the same route/service files; moves would conflict with every hunk. Land restructure either first (clean tree, then tasks work in new homes) or after them (tasks' new code gets moved once). First is cheaper if the restructure task is truly move-only (git rename detection keeps history/diffs readable).
2. **ESLint promotion (Rules A/C → error) must come after §1 reaches zero** for Rule C; Rule A is already at zero in its current scope (daemon) — but if D-4 is fixed by extending Rule A to `application/**`, that extension is only promotable after §2c rewiring. Note the `as unknown[]` selector blind spot (§2b) before promoting Rule B.
3. **EOL renormalization (§5) before the restructure**, in its own commit, so rename diffs are not buried under line-ending churn.
4. **t7 (TS+Vite) owns `web/`**; the restructure task must not move web files except the single test-path rename above, coordinated with t7.
5. `tsconfig` declaration/sourceMap + stale `main` (§4) is a standalone micro-change; fold it into the restructure task's package.json pass or the EOL commit — not into a feature task.

## Appendix — verification commands used for this audit

```
git rev-parse HEAD                                   -> a159ba21c13e7c79a9c17ef8fde3be7c49165063
npx tsc -p tsconfig.json --noEmit                    -> exit 0
npx tsc -p tsconfig.test.json --noEmit               -> exit 0
npx vitest run                                       -> 25 files / 206 tests passed
npx eslint . -f json                                 -> 188 warnings (44 Rule B + 27 Rule C + 117 web unused; Rule A 0)
npx eslint web -f json                               -> 117 no-unused-vars
textual census: as-unknown-as 46 occ/45 lines; bare as-unknown 4 + as-unknown[] 3; batch[0]! x10 (run-translation.ts)
route scan: 66 registrations, 28 with schema:, 38 without (24 GET + 14 non-GET)
EOL byte census over git ls-files: 123 LF / 77 CRLF / 3 mixed, no .gitattributes
```
