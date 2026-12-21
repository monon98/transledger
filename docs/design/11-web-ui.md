# 11 · Web UI 与认证

> 现状基线：2026-12-22（HEAD e621eca）

## 技术形态

- 前端为 **TypeScript + Vite**（不是原生 HTML/JS）：入口 `web/index.html` 与 `web/src/main.ts`，页面模块在 `web/src/pages/`，共享模块含 `api.ts`、`api-error.ts`、`async-lifecycle.ts`、`state.ts`、`ui.ts`、`task-view.ts`、`artifact-view.ts`、`audit-format.ts`、`log-format.ts`、`node-format.ts`、`proxy-format.ts`、`glossary-state.ts`、`retranslate-state.ts`、`review-state.ts`、`auth.ts`。`tsconfig.web.json` 为 ES2022 / ESNext / bundler，启用 `strict: true` 与 DOM、DOM.Iterable 库，`noEmit`。
- Vite 构建产物输出到仓库根 `dist-web/`；`src/presentation/http/static-web.ts` 从仓库根 `dist-web/` 读取并提供 `/ui`、`/app`、`/web/*`（优先 `cwd/dist-web`，不存在时回退到模块根下 `dist-web`），访问 `/` 返回 302 到 `/ui`。**不再从 `web/` 目录直接读取静态资源**。静态响应带 `ETag: size-mtime`、`If-None-Match` → 304、`Cache-Control: public, max-age=3600`、`Last-Modified` 与按扩展名的 `Content-Type`；`/web/*` 有路径穿越防护；入口缺失返回 404 `{error:'web app not found'}`，资源缺失返回 404 `{error:'not found'}`。
- 前端请求错误与异步生命周期：`web/src/api-error.ts` 提供 `ApiError`、`apiErrorFromResponse`、`assertApiSuccess`，`web/src/api.ts` 负责 HTTP 层结构化错误（契约详见 [12-api.md](12-api.md)「前端错误契约」）；写操作必须区分 HTTP 失败与 HTTP 200 业务失败。`web/src/async-lifecycle.ts` 提供两个无 DOM 依赖的基础能力：`RequestEpoch` 以递增 token 和 `isCurrent(token)`/`invalidate()` 防止旧请求回写当前页面；`RecurringPoller` 在每次轮询完成后才安排下一次，避免慢请求重叠，通过 `shouldPoll` 控制连接恢复、标签页隐藏、离开页面或无活跃任务时是否跳过，轮询抛错不会终止后续排期，`stop()` 后在途请求返回也不会重启。

## 页面清单（`web/src/pages/` 实际文件）

| 页面模块 | 路由/入口 | 说明 |
|---|---|---|
| `tasks.ts` | `#/tasks` | 任务列表、导入查看、启动/继续/重译、暂停、删除、产物下载；使用 `async-lifecycle` 与 `task-view`。 |
| `glossary.ts` | `#/terms` | 术语管理（增删改查、翻译/补译、重译受影响词条、`target_source` 展示与筛选）。 |
| `review.ts` + `review-state.ts` | `#/review` | 翻译审校与全量校验；使用 `ledger-shared.ts`。 |
| `retranslate.ts` + `retranslate-state.ts` | `#/retranslate` | 重译管理（待选择/需重译、找回旧译文、保留原文）。 |
| `artifacts.ts` | `#/artifacts` | 产物管理（筛选、分页、下载、删除、产物保留期设置）；规则函数在 `artifact-view.ts`。 |
| `nodes.ts` | `#/nodes` | 翻译节点管理（启停、优先级、全局并发数编辑）。 |
| `proxy.ts` | `#/proxy` | 代理池管理（订阅、端点、健康检查、待应用设置、刷新进度约每 700ms 轮询）。 |
| `logs.ts` | `#/logs` | 运行日志控制台（结构化查看、实时拉取、日志保留期/级别设置）。 |
| `audit.ts` | `#/audit` | 审计日志工作台（筛选、分页、详情、CSV 导出、自动刷新）。 |

另：`web/index.html` 内有 `#wsBanner`（实时连接断开提示，含刷新/忽略按钮）与 `#toast`（`role="status"`、`aria-live="polite"`）；`ledger-shared.ts` 为审校/重译共享逻辑。

## 页面行为现行细节

- **任务列表**：`#/tasks` 提供任务创建/导入、筛选排序、分页、启动/继续/重新翻译、暂停、暂停全部任务、下载产物与删除入口。导入工具栏有全局「过滤代码片段」勾选框（默认开启）：进入任务页时经 `GET /settings/code-filter` 同步服务端值；切换时 `POST /settings/code-filter {enabled}`，提交中禁用控件，成功按返回值回写并提示，失败回滚勾选并提示错误，不作为任务自带选项提交。搜索匹配任务 ID、名称/展示名、原始或中文状态；状态筛选与四种排序（最近创建优先、最早创建优先、按状态、按名称）和分页均为**本地计算**，不因输入关键词、切换状态/排序或翻页重复请求后端；改变筛选/排序自动回第一页，页码越界自动回夹，提供「重置筛选」，无匹配与无任务使用不同空态。启动按钮按服务端状态显示「开始翻译/继续翻译/重新翻译」，仅 `pending/paused/failed/done` 可用；暂停仅 `running` 可用；删除对运行中、`pending_delete`、已删除禁用；`pending_delete` 的跳转与管理入口禁用。每行分开显示任务 ID 与名称，进度列展示「已结算 完成数/总数」、无需翻译、保留原文、需重译、待选择、历史已采纳、运行中并行占用及翻译节点在途数，耗时列展示运行耗时（进行中标注）。「暂停全部任务」仅在当前列表含运行中任务时启用。
- **任务列表加载与反馈**：仅在本页加载与刷新，并发请求以最新序号为准、离开页面丢弃迟到响应。首次加载显示加载中，首次失败显示可读错误、错误空态与重试并禁用「暂停全部任务」；已有成功数据后的刷新失败保留旧行、筛选、排序和页码，明确提示当前显示上次加载的数据并提供重试，不伪装为空列表。操作提交期间锁定对应按钮并防重复点击；`{ok:false,error}` 业务失败按启动/暂停/删除/下载前缀显示错误 toast，不能当成功；成功后再强制刷新并以后端状态为准。暂停与暂停全部成功只提示已提交请求、将在当前批次完成后生效，不宣称任务已暂停。删除确认说明待翻译任务未开始翻译时立即删除、已有译文先生成产物再延迟清理；删除成功提示区分立即删除、已取消导入和加入约 5 分钟清理队列，延迟删除提示最终产物已登记到产物管理。
- **任务创建与导入**：任务默认名为「原文件名去扩展名 + `-YYMMDD.hhmmss`（本地时间）」，例如 `foo-261222.013000`（`src/application/task/task-name.ts`，前后端一致；无可用文件名时基名回退 `task`）；产物名由服务端按任务 ID 生成 `<id>.json` / `<id>.txt` / `<id>.zip`，不再是旧 UI 文案的 `{原始文件名}.zh`。zip 导入选 `.zip` 后走后端一层目录导入（见 [29-zip-import-export.md](29-zip-import-export.md)）；导入面板展示每文件解析报告，跳过/失败文件用 `.status-failed` 红色标识；`waitForImportCompletion` 约每 1200ms 轮询 `/tasks` 与 `/tasks/:id/progress`，导入完成事件 `task-imported` 亦被处理（当前 WS 连接现状见下文，轮询是实际兜底）。
- **翻译节点管理**：默认仅显示已启用的免费翻译节点，可切换显示全部（含禁用、付费、本地与未识别类型）；类型徽标中文化并保留原始 type，状态列展示启用/禁用、累计失败次数与中文失败类型、冷却剩余分钟，能力列展示批量与 NSFW 是否支持。priority 可编辑，提交前严格校验安全整数；保存中禁用控件，成功后使用返回节点回写并按 `priority DESC, id ASC` 重排，失败回滚已保存值并提示，刷新时保留焦点与未保存草稿，并显示加载/成功/错误状态、计数和重试入口。全局并发数同页编辑，前端校验 1–200 整数，保存失败保留草稿，成功回填规范值；后台仅在该页激活时刷新节点配置。节点新增/删除、健康检查、配额、限流调参不在 UI 能力内。
- **术语管理**：查看/新增/编辑/删除、keep/fixed 两态、翻译/补译（单条翻译显示阶段进度与已等待秒数并防重入；操作列固定译文编辑按钮为「修改译文」）、强制重译相关词条（确认后连同「无需翻译」条目一并强制标记）、冲突检测；不自动提升到全局；任务选择器过滤已删除/删除中任务。全局与任务术语按作用域独立存储，任务级变更只影响该任务，全局变更影响未保有同名任务级术语的任务。术语新增/修改/删除/翻译等变更写 `glossary.*` 审计，联动默认跳过人工台账条目并在响应 `skippedManual` 返回；`no_translation` 的自动联动与「不翻译」幂等跳过，人工强制重译（`retranslate-affected`）需显式确认并传 `includeNoTranslation`；需要纳入人工条目时二次确认后传 `includeManual`。术语页译文下方展示 `target_source`/`target_node_id`（人工译文/自动译文 + 实际翻译节点）及人工确认时间 `reviewed_at`；列表支持 `targetSource=manual|auto` 来源筛选；「一键翻译」默认跳过 `target_source='manual'`，仅勾选「覆盖人工译文」并确认后传 `overwriteManual=true`；批量补译只处理空 `fixed`，不覆盖已有译文；修改/删除/翻译/重译联动跳过人工台账时，toast/确认提示和异步进度展示 `skippedManual` 跳过数量，`retranslate-affected` 可在二次确认后传 `includeManual=1` 强制纳入。
- **翻译审校**：对比原文/译文，可按任务、状态、原文/译文关键词及正则筛选；后端分页并显示当前筛选条数、本任务各状态计数与页码，分页回包缺少筛选条件时回退旧数组客户端过滤，页码越界自动回夹。行操作含设为需重译、设为翻译完成、保留原文、修改译文、找回旧译文（有备份时），`no_translation` 条目隐藏「不翻译」按钮，但仍可翻译或修改译文，或经确认强制设为需重译；任务选择器过滤已删除/删除中任务。批量操作仅处理当前页，明确提示默认跳过人工词条；保留原文提示按实际备份结果显示可找回或无法恢复。手动修改在带焦点陷阱的对话框内完成，有未保存改动时既有「未变化」校验，保存中禁用控件并显示错误；关闭确认框、出错或竞争请求回到旧任务时不报假成功。请求按任务序号与 AbortController 丢弃过期响应，后台 5 秒刷新不重建同任务下拉选项、不打断已聚焦的筛选框或编辑中的草稿。行内「翻译」并发请求已启用节点候选并展示实际返回的候选与缺失节点，超时/离页/打开其他编辑时可取消浏览器等待，迟到结果不覆盖当前对话框。全量校验支持异步进度、预计剩余时间和取消；后台任务单飞，进度获取失败保留可重试提示。去重后的后台刷新仅在本页且标签页可见时运行，离开即停止。批量「设为需重译」默认跳过人工词条（`origin='manual'`/`state_reason='manual_keep'`），提示跳过数量；勾选「含人工词条」并二次确认后传 `includeManual=true` 给 `POST /ledger/batch-retranslate`。翻译审校状态使用全局状态集（未翻译/翻译完成/需重译/待选择/无需翻译/保留原文/翻译失败）。
- **重译管理**：仅展示待选择与需重译词条（已完成采纳的重译词条不再出现），任务选择器过滤已删除/删除中任务。列表走后端分页，跨页保持「待选择在前、需重译在后」并由 `stateCounts` 给出各组全量数量（不等同当前页数量）；当前页在操作/刷新后变空或总数减少时自动回夹到有效页，删除/重译等操作后保留同一任务的页码与已展开对比（对比目标仍在当前页时自动恢复）。顶部操作栏标题与提示明确「启动任务翻译」会启动整个任务队列（可能处理队列中全部待处理词条，不只当前词条）；设为需重译/启动任务失败区分业务失败与 HTTP 错误，不显示假成功。加载失败显示原因与重试入口并保留已显示的数据；后台刷新保留表单焦点，加载中不清空旧数据。保留原文确认会说明：先用最新一条非空候选或旧译文建立单条备份，再清除候选；无可用备份时明确告知无法找回，找回旧译文经 `restore-backup` 恢复为人工采纳译文。历史口径曾为「展示需重译/待选择/有历史版本」，现行已改为上述只列待选择与需重译。
- **产物管理**：页面 `#/artifacts`，按当前保留期展示未过期的最终产物；表格提供产物文件名/源文件名与 ID、任务名与任务 ID、类型及目标语言、大小、创建与到期时间、剩余约数和可下载/文件缺失/已过期状态；文件缺失或过期时禁用下载。支持搜索文件名、产物 ID、任务名或任务 ID，按类型（全部/JSON/TXT/ZIP/其他）筛选及「清空筛选」，筛选条件不持久化；每页 10/20/50/100 条，支持首页/上一页/页码/下一页/末页、越界页码自动修正、刷新、加载状态、失败保留旧数据并可重试。每页条数与类型偏好保存到 `localStorage('translate.artifactsPrefs.v1')`，刷新和重新进入页面后恢复。产物保留期设置位于产物管理：仅接受 1–3650 的整数天数，前端校验并显示中文错误，保存时禁用控件、成功提示并重新加载列表，失败保留输入并可重试；聚焦编辑中的保留期草稿不会被后台列表刷新覆盖。删除产物前需确认，若同一文件仍被其他记录引用则保留共享文件，否则删除文件与记录；任务删除仅清理任务归档与工作目录，不会顺带删除这里的最终产物。产物大小显示 B/KB/MB，下载链接使用 `download` 属性。
- **运行日志**：默认筛选当天并自动筛选日期变化，可切「全部日期」；关键词（最长 200 字符）、最低级别筛选与「仅错误」快捷切换；结构化渲染 Pino 日志（本地时间含毫秒、级别、消息、可展开字段、复制原文、非 JSON 原文回退），统计本页级别数并支持失败重试、过期请求保护；每页 20/50/100 与翻页，页码越界自动修正；偏好持久化到 `localStorage('translate.logsPrefs.v1')`（旧 `logSearch`/`logLevel` 回退）。手动刷新会停止实时模式；可选「实时日志」（默认关），仅停留本页且标签页可见时每 3 秒拉取最新匹配记录，离开或隐藏即停止、返回恢复；保留期与写入日志级别设置位于本页，降低保留期需确认。详见 [10-logging-audit.md](10-logging-audit.md)。
- **审计日志**：操作历史工作台。按本地日期分组的六列表格（时间/操作者/动作/目标与任务/结果/备注），时间含毫秒、本地时区说明、保留期与完整时间提示；操作者/动作/结果/备注字段中文化，未知值保留原样；长目标可点击回填关键词，任务 ID 可点击回填任务筛选；备注默认摘要，行内展开显示中文详情或原始文本回退，可复制原值。筛选支持关键词、任务 ID、操作者（人工/系统）、动作、结果、起止日期，可重置；每页 20/50/100 并翻页；筛选与每页条数存 `localStorage('auditFilters')`（页码不持久化，刷新回第一页）。支持导出当前筛选 CSV、失败保留旧数据并显示错误/重试、加载状态与 `aria-live` 状态；仅在本页加载与刷新，可勾选 15 秒自动刷新，离开页面或标签页隐藏时停止，返回后恢复。
- **任务删除**：导入中的任务先取消导入再立即删除，返回 `deleted:true, immediate:true, cancelledImport:true`；`pending` 且 `countLedgerDoneByTask === 0`（尚无已结算/已翻译词条）时立即物理删除，返回 `deleted:true, immediate:true`；其余任务（已暂停、失败、完成、已取消，或 `pending` 但已有译文）先原子标记 `pending_delete`（`delete_after` 约 5 分钟后），随后尽力只导出最终 **JSON** 产物并登记到产物管理，返回 `{ok:true, pendingDelete:true, exported, deleteAfter, message}`。运行中任务不可直接删除，必须先暂停并等待当前批次停止；`pending_delete` 不可再次启动或删除。任务清理只删除 `data/tasks`、`data/work` 下的任务归档/工作目录，不删除最终产物文件；导出失败也不取消已完成的删除标记。具体响应与竞态见 [12-api.md](12-api.md)。
- **代理池管理**：顶部集中放置设置区（池策略、自动刷新、健康与休眠探测），默认只读，点击「编辑设置」后全部设置控件一起变为可编辑，可取消并恢复已加载的有效值。保存前前端校验全部字段并一次列出错误，非法时不发请求；校验通过后用一次 `POST /proxy/settings` 原子保存为待应用快照，**下次开始翻译（`POST /tasks/:id/run`）才统一生效**，页面显示待应用提示。代理启用开关独立即时保存（`POST /proxy/enabled`）。订阅、代理端点、设置、健康导航与区块折叠（状态本地持久化）；订阅列表展示代理端点数/激活数/失败次数/上次刷新/状态；单订阅刷新、删除（保留代理端点并置为无上游）；「手动添加端点」区块填写主机、端口、HTTP/SOCKS5 协议及可选用户名/密码，前端按与后端相同规则校验后调用 `POST /proxy/add-endpoint` 直接写入全池，成功清空表单并提示新端点默认未激活、可在全池中启用，失败保留输入并显示真实原因，提交期间防重复且按钮显示「添加中…」；全池/备选池展示协议与凭据状态、健康/降级/失效/休眠探测、延迟（未测或毫秒）、优先级、Ping 失败次数与上游订阅，全池支持关键词和状态筛选；翻译失败类型展示于翻译审校；重译优先使用与上次不同的翻译节点。
- **放置约定**：日志保留期设置位于运行日志页；代理启用开关单独成行；代理设置统一位于代理页顶部；「刷新全部订阅」位于订阅链接池区块；健康检查位于备选池区块并基于备选池延迟、不足时从全池补充。
- **重试/重译完成提醒**：从翻译审校（`review.ts`）与重译管理（`retranslate.ts`）发起重试/重译时登记 `notifyTaskId` / `notifyKind`，处理 WS `task-done` / `task-failed` 后弹专门提醒「重试/重译已完成」（与通用翻译完成 toast 区分）。任务列表页自身不发起该登记；重译按钮跳转到 `#/retranslate`。当前 WS 连接现状见下，提醒只在 WS 事件实际到达时触发。
- **术语/审校交互补充**：翻译审校与重译管理对存在旧译文备份的词条展示「找回旧译文」按钮：确认框预览旧译文，确认后经 `restore-backup` 恢复为人工采纳译文；保留原文提示按实际备份结果显示旧译文/最新候选已备份可找回，或未找到可备份内容无法找回。术语管理为空时跳过术语门禁判断，避免误判。

## 实时推送（WebSocket，非 SSE）

- **服务端**：`GET /ws` 是 WebSocket 路由（`src/presentation/http/routes.ts:111-120`）；**不存在 SSE `/events`，没有事件回放/重连补发**。连接建立后立即发送 `{type:'hello'}`；`src/presentation/http/ws-push.ts` 约 :10-20 每 3000ms 向所有已连接客户端广播 `{type:'progress', tasks, nodes, ts}`。任务导入/完成等事件（`task-import-progress`、`task-imported`、`task-created`、`task-done`、`task-failed` 等）由对应路由/运行时广播；**不推送日志流**。
- **认证握手**（认证开启时）：先带 `Authorization: Bearer <token>` 调 `POST /auth/ws-ticket` 取 `{ticket, expiresIn:60}`；ticket 为 32 字节随机十六进制串，60 秒 TTL、一次性，`consumeWsTicket` 后立即失效。随后连接 `ws(s)://<host>/ws?ticket=<ticket>`（`/ws` 不在匿名白名单，`?token=` 与 WS 上的 Bearer 已移除；无/无效/过期 ticket 返回 401 `{error:'unauthorized'}`）。认证关闭时 `/ws` 不需要 ticket。
- **客户端实现**（`web/src/main.ts:627-807`）：`fetchWsTicket()` 调 `POST /auth/ws-ticket`；`connectWs()` 用 `?ticket=` 构造 `new WebSocket`。`onopen` 置 `state.wsConnected = true` 并隐藏 `wsBanner`；`onmessage` 处理 `progress`（触发 `scheduleLoadAll`）、`task-import-progress`、`task-imported`、`task-done`/`task-failed` 等事件；`onclose` 置 `wsConnected = false`、显示 `wsBanner`；若尚未打开过则清除 ticket 并立即重试一次（`retried` 防无限快速重试），否则 3000ms 后重连，异常路径同样 3000ms 重试。
- **HEAD 现状（静态核对，未浏览器实测）**：`web/src/main.ts` 中 `connectWs` 只有定义（约 :637）和重连处的自引用（约 :799-804），整个文件**没有首次调用 `connectWs()`**；`state.wsConnected` 初始为 `false`。因此当前页面不会实际建立 WebSocket，也收不到服务端事件/进度推送；任务页在存在活跃任务且 `!state.wsConnected` 时由 `tasksFallbackPoller`（约 :813-818）每 4000ms 轮询兜底，导入进度由 `waitForImportCompletion` 约 1200ms 轮询兜底，其余页面按进入页面/手动刷新加载。ticket 轮换与 3 秒断线重连代码已存在，但需先补上首次连接调用才会生效。
- 实时推送仅承载任务、翻译节点与进度状态；日志由运行日志页按需拉取（见 [10-logging-audit.md](10-logging-audit.md)）。

## 认证（默认开启，env-gated）

- `AUTH_ENABLED`：`src/config/env.ts:27-32` 为 `optional().transform(v => v !== 'false')`，即**未设置/空/任何非 `'false'` 值都开启认证**；仅精确字符串 `AUTH_ENABLED=false` 关闭。旧文档"认证默认关闭"已过时。
- 默认账号密码：`ADMIN_USER` 默认 `admin`、`ADMIN_PASS` 默认 `admin`（明文默认值，启动时若仍为默认会打印告警）；生产环境必须显式设置强密码。
- 登录：`POST /auth/login {username,password}` → `{token, expiresAt}`；错误凭据 401 `{error:'invalid credentials'}`。按来源 IP 限制尝试：15 分钟窗口内累计 10 次失败返回 429 `{error:'too many attempts'}` 并锁定该 IP 15 分钟（`TRUST_PROXY` 开启时按 `x-forwarded-for` 首个 IP 识别；否则按连接 remoteAddress）。token 为 32 字节随机十六进制串，仅存进程内存 `Map`，TTL 24 小时，**进程重启失效**；过期/清理后的 token 401。前端登录后把 token 存 `localStorage('authToken')`，后续请求与 `ws-ticket` 均带 `Authorization: Bearer <token>`。
- **前端现状（无登录页）**：`web/src/auth.ts:13-29` 的 `ensureAuth()` 在无 token 时直接用硬编码的 `{username:'admin', password:'admin'}` 调 `/auth/login`；`web/src/api.ts:58-65` 在请求 401 时清 token 后由 `ensureAuth()` 自动重试一次。`web/index.html` 与 `web/src/` 没有用户名/密码输入界面、错误提示或退出登录入口。因此修改 `ADMIN_PASS` 后浏览器自动登录会失败且无从输入；登录页面与退出登录列为待办，见 [product/19-future-optimizations.md](../product/19-future-optimizations.md) A2。
- 白名单（认证开启时匿名可访问）：`/`（302→`/ui`）、`/health`、`/readyz`、`/ui`、`/app`、`/web/*`、`/auth/login`。`/ws` 不走普通白名单，由 `?ticket=` 一次性票据认证；`POST /auth/ws-ticket` 本身需要 Bearer。其余所有 REST 端点要求 `Authorization: Bearer <token>`，不匹配/过期返回 401 `{error:'unauthorized'}`。`/auth/login`、`/auth/ws-ticket` 属于认证路由文件，共 2 条。
- **限制/安全**：单管理员、无多用户/角色/权限模型；token 为内存态随机串、重启失效；默认 `admin/admin` 仅适合本地开发，生产务必覆盖；ticket 60 秒一次性并在消费后删除。认证关闭仅应通过显式 `AUTH_ENABLED=false`。

## 未实现 / 已移除 / 限制

- **调试模式未实现**：没有「debug 开关 + 每阶段人工卡点（继续/跳过/终止）」的 UI 或后端控制端点；前端只有运行日志的最低级别可切到 `debug`。`checkpoint` 仅用于 WAL/导入断点等内部恢复，不是人工阶段卡点（见 [system.md](../architecture/system.md)）。
- **增量匹配预览未实现**（无对应 UI 与路由）；旧的"原生 HTML/JS"、"从 `web/` 读取静态资源"、"SSE `/events`"、"每阶段卡点"说法均已删除或标注为历史。
- 认证默认开启；不要再按「默认关闭」部署或写客户端。API 完整契约见 [12-api.md](12-api.md)。
