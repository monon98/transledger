# 18 · 代理池与多 IP 调用

## 实现状态（与代码对齐）

| 能力 | 状态 | 说明 |
|---|---|---|
| Clash 订阅 URL 导入 | ✅ 已实现 | `POST /proxy/import-url`，多订阅聚合去重 |
| 本地 YAML 导入 | ✅ 已实现 | `POST /proxy/import` {yaml} |
| 订阅刷新 | ✅ 已实现 | `POST /proxy/refresh` → `refreshAll()` |
| 健康检查 | ✅ 已实现 | `POST /proxy/health`，5s 超时 ping |
| 备选池 (maxActive) | ✅ 已实现 | 动态激活/裁剪，maxActive 可配（默认 10） |
| 并行上限 maxParallel | ✅ 已实现 | 默认 3 |
| 端点删除 | ✅ 已实现 | `POST /proxy/delete-endpoint` |
| 激活切换 | ✅ 已实现 | `POST /proxy/set-active` |
| 自动 ping | ✅ 已实现 | 每 2 分钟（仅代理启用时） |
| 连续失败移除 | ✅ 已实现 | failCount ≥3 移除端点 |
| 手动添加端点 | ❌ 未实现 | 无 host/port/credentials 输入端点 |
| 凭据/认证 | ❌ 未实现 | 不支持 username/password；不加密存储 |
| per-IP 令牌桶 | ❌ 未实现 | 无 per-IP 限流 |
| 轮换策略配置 | ❌ 未实现 | 仅 pick() 按延迟 round-robin，无策略选择 |
| 订阅定时刷新 | ❌ 未实现 | 无定时全量刷新；仅手动 refresh |
| 审计记录代理使用 | ❌ 未实现 | 无 per-request 代理审计 |
| UI 管理 | ⚠️ 部分 | API 存在，前端 `web/app.js` 需核对 |

## 限制与约束
- 代理池仅支持 Clash YAML 订阅与基础端点管理；无凭据、无 per-IP 限流、无轮换策略配置。
- 健康检查使用 HTTP GET `http://host:port`，可能被代理服务器拒绝但不代表不可用。
- 端点连续失败 3 次直接移除，无恢复探测/半开。
- `maxActive` 默认 10，`maxParallel` 默认 3。

免费节点（如 Google）按 IP 限流，单 IP 并发 ≤4。通过代理池轮换出口 IP，可提升总吞吐并降低封禁风险。支持 Clash 订阅链接导入代理列表。

## 功能

### 1. 代理源导入
- **多 Clash 订阅 URL**：支持添加多个订阅链接，聚合所有 proxies，按 (host,port,protocol) 去重合并为一个代理池。
- Clash 订阅文件（本地 YAML）导入。
- 手动添加（host/port/username/password/protocol）。
- 文件导入（JSON/YAML）。

### 2. 订阅自动刷新与容错
- 订阅定时自动刷新（可配置间隔）。
- 刷新失败计数；连续失败 N 次后移除该订阅链接并记录审计。
- 刷新导入时按 (host,port,protocol) 去重，不重复添加。

### 3. 预选池（快速调用）
- 维护 **5/10 个预选代理**（可配置大小），供直接快速调用。
- 预选池代理仅保留 ping 频率（轻量探测），**不全量 ping**，降低开销。
- 多次 ping 失败 → 从预选池移除；继续失败 → 从代理池移除。

### 4. 代理池管理
- 健康检查：定时 ping 测试连通性与延迟。
- 状态：healthy / degraded / dead。
- 自动剔除连续失败的代理；恢复探测。

### 5. 调度策略
- 优先从预选池选取（低延迟）；预选池耗尽/失败时回退到主池。
- 轮换策略：round-robin / least-latency / least-failures / random（可配置）。
- 失败自动切换下一个代理重试。

### 6. 与节点集成
- Node adapter 的 HTTP client 支持 `proxy` 参数（agent）。
- 调度器按节点/任务分配代理；免费节点优先使用代理池。
- 付费/本地节点默认不走代理（可配置）。

### 7. IP 亲和与限流
- 每个代理维护独立的令牌桶（per-IP 限流），避免同一代理并发超限。
- 代理切换时重置该 IP 的限流计数。

### 8. UI 管理
- 代理列表、状态、延迟、失败次数。
- 导入订阅、手动添加、启用/禁用、删除。
- 测试按钮、批量健康检查。
- 配置页：订阅管理、刷新间隔、预选池大小、轮换策略、ping 频率。

### 9. 审计
- 记录每次请求使用的代理与节点，便于追溯封禁/IP 问题。

## 是否需要下载 Clash 客户端

**不需要。** 订阅链接返回的是 Clash 配置 YAML 文本，我们仅解析其中的 `proxies` 列表（服务器地址/端口/协议/凭证），然后直接连接这些代理服务器（HTTP/SOCKS5）。Clash 客户端本身用于本地运行代理，本程序不依赖它；只要代理服务器可达即可使用。

## 安全

- 订阅 URL 与凭证加密存储（引用 env/secret store）。
- 不在日志中打印代理凭证。
- 代理仅用于翻译请求，不代理管理 API。

## 与现有设计的关系

- 扩展 docs/04 节点管理：节点可绑定代理池或直连。
- 扩展 docs/16 调度器：路由时考虑代理可用性与 per-IP 限流。
- 开关：`proxyEnabled`（默认 false），与 localEnabled/paidEnabled/batchEnabled 并列。
