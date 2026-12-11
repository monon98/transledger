# 18 · 代理池与多 IP 调用

## 实现状态（与代码对齐）

| 能力 | 状态 | 说明 |
|---|---|---|
| Clash 订阅 URL 导入 | ✅ 已实现 | `POST /proxy/import-url`，多订阅聚合，按 `(host,port,protocol)` 去重 |
| 本地 YAML 导入 | ✅ 已实现 | `POST /proxy/import` `{yaml, subscriptionUrl?}` |
| 订阅刷新（全部/单个） | ✅ 已实现 | `POST /proxy/refresh`（无 body 全部 / `{url}` 单个）、`POST /proxy/refresh-subscription`；订阅以生成 ID 匹配 |
| 订阅定时刷新 | ✅ 已实现 | 后端 `setInterval` 按 `refreshIntervalMs`，仅代理启用时；前端可配置自动刷新 |
| 订阅元数据与计数 | ✅ 已实现 | `failCount/lastRefreshAt/lastError/status/removedAt`；订阅使用生成 ID 匹配，计数派生 `upstreamSubscription===id`（旧数据按 URL 迁移） |
| 删除订阅保留代理 | ✅ 已实现 | `POST /proxy/remove-subscription`；端点 `upstreamSubscription` 置 `null`，不删端点 |
| 刷新去重保留状态 | ✅ 已实现 | 已存在端点保留 `healthy/latency/pingFailCount/priority/active`，仅空上游时回填 |
| 订阅刷新失败自动移除+日志 | ✅ 已实现 | `failCount ≥ subscriptionFailRemove`（默认 3）移除订阅、端点置无上游、审计 + daemon.log |
| 健康检查 ping | ✅ 已实现 | `POST /proxy/health`，5s 超时；候选池 ping + 补齐 |
| 备选池 (maxActive) | ✅ 已实现 | 动态激活/裁剪，`maxActive` 可配（默认 10） |
| 并行上限 maxParallel | ✅ 已实现 | 默认 3（记录，节点侧控制并发） |
| 端点删除 | ✅ 已实现 | `POST /proxy/delete-endpoint` |
| 激活切换 | ✅ 已实现 | `POST /proxy/set-active` |
| 自动 ping | ✅ 已实现 | 按 `pingIntervalMs`（默认 120s），仅代理启用时 |
| Ping 失败降级 | ✅ 已实现 | 阈值 degraded/unhealthy/remove；优先级每次 -20；移出候选池；标记不健康 |
| 移除前兜底 ping | ✅ 已实现 | 10s 超时；成功重置全部统计，失败删除端点 + 审计 |
| Ping 成功重置统计 | ✅ 已实现 | `pingFailCount=0`、`priority=100`、`healthy=true`、更新 `lastSuccessAt` |
| 全池/候选池按延迟排序 | ✅ 已实现 | API/UI 按 `healthy desc, priority desc, latency asc` |
| 代理选取 pick | ✅ 已实现 | `POST /proxy/pick`；按延迟 + round-robin |
| 设置面板 | ✅ 已实现 | `POST /proxy/settings` / `GET /proxy/settings`；间隔/阈值/maxParallel/maxActive/maxProxyRetries |
| 全池持久化缓存 | ✅ 已实现 | SQLite `proxy_endpoints/subscriptions/settings`；启动恢复；写穿 `saveProxy()` |
| 手动添加端点 | ❌ 未实现 | 无 host/port/credentials 输入端点 |
| 凭据/认证 | ❌ 未实现 | 不支持 username/password；不加密存储 |
| per-IP 令牌桶 | ❌ 未实现 | 无 per-IP 限流 |
| 轮换策略配置 | ❌ 未实现 | 仅 `pick()` 按延迟 round-robin，无策略选择 |
| 审计 per-request 代理使用 | ❌ 未实现 | 仅订阅/端点移除写审计；无每次请求代理审计 |
| 节点代理注入 | ⚠️ 部分 | `TranslateRequest.proxy` 已支持；节点适配器按需支持，不支持的忽略 |

## 限制与约束
- 代理池仅支持 Clash YAML 订阅与基础端点管理；无凭据、无 per-IP 限流、无轮换策略配置。
- 健康检查使用 HTTP GET `http://host:port`，可能被代理服务器拒绝但不代表不可用。
- `maxActive` 默认 10，`maxParallel` 默认 3。
- Ping 阈值默认 degraded=3 / unhealthy=5 / remove=7；订阅失败移除默认 3。
- 代理注入依赖节点适配器支持 `proxy` 字段；不支持的节点忽略，换代理重试可能无效（建议优先在 google-free/mymemory 等免费节点实现）。
- 端点连续 ping 失败达到 remove 阈值前会执行兜底 ping；失败才删除，无恢复探测/半开 beyond 重置。

免费节点（如 Google）按 IP 限流，单 IP 并发 ≤4。通过代理池轮换出口 IP，可提升总吞吐并降低封禁风险。支持 Clash 订阅链接导入代理列表。

## 功能

### 1. 代理源导入
- **多 Clash 订阅 URL**：支持添加多个订阅链接，聚合所有 proxies，按 `(host,port,protocol)` 去重合并为一个代理池。
- Clash 订阅文件（本地 YAML）导入：`POST /proxy/import`。
- 手动添加（host/port/username/password/protocol）：未实现。
- 文件导入（JSON/YAML）：未实现（仅 YAML 文本）。

### 2. 订阅管理与自动刷新
- 订阅表：URL、端点计数、失败次数、上次刷新、状态、操作（刷新/删除）。
- 删除订阅：代理端点保留，`upstreamSubscription` 置 `null`；删除前确认提示。
- 定时刷新：按 `refreshIntervalMs`（默认 1h），仅代理启用时执行，带 `refreshInProgress` 守卫避免重叠。
- 手动刷新：全部或单订阅；返回导入/更新计数。
- 刷新去重保留状态：已有端点保留状态，仅空上游时回填来源。
- 失败计数：每次刷新失败 `failCount++`、记录 `lastError`；成功重置。
- 自动移除：`failCount ≥ subscriptionFailRemove`（默认 3）时移除订阅、其上游端点置无上游、写审计与 daemon.log。

### 3. 全池持久化缓存
- 内存 `endpoints/subscriptions/settings` 为运行时缓存；所有变更写穿落库（`saveProxy()`）。
- 启动从 DB 恢复端点（含新字段）、订阅（含元数据）、设置；缺失列通过 ALTER 补齐；兼容旧 `proxy.json` 一次性迁移。
- 全池：`endpoints` 数组即全池；`active=true` 子集为候选池；不丢失任何端点。
- 计数：订阅计数由 `endpoints.filter(e => e.upstreamSubscription === id)` 派生（兼容旧 URL 数据）。

### 4. Ping 降级与移除
- 候选池 ping：对 `active=true` 端点 ping（5s 超时）；健康检查按备选池延迟排序，不足时从全池补充。
  - 成功：`healthy=true`、`latency=ms`、`pingFailCount=0`、`priority=100`、`lastSuccessAt=now`。
  - 失败：`pingFailCount++`、`priority=max(0,priority-20)`、`latency=-1`；≥degraded 移出候选池；≥unhealthy 标记不健康；≥remove 执行兜底 ping。
- 候选池补齐：`active` 数 < `maxActive` 时按 `priority desc, pingFailCount asc, latency asc` 选取非 active 端点 ping 测试；成功激活并重置；失败按上述降级，可能移除。
- 兜底 ping（移除前）：对达到 remove 阈值的端点再 ping 一次（10s 超时）。
  - 成功：重置全部统计并激活。
  - 失败：从全池删除端点，写审计（`endpoint_removed_ping_failed`）与 daemon.log。
- Ping 成功重置统计：任何 ping 成功即重置 `pingFailCount=0`、`priority=100`、`healthy=true`；请求翻译成功不重置 ping 统计。
- 排序：全池与候选池按 `healthy desc, priority desc, latency asc`（未测 latency 视为 99999）。

### 5. 调度与节点集成
- `pick()` 按延迟排序 + round-robin；无可用代理返回 `undefined`，回退直连。
- 节点适配器 HTTP client 支持 `proxy` 参数（agent）；不支持的节点忽略该字段。
- 节点报错（`node_error`）时使用不同代理重试，最多 `maxProxyRetries`（默认 2）次；代理耗尽或仍失败后切换节点。
- 拒绝翻译/无效结果/限流/配额/未知错误直接切换节点，不换代理重试。

### 6. UI 管理（v2）

- 代理池设置默认只读展示；点击“编辑”进入编辑态；“保存”统一提交 `POST /proxy/settings`；支持取消并恢复原值；未保存修改离开时提示。
- 代理池页增加导航（订阅/端点/设置/健康）与各区块折叠；折叠状态本地持久化（localStorage）。
- 订阅表：URL、端点计数、失败次数、上次刷新、状态、操作（刷新/删除）。删除前确认“代理将保留，仅置无上游”。
- 全池/候选池表：按延迟排序；列 ID、host、port、协议、状态、健康、延迟、优先级、Ping 失败、上游订阅、操作。
- 设置面板：刷新间隔、Ping 间隔、阈值（degraded/unhealthy/remove/订阅失败移除）、maxParallel、maxActive、maxProxyRetries。
- 状态摘要：全池数、候选数、健康数、订阅数。
- 翻译失败类型展示于任务/审视页。

### 7. 配置项
| 键 | 默认 | 说明 |
|---|---|---|
| `proxyEnabled` / `PROXY_ENABLED` | false | 代理池总开关 |
| `proxyRefreshIntervalMs` | 3600000 | 订阅定时刷新间隔 |
| `proxyPingIntervalMs` | 120000 | ping 间隔 |
| `pingDegradedThreshold` | 3 | 降优先级阈值 |
| `pingUnhealthyThreshold` | 5 | 不健康阈值 |
| `pingRemoveThreshold` | 7 | 兜底移除阈值 |
| `subscriptionFailRemoveThreshold` | 3 | 订阅自动移除阈值 |
| `maxProxyRetries` | 2 | 节点报错换代理重试次数 |

## 是否需要下载 Clash 客户端

**不需要。** 订阅链接返回的是 Clash 配置 YAML 文本，我们仅解析其中的 `proxies` 列表（服务器地址/端口/协议/凭证），然后直接连接这些代理服务器（HTTP/SOCKS5）。Clash 客户端本身用于本地运行代理，本程序不依赖它；只要代理服务器可达即可使用。

## 安全
- 订阅 URL 与凭证：目前不加密存储（限制）。
- 不在日志中打印代理凭证。
- 代理仅用于翻译请求，不代理管理 API。

## 与现有设计的关系
- 扩展 `04-node-management.md`：节点可绑定代理池或直连；翻译失败分类与重试/切换策略见该文档。
- 扩展 `16-scheduler.md`：路由时考虑代理可用性；`pickNode(item, failedSources, avoidNodeId?)` 支持避免上次节点。
- 开关：`proxyEnabled`（默认 false），与 localEnabled/paidEnabled/batchEnabled 并列。
- API 契约见 `12-api.md` 代理池章节。
file_path">
docs/18-proxy-pool.md
## v4 反馈调整
- 移除订阅链接池/备选池/全池之间的跳转链接。
- 自动刷新/间隔与代理启用开关独立，提供“保存自动刷新”。
