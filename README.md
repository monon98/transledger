# TransLedger · 译账台

> **本地翻译任务的账本与调度台** —— 每一条译文都有据可查，每一次运行都可恢复续跑。

[![Node](https://img.shields.io/badge/Node-%3E%3D22.5-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Fastify](https://img.shields.io/badge/Fastify-000000?logo=fastify&logoColor=white)](https://www.fastify.io/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Default Port](https://img.shields.io/badge/port-62163-blue)](docs/implementation/19-deployment.md)

TransLedger 把长篇翻译变成一本可追溯的账：导入的每一行都成为台账里的一条记录，译文、历史版本、使用的翻译节点、失败原因和每次尝试都落入 SQLite；暂停、重启或换机器后按台账与队列续跑。相同原文只翻一次，术语与标签由门禁守住，导出时按导入时的原文件形状逐行回填。

它适合 RPG Maker 工程、Twine 叙事、游戏脚本和成批的普通文本——**导入有据、翻译有门禁、失败有出口、导出有形状**。

## 🖼️ 界面预览

以下截图由 `pnpm screenshots:readme` 在隔离的临时库中生成。演示任务与译文均为虚构，并刻意保留了已完成、待翻译、已暂停、失败、待选择与需重译等部分处理进展，方便同时看到各页的主要状态；脚本不读写项目的 `data/`，结束后会自动关闭临时服务并清理临时数据。点击小图可查看原始尺寸。

![任务列表：5 个处于不同阶段的演示任务，展示进度、状态徽标与操作入口](docs/assets/screenshots/tasks.png)

| **术语管理** | **翻译审校** |
| :---: | :---: |
| [<img src="docs/assets/screenshots/glossary.png" width="430" alt="术语管理：人工术语与自动提取术语并存">](docs/assets/screenshots/glossary.png) | [<img src="docs/assets/screenshots/review.png" width="430" alt="翻译审校：已完成、需重译、待选择、未翻译与无需翻译状态同屏">](docs/assets/screenshots/review.png) |
| **重译管理** | **产物管理** |
| [<img src="docs/assets/screenshots/retranslate.png" width="430" alt="重译管理：待选候选版本与需重译条目">](docs/assets/screenshots/retranslate.png) | [<img src="docs/assets/screenshots/artifacts.png" width="430" alt="产物管理：可下载 JSON/TXT 产物、来源任务与保留期">](docs/assets/screenshots/artifacts.png) |

---

## ✨ 功能

- 📥 **导入与增量复用** —— 支持 TXT、JSON、ZIP（txt/json，可多层目录）。基于已有任务创建新任务时继承已翻译语料与术语，只处理新增/变更部分；同一任务内相同原文复用已完成的译文，不重复消耗节点配额。
- 🌐 **目标语言可选** —— 工具栏的「默认目标语言」保存到服务端（19 种语言白名单，默认简体中文），只作为之后新建/导入任务未指定语言且无基任务时的缺省值。每个任务创建时确定并持久化自己的目标语言：基于任务创建继承基任务语言，不受全局默认后续变化影响。翻译、审校候选、词条重译、术语自动补译与产物登记都跟随任务语言；任务已有译文后不能再改语言，需要换语言请新建任务。详见 [12 · API 契约](docs/design/12-api.md)、[11 · Web UI 与认证](docs/design/11-web-ui.md)。
- 📦 **保形导出** —— TXT/JSON 按导入的分隔符与结构回填；ZIP 逐文件还原目录层级、键序、缩进、注释与无法解析的文件。
- 🧾 **台账状态机** —— 状态含 `untranslated`、`translated`、`retranslated`、`needs_retranslate`、`manual_keep`、`kept_original`、`no_translation`、`failed` 等；历史译文版本留痕，可在审校页回选版本；状态迁移见 [34 · 词条状态管理](docs/design/34-entry-state-management.md)。
- ♻️ **过滤前置（代码片段开关可配）** —— 纯数字、ID/路径、命令、调用表达式、notetag 等无需翻译文本在入队前被分流；任务列表工具栏的「过滤代码片段」开关（默认开启，全局生效）关闭后只放行 `code` 类规则，其余规则仍生效。影响之后的新导入以及「全量校验」释放的存量词条。
- 📚 **术语治理** —— 导入时自动抽取候选；支持任务级与全局术语（keep 保留原文 / fixed 指定译文）；术语变更会使已结算的受影响词条自动重译入队；运行和校验使用同一份术语快照。详见 [31 · 术语管理规则](docs/design/31-glossary-rules.md)。
- 🛡️ **双重门禁** —— 术语门禁守住人名与固定译法（发送时以 `⟦T{n}⟧` 占位符携带并在返回后严格校验还原）；结构/语义门禁检查占位符、特殊字符、HTML/Twine 标签序列与长度比例，未通过可重译或人工选版。详见 [30 · 翻译过滤与质量门禁](docs/design/30-filtering-and-gates.md)。
- 🔀 **翻译节点与代理池** —— 内置 8 个免费适配器和 `local-llama` 本地适配器（默认关闭；付费适配器当前不在实现内）；节点可启停并设优先级，调度器按优先级与失败率选节点，失败会冷却、连续失败升级熔断（CLOSED / OPEN / HALF_OPEN，全部节点失败后本轮统一冷却），批次与并发上限参与调度。代理池支持订阅导入、手动添加端点、健康检查、延迟优先轮询/纯轮询/固定最快策略；达到阈值后端点降级、休眠并退避复测（不会物理删除）。详见 [32 · 代理池](docs/design/32-proxy-pool.md)、[33 · 翻译节点管理](docs/design/33-node-management.md)。
- 🧮 **全局并发与调度** —— 所有任务共享全局并发预算（默认 5，可在设置中调整为 1–200，下次开始翻译时生效）；每个任务有独立的工作目录与队列，节点调用受节点上限和全局预算约束。
- 🔍 **全量校验审校** —— 手动「全量校验」对账目中的已完成/保留/重译条目复检门禁并释放误判终态；增量导入时只校验非复用条目。审校页列出待选择版本的 `retranslated` 条目供人工定版。详见 [35 · 导入任务完成流程与自动质量校验](docs/implementation/35-task-import-completion-flow.md)。
- 📡 **进度刷新** —— 服务端提供 WebSocket `/ws`（先 `POST /auth/ws-ticket` 取一次性票据）并每 3 秒广播任务/节点进度；前端启动即连接，建连失败会重试、断线后提示并每 3 秒重连，收到进度事件按当前页合并刷新。仅当 WebSocket 断开、页面可见、处于任务页且存在导入/运行中任务时，才每 4 秒串行轮询兜底。没有 SSE 或事件回放。详见 [11 · Web UI 与认证](docs/design/11-web-ui.md)。
- 🔐 **认证** —— `AUTH_ENABLED` 默认开启（仅显式设为 `false` 关闭），默认管理员为 `admin` / `admin`，**生产环境请务必通过环境变量修改**。Web 控制台提供独立登录页、启动时会话探测、401 回登录页与退出登录；前端不再自动登录或硬编码默认凭据。
- 🗃️ **产物管理** —— 任务导出的 JSON/TXT/ZIP 会登记到「产物管理」页，受保留期约束（默认 7 天，可设 1–3650 天）；删除有译文的任务时会尽力先导出并登记可下载产物，再延迟约 5 分钟清理（导出失败不会取消删除）。

## 🗺️ 流水线一图看懂

```mermaid
flowchart LR
    A[导入 TXT / JSON / ZIP] --> B{命中增量复用?}
    B -- 是 --> C1[继承译文与状态]
    B -- 否 --> C2{命中跳过规则?}
    C2 -- 是 --> C3[no_translation 不入队]
    C2 -- 否 --> D[入队 untranslated]
    D --> E{同 hash 已有译文?}
    E -- 是 --> F[复用译文并过门禁]
    E -- 否 --> G[翻译节点翻译]
    F --> H{术语 + QA 门禁}
    G --> H
    H -- 通过 --> I[translated 入账]
    H -- 未过 --> J{保留判定 / 无可译形态?}
    J -- 是 --> K[kept_original / no_translation]
    J -- 否 --> L[retranslated 待选版 或 空译文回 untranslated]
    I --> M[按原文件形状导出]
    K --> M
    C3 --> M
```

## 🚀 快速开始

环境要求：Node.js >= 22.5（见 `.nvmrc`）、pnpm 12。

```bash
# 安装与构建
pnpm install
pnpm build

# 启动守护进程（默认端口 62163）
pnpm start
```

浏览器打开 <http://localhost:62163/ui>，未登录时显示登录页，输入配置的管理员账号（默认 `admin` / `admin`）登录；顶部导航右侧可退出登录。**部署到共享或公网环境前请先修改默认凭据**：

```bash
# Linux / macOS
ADMIN_USER=ops ADMIN_PASS='请换成强口令' pnpm start
```

```powershell
# Windows PowerShell
$env:ADMIN_USER='ops'; $env:ADMIN_PASS='请换成强口令'; pnpm start
```

生产环境建议放在 HTTPS 反向代理之后并设置 `TRUST_PROXY=true`；完全关闭登录（仅限可信本机）使用 `AUTH_ENABLED=false`。

开发模式直接运行 TypeScript（免构建，前端需另行构建或在另一终端跑 `pnpm watch:web`）：

```bash
pnpm dev
```

## 📖 使用方式

### 1. 导入任务

1. 登录后进入 **任务列表**。工具栏里的「默认目标语言」（默认简体中文，修改后保存到服务端）只作为之后新建/导入任务的缺省值；选择「导入文件」（支持 `.txt`、`.json`、`.zip`），按需要勾选/取消「过滤代码片段」，点击 **「导入并创建任务」**。已有任务的语言和运行不受全局默认修改影响。
2. 若希望复用已有任务的译文与术语，使用「基于任务」并选择基任务：相同原文直接继承译文与状态，只翻译新增/变更部分，导入完成后仅对非复用条目执行自动校验；新任务的目标语言继承基任务，不使用全局默认；若显式指定语言则必须与基任务一致。
3. 导入进度显示在导入区；失败时可点「重试导入」。导入/文件校验的限额与失败原因以 [12 · API 契约](docs/design/12-api.md)、[29 · ZIP 导入与导出](docs/design/29-zip-import-export.md) 为准。

支持的输入格式：

- **TXT**（rvpacker 风格）：每行一条；原文与已有译文以 `<#>` 分隔，无分隔符的行按原文导入，`<!>` 注释行原样保留。
- **JSON**：字符串数组按未翻译原文导入；`{ "source", "target"? }` 对象数组可带入已有译文；也支持对象映射写法。
- **ZIP**：压缩包内为 txt/json，可含多层目录与公共顶层目录；导入后按原路径、原格式、键序与缩进导出，无法解析的文件跳过并原样带回。

### 2. 管理术语、节点与代理

- **术语页**：查看导入时自动抽取的候选与术语表；支持任务级/全局术语、keep/fixed 两种处理方式、术语译文的批量补译（后台任务可查看进度）。新增/删除术语会自动标记受影响的已结算词条为 `needs_retranslate` 并补入队列；若任务已经跑空结束，需要再次点击「开始翻译」。
- **翻译节点页**：查看/启停内置节点；内置免费节点 8 个，默认启用 `google-free`、`google-internal`、`bing`；`local-llama` 与其余节点默认关闭。
- **代理池页**：配置代理开关、订阅链接、手动添加端点、刷新间隔、健康检查阈值与候选策略。**代理设置保存后写入待应用快照，下一次开始翻译时才统一生效**；健康检查失败的端点按阈值降级→休眠→退避复测，不会被物理删除。
- **全局并发**：设置页中的全局并发数（默认 5，1–200）在下一次开始翻译时生效；启用代理时，实际并发还受可用备选端点数限制。

### 3. 开始翻译与运行控制

- 在任务行点击 **「开始翻译 / 继续翻译 / 重新翻译」**：分别对应首次启动、从暂停/中断处恢复、已完成任务的重新运行。运行中或导入中的任务不可重复启动。任务启动后沿用已保存的目标语言；已有译文的旧任务继续按原语言运行，尚无保存语言的旧任务首次启动未传语言时沿用原有 `zh-CN` 默认并保存为任务自己的语言，不受全局导入默认修改影响。
- 运行中可 **暂停**（等待当前批次停止）或 **取消**；暂停/取消后可再次开始，进度来自持久化的队列与台账，重启守护进程后不会丢失。
- 任务页进度优先由 WebSocket 实时推送；仅当连接断开、页面可见且存在导入/运行中任务时，才每 4 秒串行轮询兜底。进度本身来自持久化的队列与台账，刷新页面或重启守护进程后不会丢失；断线重连与事件处理见 [11 · Web UI 与认证](docs/design/11-web-ui.md)。

### 4. 校验、重译与选版

- **全量校验**（可通过接口或审校页面触发）：逐条复检账目，按门禁规则把误判终态释放回 `no_translation`/`untranslated`，或标记 `needs_retranslate`；支持异步任务与进度/取消。
- **审校页**：集中处理 `needs_retranslate` 与其他需人工确认的条目；`retranslated` 且已有候选版本的条目可对比并选定最终译文。
- 门禁结果与状态语义以 [30 · 过滤与门禁](docs/design/30-filtering-and-gates.md)、[34 · 状态管理](docs/design/34-entry-state-management.md) 为准。

### 5. 导出、产物与删除

- **下载产物**：在任务行导出，格式与导入一致（JSON / TXT / ZIP，默认跟随任务格式）；同时登记到「产物管理」页，可在保留期内再次下载或删除记录。
- **删除任务**：未开始翻译的任务立即删除；正在导入的任务先取消导入再删除；已有译文的任务先生成可下载产物并登记到「产物管理」，约 5 分钟后由后台清理；正在运行的任务须先暂停并等待批次停止。操作不可撤销。
- 产物保留期默认 7 天（1–3650 天），在「产物管理」页设置；已过期产物后端不再返回。

### 6. 日志与审计

- **日志页**：查看运行日志（轮转文件与内存缓存），可切换日志级别；日志文件按大小同步轮转（默认单文件 10MB），已轮转文件超过 1 小时压缩，日志文件与审计记录保留期默认 30 天。详见 [10 · 日志与审计追溯](docs/design/10-logging-audit.md)。
- **审计页**：按参与者、动作、结果、任务、时间、关键词筛选审计记录，支持 CSV 导出。`audit_log` 记录导入/校验、译文与状态变更、术语操作、代理端点与订阅移除、人工操作等。

### 7. HTTP API 与命令行

所有接口挂在根路径下（**没有 `/api` 前缀**）。除 `/`、`/ui`、`/app`、`/web/*`、`/health`、`/readyz`、`/auth/login`、`/auth/session` 与 WebSocket 握手外，开启认证时都需要 `Authorization: Bearer <token>`：

```bash
# 登录获取令牌（默认 admin/admin，请先修改）
TOKEN=$(curl -s -X POST http://localhost:62163/auth/login \
  -H 'content-type: application/json' \
  -d '{"username":"admin","password":"admin"}' | node -pe 'JSON.parse(fs.readFileSync(0)).token')

curl -H "Authorization: Bearer $TOKEN" http://localhost:62163/tasks

# 探测会话（无需令牌）→ {"authEnabled":true,"authenticated":true}
curl http://localhost:62163/auth/session

# 退出登录：携带 Bearer 时删除该令牌；幂等返回 {"ok":true}
curl -X POST -H "Authorization: Bearer $TOKEN" http://localhost:62163/auth/logout
```

- Web 登录页：`GET /ui` 未登录时只显示登录表单（`POST /auth/login` 获取令牌后加载主界面）；页面启动先请求 `GET /auth/session`，认证开启且无有效令牌或任一 REST 请求返回 401 时回到登录页；退出登录按钮调用 `POST /auth/logout` 后清空本地令牌并重新加载。
- 实时推送（服务端已就绪，前端接通状态见上文）：先 `POST /auth/ws-ticket` 取一次性票据（60 秒有效），再连接 `/ws?ticket=<ticket>`。
- 端点总览、请求/响应结构、状态码与错误格式见 [12 · API 契约](docs/design/12-api.md)。

命令行工具（独立于 Web 流水线的轻量入口）：

```bash
# 逐行翻译 JSONL（每行含 idx 与 source/text），仅使用 GoogleFreeNode
pnpm cli run --input in.jsonl --output out.txt --db data/translate.sqlite [--profile config/profiles/default.json]

# 从 SQLite 按任务 ID 合并输出译文
pnpm merge --db data/translate.sqlite --task <taskId> --output out.txt
```

## 🐳 部署方式

### Docker

```bash
docker build -t transledger .
docker run -d --name transledger -p 62163:62163 \
  -e ADMIN_USER=ops -e ADMIN_PASS='请换成强口令' \
  -v transledger-data:/app/data transledger
```

或使用 Compose（含数据卷持久化）：

```bash
docker compose up -d --build
curl http://localhost:62163/readyz   # 就绪探针（含 SQLite 可达）
curl http://localhost:62163/health   # 存活探针
```

### PM2

```bash
pnpm build
pm2 start ecosystem.config.cjs   # 进程名 transledger-daemon，端口 62163
pm2 logs transledger-daemon
```

### 看门狗

```bash
pnpm build
pnpm watchdog   # node dist/runtime/watchdog/watchdog.js
```

更完整的部署、备份、反向代理与故障排查见 [19 · 部署与运维](docs/implementation/19-deployment.md)。

## ⚙️ 配置

全部通过环境变量注入（真实环境变量优先，见 [src/config/env.ts](src/config/env.ts) 与 [19 · 部署与运维](docs/implementation/19-deployment.md)）：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `62163` | 守护进程监听端口 |
| `DB_PATH` | `data/translate.sqlite` | SQLite 台账路径 |
| `LOG_PATH` | `data/daemon.log` | 运行日志文件路径 |
| `LOG_LEVEL` | 生产 `info` / 其他 `debug` | 运行日志级别 |
| `LOG_MAX_BYTES` | `10485760`（10MB） | 单日志文件大小上限，超限同步轮转 |
| `AUTH_ENABLED` | 开启（仅 `false` 关闭） | 是否启用登录鉴权 |
| `ADMIN_USER` / `ADMIN_PASS` | `admin` / `admin` | 管理员凭据；默认值会输出告警，请务必修改 |
| `PROXY_ENABLED` | `false`（仅 `true` 开启） | 代理池总开关初值 |
| `TRUST_PROXY` | `false`（仅 `true` 开启） | 是否信任反向代理的 `X-Forwarded-For` |
| `PROXY_IP_RATE_PER_SEC` | `10` | 代理出口 IP 限速（0 关闭） |
| `PROXY_IP_BURST` | `20` | 代理出口 IP 突发容量（正整数） |
| `NODE_ENV` | `development` | `development` / `production` / `test` |
| `TRANSLATE_MEM_LIMIT_MB` | `2048` | 翻译相关内存限额（MB） |
| `TRANSLATE_LOOP_MEDIUM_MS` / `TRANSLATE_LOOP_HIGH_MS` | `250` / `1000` | 事件循环延迟中/高压阈值（毫秒） |
| `TRANSLATE_MEM_PRESSURE_PCT` / `TRANSLATE_MEM_RELEASE_PCT` / `TRANSLATE_MEM_HOLD_PCT` | `80` / `65` / `60` | 内存压力、释放、保持阈值（%），参与全局并发调节 |

翻译节点、术语、全局并发数、代理阈值、日志级别与产物/日志保留期在控制台页面内维护并持久化到 `app_settings` 等表；代理设置采用「待应用快照」语义：保存只写快照，下一次翻译运行开始时统一生效。

## 🗂️ 目录结构

```text
src/
  domain/          纯逻辑：文本规则、术语、状态枚举、类型（无 IO）
  application/     应用服务：导入结算、翻译运行、调度、代理池、QA 门禁、队列
  infrastructure/  存储（SQLite 仓储与迁移）、翻译节点适配器、代理抓取、日志、WS 推送
  presentation/    HTTP 路由与静态资源服务、CLI
  runtime/         daemon 守护进程、watchdog
  config/          env 与 profile 加载
web/               控制台前端（TypeScript + Vite；源码在 web/src/）
docs/              分层文档：product / architecture / design / implementation / audits
tests/             单元与集成测试（Vitest）；端到端（Playwright）在 tests/e2e/
config/            默认配置（config/default.json）
data/              运行时数据：SQLite 台账、任务侧车文件、产物（默认位置）
```

## 🛠️ 开发与测试

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` | 开发模式启动守护进程（tsx 直跑） |
| `pnpm build` | 构建服务端（tsc）与前端（Vite → `dist-web/`） |
| `pnpm start` | 运行构建产物 `dist/runtime/daemon/server.js` |
| `pnpm lint` | ESLint + 三套 tsconfig 类型检查（main/test/web） |
| `pnpm test` | Vitest 全量测试 |
| `pnpm test:coverage` | 带覆盖率阈值的测试（CI 同款） |
| `pnpm test:e2e` | Playwright 浏览器回归（先构建并启动真实守护进程；需安装 Chromium） |
| `pnpm screenshots:readme` | 构建后启动临时服务并写入演示数据，生成 README 界面截图到 `docs/assets/screenshots/`（需 Chromium） |
| `pnpm cli` / `pnpm merge` | 命令行工具入口（见上文用法） |

2026-12-23（HEAD `6abda14` + 本次 README 截图脚本改动）本机实测：Vitest **110 个测试文件、1237 条用例通过**；`pnpm run lint`（ESLint + 三套 tsconfig）与 `pnpm run build` 通过；`pnpm screenshots:readme` 在隔离临时库中生成 5 张截图并完成清理。Playwright 端到端回归上一轮记录为 **13 个 spec、34 条用例通过**（2026-12-22，HEAD `e621eca` 工作树）。若在受限沙箱终端里 Vitest 报 `EPERM` 加载配置，请换用普通终端或放开进程创建权限（属于沙箱限制，不是用例失败）。

## 📚 文档地图

文档采用单一维护原则：每个主题只有一份现行权威文档，历史设计稿与审计报告只在归档中保留。

- [文档中心（索引）](docs/README.md)
- [系统架构、模块地图与功能追溯](docs/architecture/system.md) —— 当前系统全貌与代码地图
- [12 · API 契约](docs/design/12-api.md) —— 端点总览、鉴权与错误格式
- [11 · Web UI 与认证](docs/design/11-web-ui.md) —— 页面与交互
- [30 · 翻译过滤与质量门禁](docs/design/30-filtering-and-gates.md) —— 跳过规则、代码片段开关、门禁
- [31 · 术语管理规则](docs/design/31-glossary-rules.md) —— 抽取、作用域、继承与变更联动
- [32 · 代理池](docs/design/32-proxy-pool.md) · [33 · 翻译节点管理](docs/design/33-node-management.md) · [34 · 词条状态管理](docs/design/34-entry-state-management.md)
- [历史设计档案（合并版）](docs/audits/design-history-archive.md) · [架构审计归档](docs/audits/architecture-audit-archive.md)

## 👤 作者与协议

- 作者：**monon98**
- 协议：[MIT License](LICENSE) © 2026 monon98
