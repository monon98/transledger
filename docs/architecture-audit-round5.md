# Architecture audit — Round 5 (fresh census vs feb61df)

- Base commit: `feb61dfaecceb092ee14b27d03223109cd1cb807` (`refactor(round4): tighten web strictness, WS tickets, runtime baseline, EOL and any closure`), verified as current `HEAD` with a clean working tree before this audit.
- Scope of this document: audit only. This file is the sole change; no production code, config, or dependency was modified.
- Method: recomputed every Round 4 leftover from scratch (word-level census of `web/src`, grep of WS/token paths in `web/src` + `src`, config reads for CI/Docker/ESLint/Vitest, import-vs-`package.json` dependency comparison, and a full baseline gate run). Numbers below are fresh counts on `feb61df`, not carried-over Round 4 estimates.

## Baseline gates on feb61df

| Gate | Command | Result |
| --- | --- | --- |
| Lint (ESLint + 3× `tsc --noEmit` incl. web/test) | `pnpm lint` | exit 0 |
| Build (server `tsc` + Vite web) | `pnpm build` | exit 0 (`dist-web` bundle 62.64 kB, gzip 17.20 kB) |
| Tests | `pnpm test` | exit 0 — 26 test files, 222 tests passed (~6 s) |
| Coverage probe | `npx vitest run --coverage` | exit 1 — `MISSING DEPENDENCY Cannot find dependency '@vitest/coverage-v8'` (see §5) |
| Docker daemon | `docker info` | client 29.8.1 present, daemon unreachable (see §4) |

Round 5 implementation work must keep all three green gates green; any census reduction that breaks `tsc -p tsconfig.web.json` or the CRLF `linebreak-style` rule is a regression, not progress.

## 1. `web/src` explicit-`any` census (recomputed)

Word-level census (`\bany\b`) over `web/src/**/*.ts`: **151 lines in 16 files, 172 `any` tokens**. One of the 151 lines is a comment (`web/src/globals.d.ts:3`, "declared as any"), so code sites = **150** — matching the Round 4 gate's “~151” claim exactly; no drift since Round 4. Kind split (per line, categories overlap): `: any` 144 lines, `as any` 7 lines (`web/src/main.ts` none; in `pages/review.ts:75`, `pages/tasks.ts:147`, `state.ts:19`, `utils.ts:44,56,109` + 1 `<any`-family line). `catch (e: any)` / `catch (_: any)` alone accounts for 26 lines.

| Lines (tokens) | File |
| --- | --- |
| 43 (50) | `web/src/main.ts` (766 lines total — import flow, event handlers, catch clauses, `ctx: any`) |
| 20 (21) | `web/src/pages/proxy.ts` |
| 16 (16) | `web/src/globals.d.ts` — 15 `declare var …: any` stubs + 1 comment line |
| 14 (15) | `web/src/utils.ts` |
| 10 (12) | `web/src/pages/review.ts` |
| 9 (10) | `web/src/pages/glossary.ts` |
| 8 (10) | `web/src/pages/retranslate.ts` |
| 8 (9) | `web/src/pages/tasks.ts` |
| 6 (6) | `web/src/pages/artifacts.ts` |
| 4 (10) | `web/src/ui.ts` |
| 3 (3) | `web/src/auth.ts` (all `catch (_: any)`) |
| 3 (3) | `web/src/pages/nodes.ts` |
| 3 (3) | `web/src/state.ts` (`export const state: any`, `pageSizeFor(key: any)`, 1 cast) |
| 2 (2) | `web/src/pages/logs.ts` |
| 1 (1) | `web/src/api.ts` (`opts?: any`) |
| 1 (1) | `web/src/pages/audit.ts` |

Root cause is structural, not 150 independent lapses:

1. **No DOM lib.** `tsconfig.web.json` sets `"lib": ["ES2022"]` (no `DOM`), so `web/src/globals.d.ts` hand-declares 15 browser globals (`document`, `window`, `location`, `localStorage`, `fetch`, `FileReader`, `WebSocket`, `confirm`, `prompt`, `alert`, `URL`, `setTimeout`, `clearTimeout`, `setInterval`, `clearInterval`) as `any`. Every DOM callback annotation (`(btn: any)`, `(e: any)`) is downstream of this.
2. **Untyped shared state/context.** `web/src/state.ts:2` exports `state: any`; each of the 9 page loaders takes `ctx: any` (`loadArtifacts`, `loadAudit(_ctx)`, `loadGlossary`, `loadLogs`, `loadNodes`, `loadProxy`, `loadRetranslate(ctx, taskId)`, `loadReview(ctx, taskId)`, `loadTasks(ctx, force)`), and `web/src/main.ts:39` mirrors it with `let ctx: any`.
3. **Untyped boundaries.** `web/src/api.ts:20` `opts?: any` (mutated with `o.headers.Authorization`), catch clauses everywhere accessing `e.message` directly, and the import-flow functions in `main.ts` (`readFileAsText(file: any, …): Promise<any>`, `parseFileToEntries(file: any)`, `submitImportPayload(payload: any)`, `waitForImportCompletion(taskId: any, opts: any)`).

### Eradication sequence (for the implementation task)

1. Add `"DOM"` (and if needed `"DOM.Iterable"`) to `tsconfig.web.json` `lib` and delete the `globals.d.ts` stubs **in the same change** — keeping both redeclares every global and fails `tsc`. Expect a one-time error surge (implicit-`any` params that were silently `any`-typed via the stubs); that surge is the work list, not a blocker.
2. Type `state` in `web/src/state.ts` (`interface WebState` + `pageSizes: Record<string, number>` kills `state.ts:19` cast) and define one shared `PageCtx` interface (in `state.ts` or a new `types.ts`) replacing all 9 `ctx: any` page signatures and `main.ts`'s `ctx`.
3. Small files next: `auth.ts` (drop `_: any` catch annotations), `api.ts` (`opts?: RequestInit`-shaped param with a mutable-headers local type), `ui.ts` (`showToast(msg: string, type: 'error'|'ok')`, `pager` params typed; note `t._timer` needs a declared field or a `WeakMap`/cast through a typed container — do not reintroduce `as any`), `utils.ts` (param types + `Record<string,string>` maps replacing the 3 casts).
4. Pages: replace `(btn: any)`/`(e: any)` with generics (`querySelectorAll<HTMLButtonElement>(…)`, `HTMLInputElement`/`HTMLSelectElement` for `nodes.ts`), typed API row interfaces instead of `(x: any)` row callbacks — row shapes already exist server-side (`src/domain/translation/api-schemas.ts` zod schemas are the reference; mirroring them as web interfaces is preferable to inventing new shapes).
5. `main.ts` last (largest, import flow): `File` for file params, `unknown` + narrowing for parsed JSON (`normalizeImportedEntries(raw: unknown)`), a shared `errMsg(e: unknown): string` helper in `utils.ts` replacing `e.message` catch access (preserving the existing user-facing Chinese strings verbatim), and `path?: string` for `loadReview/loadRetranslate(taskId?: any)` wrappers.
6. Flip ESLint (see §2) only when the census reaches 0; verify with both the census grep and `pnpm lint`.

## 2. ESLint `no-explicit-any` state

`eslint.config.mjs` currently has one combined block for `src/**/*.ts` **and** `web/src/**/*.ts` with `"@typescript-eslint/no-explicit-any": "off"`, followed later by a `src/**/*.ts`-only block setting it to `"error"` (Round 4 comment: “web/src keeps ‘off’ … tighten separately if desired”). Verified live with `--print-config`: `web/src/main.ts` → severity 0 (off), `src/presentation/http/routes/auth.ts` → severity 2 (error).

Round 5 fix (same change that lands the §1 eradication): add a web-specific block **after** the combined block (flat config: later block wins per rule for matching files):

```js
{ files: ["web/src/**/*.ts"], rules: { "@typescript-eslint/no-explicit-any": "error" } }
```

Do not flip it before the census hits 0 — `pnpm lint` (and therefore CI) would go red on 150 sites. An interim `"warn"` ratchet is possible but pointless churn; the census is small enough to finish in one pass. Note the naive grep count (151) includes the `globals.d.ts` comment line; ESLint counts code sites only, so “grep = 0” and “ESLint error = clean” must both hold after deleting `globals.d.ts`.

## 3. Legacy WS `?token=` acceptance — frontend already migrated

**Frontend is ticket-only already.** `web/src/main.ts:626-639`: `fetchWsTicket()` POSTs `/auth/ws-ticket` with the Bearer login token, then opens `new WebSocket(… '/ws' + '?ticket=' + encodeURIComponent(ticket))`. A grep for `?token=` / `token=` URL construction over `web/src` finds **zero** hits; `Bearer` occurrences in `web/src` are only the REST calls in `web/src/api.ts:8,24,29` and the ticket request itself (`main.ts:629`) — none on the WS URL. (Browser `WebSocket` cannot set headers, which is exactly why the ticket-in-query design exists.)

**Server legacy branch remains** in `src/presentation/http/routes/auth.ts` `preHandler` (lines 82–85): if no `Authorization` header, it synthesises `Bearer ${qToken}` from `req.query.token`. Two facts widen the blast radius beyond `/ws`: this `preHandler` is global, so `?token=` is currently accepted on **every** authenticated route, not just the WS handshake; and the ticket branch (lines 76–80) is likewise global — any route carrying `?ticket=` consumes a ticket. Removal spec for Round 5:

1. Delete the `qToken` synthesis (lines 83–84); keep the `Authorization: Bearer` header path untouched (REST clients in `web/src/api.ts` depend on it) and keep the ticket branch.
2. Rewrite the stale header comment (lines 8–11) which still claims “现有 Web 客户端仍以 `?token=` 连接 /ws” — false on `feb61df` per the grep above.
3. Flip `tests/integration/http/ws-handshake.test.ts:43-47` (“accepts /ws?token=valid”) to assert 401 rejection; the existing “rejects /ws?token=invalid” (line 80) and the ticket single-use/expiry tests (lines 54–100) already cover the replacement behaviour. `validToken` stays needed for the ticket-issuance tests.
4. Optional hardening decision (flag, don't silently bundle): scope the `?ticket=` branch to `/ws` only, since a ticket presented to any other route is currently consumed-and-accepted. Decide explicitly in the implementation task; it is separable from the `?token=` removal.
5. `src/presentation/http/server-app.ts:20` URL redaction already masks both `token` and `ticket` params — keep the `token` alternative as defence-in-depth even after removal.

Risk is low: the only in-repo `?token=` producer left is the test being flipped. Residual risk is unseen external WS clients using `?token=` — none exist in-repo; if any deployment imports the web UI from this repo, it gets the ticket-only client automatically.

## 4. Docker / CI state

`Dockerfile` (multi-stage, already fixed in Round 4): build stage `node:22.21.1-alpine` + `corepack pnpm@12.11.2`, `pnpm install --frozen-lockfile`, `COPY . .`, `pnpm build`; runtime stage reinstalls `--prod`, copies `dist`, `dist-web`, `config`, creates `data/` chowned to `node`, `USER node`, `EXPOSE 3000`, `HEALTHCHECK … wget -qO- http://127.0.0.1:3000/readyz`, `CMD ["node", "dist/runtime/daemon/server.js"]`. `.dockerignore` excludes `node_modules`, `dist`, `dist-web`, `.git`, `data`, `*.sqlite`, `*.log`. `docker-compose.yml` maps `3000:3000`, mounts `./data:/app/data`, `PROXY_ENABLED=false`, `restart: unless-stopped`.

`.github/workflows/ci.yml` (push + PR, `ubuntu-latest`): checkout → `pnpm/action-setup@v4` (12.11.2) → `setup-node` with `.nvmrc` + pnpm cache → `pnpm install --frozen-lockfile` → `pnpm lint` → `pnpm build` → `pnpm test`. **There is no Docker build job and no coverage step.**

Local verification is currently impossible in this environment: `docker --version` reports 29.8.1, but `docker info` fails with `failed to connect to the docker API at npipe:////./pipe/dockerDesktopLinuxEngine … The system cannot find the file specified` — Docker Desktop's Linux engine is not running. Round 5 options, in preference order:

1. **CI docker-build gate (durable, recommended):** add a `docker` job to `ci.yml` (`docker build .` plus a short run + `GET /readyz` smoke, or `docker/build-push-action` with `push: false`). This verifies the Dockerfile on every push/PR regardless of local daemon state — the exact failure mode (wrong Node base for `node:sqlite`) that Round 4 fixed would otherwise only be caught manually.
2. **Local build/run** if/when Docker Desktop is started: `docker build -t translate:r5 .`, `docker run --rm -p 3000:3000 translate:r5`, then `curl localhost:3000/health` and `/readyz`, plus a WS ticket handshake smoke. Record output in the implementation PR.

Either way, “Docker verified” must mean an actual image build + `/readyz` response, not a Dockerfile read-through.

## 5. Coverage — absent, and not cheaply measurable today

Absence is total: `vitest.config.ts` has no `coverage` block; `package.json` has no `@vitest/coverage-*` dependency; `ci.yml` has no coverage step or artifact. The probe `npx vitest run --coverage` fails immediately with `MISSING DEPENDENCY Cannot find dependency '@vitest/coverage-v8'` (exit 1), so **no baseline percentage exists and none can be produced without adding the provider package** — which is implementation work, out of scope for this audit (sole-change constraint). Cheap proxies on `feb61df`: 26 test files / 222 tests against 7,806 lines of `src/**/*.ts` and 2,557 lines of `tests/**/*.ts` (test:src line ratio ≈ 0.33).

Round 5 execution: add `@vitest/coverage-v8` matched to the installed Vitest 3.x line, run once to measure, **then** set thresholds (a blind-set threshold will either fail CI immediately or be set so low it means nothing). Recommended ratchet: first PR lands the provider + `coverage: { provider: 'v8', include: ['src/**'] }` with thresholds at measured-value-minus-margin (or report-only for one PR), wires `pnpm test -- --coverage` into CI; tighten thresholds in a follow-up once the baseline is visible. Exclude `tests/**`, `src/runtime/daemon/server.ts` bootstrap glue, and generated dist from coverage scope explicitly if the first report shows them dominating.

## 6. Unused-dependency candidates (deps vs imports)

Complete manual cross-check of all 17 declared dependencies (8 runtime, 9 dev) against imports in `src/`, `web/src/`, `tests/`, `scripts/`, and root configs:

| Dependency | Verdict |
| --- | --- |
| `pino-pretty` (runtime) | **Sole strong removal candidate.** Zero imports and zero string references (`transport: { target: 'pino-pretty' }` pattern) anywhere in `src/`, `scripts/`, `ecosystem.config.cjs`, or CI. `src/infrastructure/logging/logger.ts` writes via `pino.multistream` to stdout + file destination; pretty-printing is never activated. Remove it. |
| `@types/node`, `eslint`, `tsx`, `typescript` (dev) | Appear import-less but are tooling: types are consumed implicitly by `tsc`; `eslint`/`tsx` are binaries in `lint`/`dev`/`cli`/`merge` scripts; `typescript` provides `tsc`. Keep — a naive depcheck run needs `ignore-matches` for these to avoid false positives. |
| All other 12 | Imported: `@fastify/websocket`, `fastify`, `https-proxy-agent`, `socks-proxy-agent`, `pino`, `yaml`, `zod` (runtime); `@eslint/js`, `globals`, `typescript-eslint` (eslint config), `vite` (`web/vite.config.ts` + build script), `vitest` (28 files). Keep. |

`depcheck` is not installed; the table above is the manual equivalent. The implementation PR should remove `pino-pretty` and re-run `pnpm lint && pnpm build && pnpm test` (any hidden runtime `require('pino-pretty')` would surface in tests or boot); optionally add `depcheck` as a one-off CI check with binary/type ignores so this backlog doesn't regrow silently. Note the coverage provider addition (§5) will add `@vitest/coverage-v8` to devDependencies in the same period — land the removal and the addition as separate commits so the lockfile diff stays reviewable.

## 7. Prioritized Round 5 execution order + risks

| Order | Work | Size / risk | Why here |
| --- | --- | --- | --- |
| P1 | Legacy `?token=` removal (§3): `auth.ts` branch + stale comment, flip one test | Small / low | Frontend already ticket-only; pure server-side subtraction with existing ticket tests as the safety net. Closes the long-lived-token-in-URL exposure first. |
| P2 | Docker verification (§4): CI `docker build` + `/readyz` smoke gate; local run too if daemon available | Small / low | Independent of P1/P3; converts a Round 4 manual fix into a permanent gate. Do early because CI changes are review-cheap while P3 is in flight. |
| P3 | Web `any` eradication (§1) + ESLint web block flip (§2) | Large / medium | The bulk of the round; touches conditional user-facing strings and the import flow. Sequence inside: DOM lib + stub deletion → `state`/`PageCtx` types → small files (`auth`, `api`, `ui`, `utils`) → pages → `main.ts` → flip `no-explicit-any: error` for `web/src/**` in the same final change. Gate every step with `pnpm lint` (includes `tsconfig.web`). |
| P4 | Coverage (§5): add `@vitest/coverage-v8`, measure, set ratcheted thresholds, CI step | Medium / low-medium | Depends on nothing, but threshold-setting depends on the first measured run — a two-step (measure → tighten) shape that shouldn't block P3. |
| P5 | `pino-pretty` removal (+ optional depcheck CI) (§6) | Trivial / low | Bundle last or with P4's dependency change (separate commits). Verify boot/tests after removal. |

Cross-cutting risks:

- **DOM-lib flip surge (P3):** adding `"DOM"` while `globals.d.ts` still exists produces duplicate-declaration errors; deleting stubs first produces hundreds of implicit-`any`/missing-name errors. Either way the intermediate state is red — land it as one commit on a branch where only the final state must be green, and keep the diff free of behaviour changes so the error list is purely mechanical.
- **`ctx` circularity (P3):** page modules receive callbacks from `main.ts`; typing `PageCtx` by importing from `main.ts` would create a cycle. Define the context interface in `state.ts` (already imported by pages) or a leaf `types.ts`.
- **Catch-clause string drift (P3):** many `e.message` sites feed Chinese toast text; the `errMsg(unknown)` helper must reproduce exact strings (including current `e && e.message ? … : e` fallback shapes) or UI text changes silently.
- **Ticket-scope creep (P1):** scoping `?ticket=` to `/ws` only is a behaviour change beyond `?token=` removal; decide explicitly, don't smuggle it in.
- **Docker daemon unavailability (§4):** if Docker Desktop stays down locally, the CI gate is not a fallback — it is the verification. Don't mark Docker “verified” from a config read.
- **CRLF gate (all web work):** `linebreak-style: windows` is error-level for `web/src/**`; edits must preserve CRLF or `pnpm lint` fails for reasons unrelated to typing.
- **Threshold theatre (P4):** setting coverage thresholds before measuring guarantees either red CI or meaningless numbers. Measure first, ratchet second.

## Appendix — reproduction commands

```bash
git rev-parse HEAD                                   # feb61dfaecceb092ee14b27d03223109cd1cb807
grep -rn '\bany\b' web/src --include='*.ts'          # 151 lines / 16 files (150 code + 1 comment)
grep -rn '?token=\|?ticket=' web/src src tests --include='*.ts'
npx eslint --print-config web/src/main.ts | grep -A2 no-explicit-any   # severity 0 (off)
npx eslint --print-config src/presentation/http/routes/auth.ts | grep -A2 no-explicit-any  # severity 2 (error)
docker info                                          # daemon unreachable in this environment
npx vitest run --coverage                            # MISSING DEPENDENCY '@vitest/coverage-v8'
pnpm lint && pnpm build && pnpm test                 # baseline: all exit 0, 222 tests passed
```
