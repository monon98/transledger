# Analysis (t13): domain layer necessity + web src/output separation degree

- Baseline: `a159ba21c13e7c79a9c17ef8fde3be7c49165063` (a159ba2), parent audit `docs/architecture-audit-round3.md` (t1).
- Consumers of this analysis: t12 (directory restructure, depends on t13) and t7 (TS+Vite migration).
- Nature: analysis only — no code changed. Evidence is a fresh census of `src/domain/*`, its importers in `src`/`tests`, `web/**`, `static-web.ts`, `Dockerfile`, `package.json`, `.gitignore`, CI.

## Verdicts up front

1. **Domain layer: KEEP, but shrink.** The live kernel (port contract + pure term/text algorithms, 4–6 files) is load-bearing and correctly placed. Five of the eleven domain files are dead code (zero users in `src` + `tests`) and should be deleted by t12. Collapsing domain into `application/` is rejected (it inverts the `node-port` dependency). No *new* domain layer/subdivision should be created — consistent with t12's stated scope.
2. **Web separation degree: full source/output separation, minimal layout separation (degree D1 below).** TS sources under `web/src/`, `web/index.html` stays as the Vite entry, single build output `web/dist/`, daemon served root switches `web/` → `web/dist/`. No root-level `dist-web/`, no separate workspace package, no Vite dev-server in the default loop.

---

## 1. Domain layer necessity

### 1.1 Inventory (11 files, 864 lines) and usage status

Usage = imported (or symbol referenced) by any file under `src/` or `tests/` outside the file itself, fresh census at a159ba2.

| File | Lines | External imports | Used by | Status |
|---|---:|---|---|---|
| `domain/translation/node-port.ts` | 17 | none | 10 infrastructure nodes + `nodes/registry.ts` + `application/translation/run-translation.ts` + `application/node/verifier.ts` + daemon glossary/ledger routes (12 import statements) | **Live — the port contract** |
| `domain/term/cluster.ts` | 376 | `./normalize.js` only | `application/term/term-normalizer.ts`; tests `term/cluster-enhanced`, `term/term-normalize` | **Live** |
| `domain/term/normalize.ts` | 163 | none | `application/term/term-normalizer.ts`, `domain/term/cluster.ts`; tests | **Live** |
| `domain/text/special.ts` | 97 | none | `application/queue/queue-service.ts`, `runtime/daemon/routes.ts`; tests | **Live** |
| `domain/translation/entry.ts` | 53 | none | intra-domain type imports only (`classify`, `validate`, dead `glossary/glossary`) | Boundary types, no direct external importer |
| `domain/translation/classify.ts` | 25 | `./entry.js`, `../text/special.js` | **test only** (`tests/unit/translation/classify.test.ts`); no `src` importer | Test-only |
| `domain/translation/mask.ts` | 45 | none | — | **Dead** (0 users) |
| `domain/glossary/glossary.ts` | 23 | `../translation/entry.js` (type) | — | **Dead** |
| `domain/translation/validate.ts` | 16 | `./entry.js` (type) | — | **Dead** |
| `domain/quality/gate.ts` | 17 | none | — | **Dead** (superseded by `application/quality/qa-gate.ts`, which reimplements the concept) |
| `domain/ratelimit/policy.ts` | 32 | none | — | **Dead** |

Dead total: **5 files / 133 lines** (`mask`, `glossary`, `validate`, `quality/gate`, `ratelimit/policy`). Symbols `maskTerms`, `applyGlossary`, `validateResult`, `runQualityGate`, `createBucket`/`tryConsume` occur nowhere outside their own files.

### 1.2 Purity evidence (why the layer earns its keep)

- **Zero external dependencies.** Across all 11 files there are only 5 import statements, all intra-domain relative (`./normalize`, `./entry`, `../text/special`, `../translation/entry`). No `node:*`, no zod, no infrastructure/application/presentation/runtime imports. The layer is a pure kernel today — by discipline, not by enforcement (see §1.5).
- **19 import statements in 18 `src` files depend on it**: infrastructure 11, application 5, runtime 3. Plus 4 test files import domain modules directly.
- **`node-port.ts` is the strongest necessity proof.** `TranslationNode`/`TranslateRequest`/`TranslateResponse` are implemented by all 10 concrete nodes in `infrastructure/nodes/{free,local,paid}` and consumed by the registry, verifier and run-translation. This is a textbook ports-and-adapters contract: it must live somewhere that both infrastructure (implementers) and application (consumers) can import without either depending on the other.

### 1.3 Options considered

| Option | What it involves | Cost / risk | Verdict |
|---|---|---|---|
| **A. Keep as-is** | Nothing | Carries 133 dead lines; imports of dead modules remain possible | Rejected (dead weight) |
| **B. Keep, shrink (recommended)** | t12 deletes the 5 dead files; keeps `node-port`, `term/{normalize,cluster}`, `text/special`, `translation/entry`; `classify.ts` kept only if t3/run-translation adopts `classifyEntry`, else deleted with its test | 5-file deletion, zero import updates (nothing imports them); `entry.ts` types are exactly the boundary payload types t3 (type-escape closure) can adopt | **Adopt** |
| **C. Collapse domain into `application/`** | Move ~6 live files (731 lines incl. classify/entry) into `application/{term,text,translation}`; update 19 import statements in 18 src files + 4 test files | `infrastructure/nodes/*` would import `application/translation/node-port` — a layering inversion (infrastructure depending on application), while `application/translation/run-translation` imports the same module back: cycle-prone and backwards. Alternative home `infrastructure/nodes/port.ts` then makes application import infrastructure. Either way the "shared kernel independent of both sides" argument for a domain folder stands | Rejected |
| **D. Expand domain** (new domain subdivisions, move application logic down) | Re-classify application services | No evidence of need: application↔domain split that exists (`term-normalizer` orchestrating pure `normalize`/`cluster`) is the correct pattern already. t12 scope explicitly says "no new domain layer" | Rejected |

### 1.4 Naming-overlap note (docs, not moves)

`application/term` vs `domain/term` and `application/quality` vs `domain/quality` look duplicative but are not: application folders hold orchestrating services (IO, persistence via repositories), domain folders hold pure functions/types. The one real overlap — `domain/quality/gate.ts` vs `application/quality/qa-gate.ts` — resolves by deleting the dead domain file (option B). t12/t14 should document this split in the module map rather than rename folders (renames churn 19+ import sites for zero behavioural gain).

### 1.5 Enforcement gap (recommendation for t8, not t12)

ESLint currently encodes no domain-boundary rule (only storage-cast Rule B and daemon Rules A/C), so today's perfect purity is convention-only. Cheap hardening when t8 promotes rules: add a `no-restricted-imports` block for `src/domain/**/*.ts` forbidding relative imports escaping the domain (`../application/**`, `../infrastructure/**`, `../runtime/**`, `../presentation/**`, `../config/**`). Optional; do not block t12 on it.

**Directive for t12 from this analysis:** delete the 5 dead domain files listed in §1.1; keep the remaining domain folders at their current paths; create no new domain layer; `classify.ts` decision tied to t3 adoption.

---

## 2. Web src/output separation degree

### 2.1 Current state (degrees of separation = 0)

- `web/` is served **in place** by `src/runtime/daemon/static-web.ts`: `/ui` · `/app` try `web/index.html` then `dist-web/index.html`; `/web/*` resolves under `path.resolve(process.cwd(), 'web')` with ETag + `Cache-Control: public, max-age=3600`.
- 18 files, all plain JS/HTML/CSS: `index.html` (271 lines, `<script type="module" src="/web/app.js">`, links `/web/styles.css`), `app.js` (775), `utils.js`, `js/{api,auth,state,ui}.js`, `js/pages/*.js` (9), `styles.css`, plus the dead 3-line `apm.js` shim (no importer).
- `Dockerfile` runtime stage: `COPY web ./web` (sources ship in the image because they *are* the served assets).
- CI (`.github/workflows/ci.yml`) already runs `pnpm build`; no `vite` dependency exists yet (vitest 3 is present — Vite core arrives with it under the hood, but no `vite` package/config).

### 2.2 Degree ladder

| Degree | Sources home | Build output | Daemon served root | Assessment |
|---|---|---|---|---|
| **D0 — none (today)** | `web/` (served) | — | `web/` | Only viable for plain JS; impossible once TS sources exist (browser cannot run `.ts`) |
| **D1 — full src/output split, minimal layout split (recommended)** | `web/src/**` (TS), `web/index.html` stays as Vite entry | `web/dist/` (single output) | `web/` → `web/dist/` | Full separation of source vs shipped artifact; one root concept (`web/`); matches t7's stated target ("web/src TS sources to single web/dist output") |
| **D2 — root output dir** | `web/src/**` | repo-root `dist-web/` | `dist-web/` (outside `web/`) | Matches the legacy fallback literal `dist-web/index.html` already in `static-web.ts:6` and an existing `.gitignore` entry — but creates a second top-level asset root to know about, and `web/index.html` then lives in a different tree from its output |
| **D3 — separate package** | `apps/web-client/` workspace package | its own `dist/` | same, via base path | Maximum separation; requires pnpm-workspace packages (none today — `pnpm-workspace.yaml` is build-approval only), separate build/versioning story for 18 files with exactly one consumer. Disproportionate |

### 2.3 Criteria check for D1 (the contracts it must satisfy)

- **Serving (`static-web.ts`)**: `serveWeb` candidates become `['web/dist/index.html', 'web/index.html']` during transition (built output **first**, legacy second — reverse order would keep serving stale sources), then legacy dropped. `/web/*` root becomes `web/dist`. Vite `base: '/web/'` so emitted asset URLs resolve under the existing `/web/*` route (or relative `./` — t7's choice, but pick one deliberately; `/ui` is served at root so absolute `/web/` base is the safe default).
- **Dockerfile**: build stage gains the Vite build (`pnpm build` = tsc + vite build); runtime stage replaces `COPY web ./web` with `COPY --from=build /app/web/dist ./web/dist` — TS sources no longer ship in the runtime image.
- **Cache**: `/web/*` keeps `max-age=3600` + ETag. Vite content-hashed asset filenames make this safe for JS/CSS under `assets/`; `index.html` is sent by `serveWeb` with no cache headers today — keep it that way (HTML must never be long-cached).
- **Dev loop**: do **not** introduce a Vite dev server by default. All 66 API/WS routes are mounted at root paths (`/tasks`, `/proxy`, `/ws`, … — there is no `/api` prefix), so a dev-server proxy would need broad prefix forwarding to the daemon on :3000. The repo's existing single-process convention (`pnpm dev` = tsx daemon) is preserved by `vite build --watch` → `web/dist`, served by the daemon exactly as in production. (t7 may offer an opt-in dev-server script; it must not replace the default loop.)
- **Gitignore**: `web/dist/` is already covered by the existing unanchored `dist/` pattern; the `dist-web/` line becomes obsolete under D1 and can be removed (harmless if left).
- **Lint/test plumbing**: ESLint web block (`web/**/*.js`) must extend to `web/src/**/*.ts` and explicitly ignore `web/dist/**` (built output must never be linted). `tsconfig.test.json`/vitest must be able to import `web/src` TS. The frontend smoke test (`tests/unit/frontend/runtime-smoke.test.ts`) currently imports `../../../web/js/state.js` and `../../../web/app.js` — under D1 it should import the TS sources (`web/src/...`, vitest transforms TS natively), and t9 should add one build-output assertion (exists `web/dist/index.html` after build) rather than testing the bundle.
- **Dead shim**: `web/apm.js` (no importer) is deleted by t7 during the move; note `/web/apm.js` is a public URL today — acceptable to break, flag in t7 output.

### 2.4 Directive for t7 from this analysis

Adopt **D1**: `web/src/**` TS sources, `web/index.html` as entry (script → `/src/main.ts`), single output `web/dist/`, Vite `base '/web/'`, daemon root switch + Dockerfile `COPY --from=build` in the same commit, `vite build --watch` as the dev loop, no root `dist-web/`, no workspace package. This is full separation where it matters (nothing served is a source file; output is git-ignored and rebuildable) and minimal separation where it doesn't (one `web/` root, one daemon, one `pnpm build`).

## Appendix — evidence commands

```
Domain census: 11 files/864 lines; external imports in domain = 0 (5 intra-domain only)
Domain importers: 19 statements/18 src files (infra 11, application 5, runtime 3) + 4 test files
Dead domain files (0 users in src+tests): translation/mask, glossary/glossary, translation/validate,
  quality/gate, ratelimit/policy (133 lines); classifyEntry test-only
Web: 18 files served in place (static-web.ts webRoot=web/, fallback web/index.html→dist-web/index.html);
  Dockerfile COPY web ./web; routes mounted at root (no /api prefix)
Baseline: HEAD a159ba21c13e7c79a9c17ef8fde3be7c49165063 (unchanged by this analysis)
```
