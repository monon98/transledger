# 32 · 代理池

现状基线：2026-12-23（HEAD c6f8040 + 代理/账本路由续拆工作树）

> 本文是代理池域的**单一权威入口**：上半部分（§0 概览）一页看懂全链路；下半部分（§1–§6 详细）按代码事实逐层展开。
> 旧文档中与代理池有关的段落已被本文取代，判据与默认值以本文与代码为准（多处旧默认值已过期，见 §3、§5）。
> 维护约定（2026-12-13）：代理池主题全局只维护本文一份；后续新增订阅/健康/调度集成规则只补本文对应层，不再回写旧文档。
> 代码锚点：池 `src/application/proxy/proxy-pool.ts`、纯函数订阅解析 `src/application/proxy/proxy-subscription-parser.ts`、路由入口 `src/presentation/http/routes/proxy-routes.ts` + 实现 `routes/proxy/proxy-state.ts`、`proxy-runtime.ts`、`proxy-core-routes.ts`、`proxy-subscription-routes.ts`、持久化 `src/infrastructure/storage/repositories/proxy.ts` + `migrations.ts`、调度集成 `src/application/translation/run-translation.ts`、UI `web/src/pages/proxy.ts`。

## 0. 概览：一页看懂代理池

```mermaid
flowchart TD
    A[订阅 URL / 本地 Clash YAML 导入] --> B[全池 endpoints<br/>host+port+protocol 去重]
    M[代理页「手动添加端点」] --> B
    A --> C[订阅表 subscriptions<br/>failCount / lastError]
    C -- 定时或手动刷新 --> D{刷新成功?}
    D -- 是 --> B
    D -- 否 --> E{failCount ≥ 订阅失败移除阈值?}
    E -- 是 --> F[移除订阅<br/>端点保留, upstream 置空]
    E -- 否 --> C
    B --> G[定时 / 手动 Ping 健康检查<br/>http://host:port, 5s]
    G --> H[备选池 active=true<br/>按 healthy+latency 裁剪至 maxActive]
    H --> I[pick: healthy 且 active 优先<br/>延迟排序 + round-robin]
    I --> J[认领批次整批共用该代理<br/>失败只换翻译节点]
    J --> K[翻译运行]
```

| 层 | 回答的问题 | 代码 | 详细节 |
| --- | --- | --- | --- |
| 数据模型 | 端点/订阅/设置存什么？ | `migrations.ts`、`repositories/proxy.ts`、`proxy-pool.ts` 类型 | §1 |
| 订阅管理 | 怎么导入、刷新、删除、自动移除？ | `createProxyPool` 订阅函数、`routes/proxy/proxy-subscription-routes.ts` 订阅端点 | §2 |
| 健康检查 | 怎么 ping、降级、移除、补齐备选？ | `healthCheck` / `finalPing`（`proxy-pool.ts`） | §3 |
| 调度集成 | 代理怎么供翻译运行？ | `run-translation.ts` 认领与失败循环 | §4 |
| 配置项 | 默认值与何时生效？ | `routes/proxy/proxy-core-routes.ts` settings 校验 + `proxy-state.ts` 待应用快照、池默认值 | §5 |
| UI | 代理页怎么展示与编辑？ | `web/src/pages/proxy.ts`、`web/src/utils.ts` `epStatus` | §6 |

## 1. 详细：数据模型

三张表（`migrations.ts` 建表 + 后补列迁移），仓储为 `repositories/proxy.ts`（`clearProxyTables` / `insertProxyEndpoint` / `insertProxySubscription` / `listProxyEndpoints` / `listProxySubscriptions`）；`proxy_settings` 读写走 `repositories/settings.ts` 的 `getProxySetting` / `setProxySetting`。

### 1.1 `proxy_endpoints`（全池端点）

| 列 | 类型/默认 | 说明 |
| --- | --- | --- |
| `id` | TEXT PK | Clash 条目 `name`，缺失时 `host:port`；手动添加端点生成 `manual-<protocol>-<host>-<port>`（非法字符替换为 `-`，与已有 id 冲突时追加 `-2`、`-3` 等后缀） |
| `host` / `port` / `protocol` | TEXT / INTEGER / TEXT | `protocol` 仅 `http` / `socks5`（`type==='socks5'` 才为 socks5，其余归 http） |
| `healthy` | INTEGER DEFAULT 1 | 健康标志（0/1） |
| `latency` | INTEGER DEFAULT -1 | 最近 ping 延迟 ms；-1 = 未测/失败（排序视作 99999） |
| `last_check` / `last_success_at` | INTEGER DEFAULT 0 | 最近检查 / 最近 ping 成功时间（epoch ms） |
| `fail_count` | INTEGER DEFAULT 0 | 与 `ping_fail_count` 同步写入（`failCount = pingFailCount`） |
| `ping_fail_count` | INTEGER DEFAULT 0 | 连续 ping 失败次数 |
| `priority` | INTEGER DEFAULT 100 | 每次 ping 失败 -20（下限 0），成功重置 100 |
| `active` | INTEGER DEFAULT 0 | 是否在备选池（备选数上限 `maxActive`） |
| `upstream_subscription` | TEXT NULL | 上游订阅 **id**（旧 URL 数据启动时按 url/id 匹配后归一为 id） |

### 1.2 `proxy_subscriptions`（订阅表）

| 列 | 类型/默认 | 说明 |
| --- | --- | --- |
| `url` | TEXT **PRIMARY KEY** | 订阅 URL（主键仍是 url；`id` 为后补列） |
| `id` | TEXT | 生成 UUID，或导入时指定；端点 `upstream_subscription` 指向它 |
| `fail_count` | INTEGER DEFAULT 0 | 连续刷新失败次数，成功清零 |
| `last_refresh_at` | INTEGER DEFAULT 0 | 最近一次刷新尝试时间（成功/失败都更新） |
| `last_error` | TEXT NULL | 最近失败的真实错误信息 |
| `status` | TEXT DEFAULT `'active'` | `active` / `failing` / `removed` |
| `removed_at` | INTEGER NULL | 自动移除时间（移除后该行即从内存与表清表重写中消失，见 §2.3） |

### 1.3 `proxy_settings`（键值设置）

`key TEXT PK, value TEXT`（均为字符串，数字由代码 `Number()` 还原）。启动时逐键恢复到池，写盘键共 12 个：`enabled`、`max_parallel`、`max_active`、`refresh_interval_ms`、`auto_refresh`、`ping_interval_ms`、`max_proxy_retries`、`ping_degraded_threshold`、`ping_unhealthy_threshold`、`ping_remove_threshold`、`subscription_fail_remove_threshold`、`pick_strategy`（`routes/proxy/proxy-state.ts` `save`，`:100-124`）。

### 1.4 持久化方式

- 内存 `endpoints / subscriptions / settings` 为运行时状态；所有变更经 `saveProxy()` **全量写穿**：清三表后按当前内存整表重写（无增量更新）。
- 启动恢复顺序：先读 `proxy_settings`（逐键，缺失走池默认值）→ 端点 → 订阅（回填全部元数据）→ 端点上游按 url/id 归一为订阅 id → 按 `maxActive` 裁剪激活池。两张空表时一次性迁移旧 `data/proxy.json`（端点、订阅、enabled）并立即 `saveProxy()`。

## 2. 详细：订阅管理

### 2.0 手动添加端点

- `POST /proxy/add-endpoint` `{host, port, protocol, username?, password?}` 直接向全池添加一个不依赖订阅的端点，不创建订阅记录，也不参与订阅刷新或随订阅删除。成功返回 `{ok:true, endpoint, total}`：`endpoint` 与 `GET /proxy` 同口径净化，只含 `hasCredentials`、不含 `username/password` 明文；`total` 为全池当前端点数。新增后立即 `saveProxy()` 全量落盘，重启后仍存在。
- 校验在池的 `addManualEndpoint` 中执行，非法输入返回 `{error}` 且不改池、不落盘：`host` 去首尾空白并转小写，只接受合法主机名、IPv4 或方括号包裹的 IPv6（不接受协议、端口、路径、下划线或空标签；空主机提示填写）；`port` 必须是 1–65535 的整数；`protocol` 仅 `http` / `socks5`；`username/password` 为非空字符串时保留、空字符串视为未提供，密码不得脱离用户名单独提供。与已有端点 `(protocol, host, port)` 重复（host 不区分大小写）返回含已有端点 id 的错误，不覆盖原端点。
- 新端点初始状态与导入一致：`healthy=true, latency=-1, lastCheck=0, lastSuccessAt=0, pingFailCount=0, failCount=0, priority=100, active=false, upstreamSubscription=null`，带凭据时同时保存 username/password（与导入共用 `proxy_endpoints` 明文列，不回传明文）；因此新端点默认只进入全池，不自动激活到备选池，后续经全池「启用」或健康检查补齐参与调度。生成 id 若与已有端点冲突会追加序号，不能用 id 判断端点来源。

### 2.1 导入

| API | 行为 |
| --- | --- |
| `POST /proxy/import-url` `{url}` | 路由层 `fetchSubscription` 拉取（30s 超时）→ `addSubscription(url)` → 解析订阅内容导入；失败返回 `{error}`，同时把订阅记为 `failCount+1/failing/lastError` 并落盘，便于在订阅表看到失败原因 |
| `POST /proxy/import` `{yaml, subscriptionUrl?}` | 本地订阅文本导入（Clash YAML 或 base64/明文代理端点 URI 列表）；带 `subscriptionUrl` 时先登记订阅，端点上游指向其 id；解析失败返回 `{error}` 并移除本次新建的订阅 |

导入解析（`importYaml`）：按 `(host, port, protocol)` 去重——已存在端点**保留全部状态**（healthy/latency/pingFailCount/priority/active 等不重置），仅当其 `upstreamSubscription` 为空时回填本次上游；新端点初始 `healthy=true, latency=-1, priority=100, active=false, pingFailCount=0`（即导入即进全池、不自动进备选，备选由 §3 健康检查补齐）。支持三种订阅内容：Clash YAML（`proxies` 数组，数字型 `username`/`password`/`name`、大小写不统一的 `type` 会归一为字符串/小写）、base64 编码的代理端点 URI 列表、明文代理端点 URI 列表（`http://`、`socks5://`、`socks://`，`socks` 归一为 `socks5`）。Clash YAML 中无 `server`/`port` 的条目及不支持的协议（`type` 非 `http`/`socks5`，如 vless/vmess/trojan/ss/hysteria2）逐条跳过而不使整份订阅失败；代理端点 URI 列表中的不支持协议同样跳过。若最终没有任何可用 http/socks5 代理端点，会抛出可读错误（仅支持协议时列出 `协议×数量`，如 `ss×4`），不再直接暴露 Zod 原始校验 JSON；不需要 Clash 客户端，程序直接解析订阅内容并直连代理服务器。

### 2.2 刷新语义（双查找）

- 单订阅：前端传 `{id, url}`（`web/src/pages/proxy.ts` 刷新按钮带 `data-id`/`data-url`）；后端取 `url` 字段调 `refreshSubscription(url)`，池内先按 url 查找、找不到再按 id 查找（`findSub ?? findSubById`），以查到的订阅真实 URL 拉取（前端传 id 也能命中）。查不到订阅时按传入值直接拉取并登记为新订阅。
- 成功：导入端点（去重保留状态同 §2.1），订阅 `failCount=0、lastError=null、status='active'`、`lastRefreshAt` 更新，并清除该 URL 的最近刷新失败记录；`POST /proxy/import-url` 成功时同样重置这些订阅字段。
- 失败：`failCount++`、`lastError` 记真实错误、`status='failing'`、`lastRefreshAt` 更新；`refresh-subscription` 无论是否达阈值都返回失败（`{error, lastError, failCount, removed, removedSubscriptions}`，失败也已 `saveProxy()` 落盘）。达 `subscriptionFailRemove` 自动移除时 `removed:true`，`error` 为「已达失败阈值自动移除订阅：<真实错误>」，前端提示失败原因并重载列表，不再提示成功；单订阅刷新触发的自动移除同样写审计 `subscription_auto_removed` 与日志。
- 全部刷新：`POST /proxy/refresh` 无 `url` 时 `refreshAll` 逐个刷新并在末尾跑一次健康检查；`refreshInProgress` 守卫防重叠（重叠请求返回 `{error,busy:true,refreshProgress}`）。`refreshProgress` 记录 `{active,total,completed,currentUrl,startedAt,finishedAt}` 并经 `GET /proxy` 暴露，前端刷新全部按钮防重入、禁用并轮询展示进度；返回 `failures:[{url,error,failCount,removed}]`，部分或全部订阅失败时前端错误 toast 展示失败 URL/原因/自动移除数。刷新后统一 `saveProxy()` 并对自动移除的订阅写审计与日志。

### 2.3 删除与自动移除

- 人工删除 `POST /proxy/remove-subscription` `{url, removeEndpoints?}`（前端传 `{id, url}` 同值）：按 url 或 id 定位并移除订阅行；其端点 `upstreamSubscription` 置 `null` **保留端点**（默认）。`removeEndpoints=true` 时连同受影响端点一并删除。写审计 `subscription_removed`，返回受影响端点数。
- 自动移除：刷新失败使 `failCount ≥ subscriptionFailRemove`（默认 **5**，见 §5） → 立即移除该订阅行（端点同上置空、不删端点），路由层在刷新/定时刷新后检出被移除 URL，写审计 `subscription_auto_removed` 并记日志（含移除前元数据快照）。
- 订阅计数：`GET /proxy` 的 `sortSubs` 按端点 `upstreamSubscription === id || === url` 双口径派生 `endpointCount`（兼容旧数据）。

### 2.4 定时自动刷新

两个独立定时器（`routes/proxy/proxy-runtime.ts` 的 `runPingLoop` `:20-37` / `runRefreshLoop` `:40-59`，由 `start` `:113-116` 各以 `setTimeout` 启动并自重臂）：

- 订阅刷新：`enabled && autoRefresh` 才执行 `refreshAll`；间隔 `refreshIntervalMs`（池当前值，被待应用快照延迟到下次 run，见 §5）。`autoRefresh` 与刷新间隔归入代理页顶部的统一设置区，随编辑态启用/禁用并一起原子保存；代理启用开关 `proxyToggle` 是唯一独立即时保存的控件。
- Ping：`enabled` 才执行 `healthCheck`；间隔 `pingIntervalMs`（同上待应用语义）。两路均完成后 `saveProxy()` 落盘。

## 3. 详细：Ping 健康与降级移除

触发：手动 `POST /proxy/health`、定时 ping 循环、每次全量刷新末尾（`refreshAll`）。单次 ping 为 `fetch(http://host:port)`，超时 **5s**（注意：HTTP GET 可达性只是近似信号，可达失败不必然代表代理不可用）。

### 3.1 阈值与失败处理（默认值已核对代码，旧文档 3/5/7/3 已过期）

池默认阈值对象（`createProxyPool`，启动恢复各键缺失回退同值）：`pingDegraded=3`、`pingUnhealthy=6`、`pingRemove=9`、`subscriptionFailRemove=5`。

| 事件 | 处理 |
| --- | --- |
| ping 失败 | `pingFailCount++`（同步 `failCount`）、`priority=max(0, priority-20)`、`latency=-1`、更新 `lastCheck` |
| `pingFailCount ≥ pingDegraded`（3） | 移出备选池（`active=false`） |
| `pingFailCount ≥ pingUnhealthy`（6） | 标记不健康（`healthy=false`） |
| `pingFailCount ≥ pingRemove`（9） | 执行兜底 ping（10s 超时，见 §3.2） |
| ping 成功（任意阶段） | **全量重置**：`healthy=true、pingFailCount=0、failCount=0、priority=100、latency=实测ms、lastSuccessAt/lastCheck=now`（备选补齐时另置 `active=true`）。翻译请求成功不重置 ping 统计 |

端点状态文案（`epStatus`，`web/src/utils.ts`）：`healthy && priority ≥ 60` → 健康；`priority > 0` → 降级；否则 → 失效（UI 另以 ✓/✗ 显示 `healthy`）。

### 3.2 兜底 ping 与休眠退避（不物理删除）

达 remove 阈值的端点立即 `finalPing` 一次（`http://example.com/`，10s）：成功 → 同上全量重置并 `active=true`；失败 → 不删除，调用 `markDormant` 转为休眠（`active=false、healthy=false`，`probeAttempts` 递增，`probeAfter = now + min(24h, 30min × 2^(attempts-1))`，`dormantSince` 首次记录）。`healthCheck` 每轮调用 `probeDormant()`，最多取 3 个到期（`probeAfter <= now`）休眠端点直连探测（`http://host:port`，5s）：成功则重置健康统计、清空休眠字段并在备选池未满时重新激活（满员只恢复健康不激活）；失败继续退避。休眠端点不参与备选池补齐（`refill` 跳过 `probeAfter != null` 的项），但仍保留在全池。端点记录只经手动 `delete-endpoint`、`remove-subscription` 且 `removeEndpoints=true`、或订阅刷新合并不再出现的条目移除；Ping 阈值路径不删行。`removedEndpoints` 是兼容历史字段，现行代码从未向其 `push`；ping 循环/健康检查路由只读取并清空它（旧语义已不存在）。

### 3.3 备选池补齐与裁剪

`healthCheck` 流程：先把 `active` 裁剪至 `maxActive` → 并行 ping 全部备选 → 备选不足时循环补齐：从非 active 且本轮未测端点中按 `latency 升序（-1 视作 99999）、priority 降序、pingFailCount 升序`取前 `need` 个 ping，成功者激活并重置（失败按 §3.1 继续计量，达阈值同样兜底移除）→ 最终再按 keep 集（`healthy` 优先、`latency` 升序取前 `maxActive`）裁剪。

排序：全池与备选池统一 `healthy 降序、priority 降序、latency 升序`（未测/失败 latency 视作 99999）。

## 4. 详细：与调度集成

- **先选代理、后选翻译节点**（`run-translation.ts` 认领）：每批认领时先 `proxyPool.pick()`（启用时），整批共用这一个代理（注入为 `TranslateRequest.proxy {host, port, protocol}`，适配器不支持时忽略该字段）；再按优先级 `pickNode` 选翻译节点（避开上次翻译节点）。无可用代理时回退直连（`batchProxyArg=null`）。
- `pick()` 规则（`proxy-pool.ts` `:699-712`）：禁用返回 `undefined`；候选先取 `healthy && active`，为空才回退全部 `healthy`，再为空返回 `undefined`；在飞软门控优先保留 `inFlight < maxParallel` 的端点，全部达上限时回退全集；`fastest` 取 latency 最小者（不推进 rrIndex）；`round_robin` 按候选现有顺序轮取；默认 `latency_rr` 先按 latency 升序（-1 视作 99999）排序再轮取。也可单独 `POST /proxy/pick` 试取。
- **失败只换翻译节点、不换代理**（现行代码注释与实现一致：`fixedProxyArg` 全程不变）。旧文档「node_error 换代理重试 `maxProxyRetries` 次」已无代码对应：`maxProxyRetries` 仅余设置项与未使用的声明变量，不参与调度循环——不要按旧述理解。全部翻译节点失败后统一冷却：`rate_limited` 按（代理+翻译节点）组合冷却 60s 不冷却翻译节点本身；`quota_exhausted` 时翻译节点冷却 12h；其余翻译节点进默认失败冷却。失败分类与重试/切换现行规则见 [33-node-management.md](33-node-management.md) §3.4。
- **备选不足封顶**：认领前比较 `activeCount()` 与全局条数（`entryConcurrency`），启用代理且备选数更小则以备选数为在飞批次数上限，并发 `concurrency-capped` 广播 + warn 日志提示。与 `entryConcurrency` 的全局口径细则见 [33-node-management.md](33-node-management.md)，此处只说明接口关系。
- 审计：订阅移除、订阅自动移除等管理动作写审计；无按每次请求代理使用单独审计。代理仅用于翻译请求，不代理管理 API；日志与 API 不打印/回传代理凭据明文。导入与手动添加的凭据共用 `proxy_endpoints` 的 username/password 明文列存储，访问控制依赖数据目录与数据库权限。

## 5. 详细：配置项

来源分三层：`config/default.json` 只有总开关 `proxyEnabled:false`（经 `env.PROXY_ENABLED` 注入建池）；阈值不在 `config/default.json`，而是池内设置字段/常量（`thresholds.pingDegraded/...`，`createProxyPool` 默认值 + 启动恢复回退同值），`proxy_settings` 持久化覆盖于其上。下表代码核对于 `proxy-pool.ts` 默认对象（`:277-286`）、`routes/proxy/proxy-state.ts` 恢复回退（`:127-152`）与 `routes/proxy/proxy-core-routes.ts` `POST /proxy/settings` 校验范围（`:83-90`，`domain/proxy/proxy-settings.ts` `validateProxySettingsPatch`）。

| 设置键 | `proxy_settings` 键 | 默认值 | 校验/生效 |
| --- | --- | --- | --- |
| `enabled` | `enabled` | `false`（env/`proxyEnabled`） | `POST /proxy/enabled` **立即生效**并落盘 |
| `maxParallel` | `max_parallel` | 5 | 待应用（见下）；`POST /proxy/settings` 校验安全整数 ≥1（旧专用路由只校验有限数 ≥1），池 setter 下限 1 |
| `maxActive` | `max_active` | 10 | 待应用；`POST /proxy/settings` 校验安全整数 ≥1（旧专用路由只校验有限数 ≥1）；应用时触发备选池按 healthy+latency 裁剪；`setActive` 激活达上限拒绝 |
| `refreshIntervalMs` | `refresh_interval_ms` | 86400000（24h） | 待应用；校验 60000–86400000 |
| `autoRefresh` | `auto_refresh` | false | 待应用；定时刷新总闸（且需 `enabled`） |
| `pingIntervalMs` | `ping_interval_ms` | 600000（10min） | 待应用；校验 10000–2147483647（避免 Node 定时器溢出） |
| `maxProxyRetries` | `max_proxy_retries` | 3 | 待应用；校验安全整数 ≥0；现行调度未消费（见 §4） |
| `thresholds.pingDegraded` | `ping_degraded_threshold` | 3 | 待应用；安全整数 ≥1，且须满足 降级 ≤ 不健康 ≤ 移除 |
| `thresholds.pingUnhealthy` | `ping_unhealthy_threshold` | 6 | 同上 |
| `thresholds.pingRemove` | `ping_remove_threshold` | 9 | 同上 |
| `thresholds.subscriptionFailRemove` | `subscription_fail_remove_threshold` | 5 | 待应用；安全整数 ≥1；达阈值自动移除订阅（§2.3） |
| `pickStrategy` | `pick_strategy` | `latency_rr` | 待应用；仅接受 `latency_rr` / `round_robin` / `fastest`；`GET /proxy` 回池现行值 |

**待应用快照语义**（核心约定）：`POST /proxy/settings`、`POST /proxy/max-parallel`、`POST /proxy/max-active` 保存时只写入内存快照 `pendingProxySettings` 并以**有效值（快照优先）**落盘，返回 `{ok:true, applied:false, ...}`（`/proxy/settings` 返回 `{ok:true, applied:false, settings}`）；池的当前运行值不变。合并与校验在 `src/domain/proxy/proxy-settings.ts` 的纯函数 `validateProxySettingsPatch` 中完成：以当前有效值为 base 做部分合并，未知阈值键、非安全整数、越界值或阈值顺序不合法均拒绝整次更新，不改动 `pendingProxySettings`；`pickStrategy` 只接受 `latency_rr` / `round_robin` / `fastest`。首次设置或任一后续更新均保存完整快照，随后单独恢复零/关闭类字段不会丢失其余已待应用字段。下次翻译 run（`POST /tasks/:id/run` 入口）开始时 `applyProxySettingsSnapshot()` 才统一把快照赋给池（含重设 `maxActive` 触发裁剪）、清空快照并 `saveProxy()`。`GET /proxy/settings` 返回有效值并带 `pending` 标志；`GET /proxy` 返回 `{enabled,maxParallel,maxActive,pickStrategy,refreshIntervalMs,autoRefresh,pingIntervalMs,thresholds,endpoints,subscriptions,subscriptionUrls,refreshProgress}`，其中 `autoRefresh` 取有效值、其余策略/池字段为池现行值。定时 ping/refresh 路径的 `saveProxy()` 写有效值，防止没保存的池现值把待应用草稿冲回。

## 6. 详细：UI（代理页）

页面 `web/src/pages/proxy.ts`（`loadProxy` 渲染，模板骨架在 web 壳文件），数据来自 `GET /proxy`（`enabled/maxParallel/maxActive/pickStrategy/refreshIntervalMs/autoRefresh/pingIntervalMs/thresholds/endpoints/subscriptions/subscriptionUrls/refreshProgress`，端点已按 §3.3 排序、订阅已派生计数）。

- **状态汇总**：一行状态文本「全池 N 个端点 · 备选（已启用）M 个 · 订阅 S 个」，有休眠端点时追加「休眠探测 D 个」，再显示代理已启用/已停用及刷新进度；代理启用开关（`proxyToggle`）独立常驻可操作。
- **手动添加端点**：页面「手动添加端点」区块提供主机、端口、协议（HTTP / SOCKS5）与可选用户名、密码。提交前由 `validateProxyManualEndpoint` 按与后端相同的规则在浏览器校验并规范化主机/端口/可选凭据，非法时不发请求，在 `proxyManualError` 行内提示并 toast，已填内容保留，修改任一输入即清除旧错误。请求进行中禁用提交按钮并显示「添加中…」，防重复提交；成功后重置表单、toast「端点已添加，可在全池中启用」并重载代理数据，状态区提示「已添加端点 host:port，可在全池中启用；当前共 N 个端点」。后端拒绝或网络失败时保留输入，行内与 toast 显示「添加端点失败：<真实错误>」。
- **订阅表**（分页）：URL、端点计数、激活计数（前端派生）、失败次数、上次刷新时间、状态；行操作「刷新」（发 `{id, url}` 到 `refresh-subscription`，请求中禁用并显示「刷新中…」，失败 toast 显示后端真实错误含自动移除原因，无论成功失败均重载列表）、「删除」（确认文案明示「代理将保留，仅置为无上游」，发 `remove-subscription` 并提示受影响端点数）。「刷新全部订阅」按钮请求中禁用并显示进度 `completed/total`，完成后按 `failures`/`removedSubscriptions` 汇总提示。
- **备选池表**（`active=true` 过滤）与**全池表**（全部端点）两张同构表（各自分页，页码越界自动夹紧）：列 ID、host、port、协议与凭据状态（`协议 · 已配置凭据/未配置凭据`）、状态（健康/降级/失效/休眠探测：有 `probeAfter/dormantSince` 为休眠，健康且 priority≥60 为健康，priority>0 为降级，否则失效）、延迟（有限非负值四舍五入为 `N ms`，null/空/非法值显示「未测」）、优先级、Ping 失败次数、上游订阅；操作「启用/停用」（`set-active`，备选满时后端返回错误并 toast）、「删除」（`delete-endpoint`）。全池表支持按 ID/host/port/上游订阅关键词（空白分词 AND）和状态筛选，并显示「筛选结果 X / N 个端点」；重置清空关键词与状态。
- **编辑保存模型**：设置区统一放在页面顶部（池策略、自动刷新、健康与休眠探测），默认只读；全部 `.proxy-setting` 控件（备选池大小、轮换策略、重试次数、自动刷新开关、刷新间隔分钟、探测间隔毫秒与四个阈值）由 `state.proxyEditing` 一起启用/禁用。点击「编辑设置」进入编辑态，按钮变为「取消编辑」，显示「保存设置」；取消恢复最近加载的有效值并清除错误。保存前前端以与后端相同的范围/顺序规则校验全部可见字段，并把刷新分钟换算为 `refreshIntervalMs`；任一字段非法时在 `proxySettingsError` 一次列出全部错误并 toast，不发送请求。校验通过后用一次 `POST /proxy/settings` 原子提交完整可见字段（`refreshIntervalMs/autoRefresh/pingIntervalMs/maxProxyRetries/maxActive/pickStrategy/thresholds`），成功退出编辑态、toast「设置已保存，将在下次开始翻译时生效」并重载；`pending=true` 时显示「已保存的待应用设置将在下次开始翻译时统一生效；当前运行中的代理池保持不变。」。后端拒绝或请求失败保留编辑态并显示错误。`proxyToggle` 独立即时保存，不随编辑态禁用。

## 7. 详细：凭据、限流、轮换、审计与休眠探测（2026-12-15）

- 端点凭据：Clash 导入保留 username/password；proxy_endpoints 加凭据两列（ensureColumns 补列）；订阅刷新给存量端点补填；proxy-fetch 构造带认证 URL（agent 使用）；GET /proxy 只回 hasCredentials 布尔、不回明文，前端端点行加 🔐。
- per-IP 令牌桶：`src/infrastructure/proxy/proxy-fetch.ts` 按代理端点隔离；`PROXY_IP_RATE_PER_SEC`（`env.ts`，默认 10，最小 0）为每秒补充速率，`PROXY_IP_BURST`（默认 20，`.int().positive()`，最小 1）为桶容量，计算用 `Math.max(1, burst)`——`PROXY_IP_BURST=0` 不是关闭开关。桶空时等待获取令牌（不吃令牌不拒绝，最小间隔计算含桶等待）；关闭 IP 桶只能用 `PROXY_IP_RATE_PER_SEC=0`（`rate <= 0` 直接返回 0）。不存在“与既有换代理重试叠加”：认领批次时 `fixedProxyArg` 固定，翻译失败只换节点，`maxProxyRetries` 不参与重试循环（§4）。
- 轮换策略可配置：`pickStrategy` 可选 `latency_rr`（默认，按延迟排序轮取）/`round_robin`/`fastest`，与其余代理设置一起经待应用快照落盘，下次翻译 run 开始时生效（见 §5）；前端代理设置区下拉提供各策略选项。
- per-request 审计：proxy-fetch 每请求落结构化日志（目标主机、脱敏端点、状态、耗时、桶等待时长）。
- 休眠探测：§3.2 的兜底 ping 失败即移除语义自本节起改为休眠：finalPing 失败转 dormant（30 分钟起指数退避、上限 24 小时），healthCheck 每轮至多探测 3 个到期休眠端点，成功按 active 空位恢复并清休眠字段，refill 跳过未到期项。

## 附录：与旧文档的关系

| 旧文档 | 与本文关系 |
| --- | --- |
| [设计稿 23（归档）](../audits/design-history-archive.md#design-23) 代理段 | 仅作历史说明：其代理数据模型、持久化、订阅/Ping/API/UI/配置段已被本文取代；翻译失败分类/重试/切换现行规则已并入 [33-node-management.md](33-node-management.md) §3.4，本文 §4 只摘要代理接口。**现行规则以本文为准，不再以 23 号作依据。** |
| [设计稿 24（归档）](../audits/design-history-archive.md#design-24) 代理 UI 段 | 仅作历史说明：被本文 §6 取代（编辑保存与页面分区以代码为准） |
