# 12 · API 契约

> 所有路由 **无 `/api` 前缀**（直接 `/tasks` 等）。认证默认关闭，启用后除白名单外需 `Authorization: Bearer <token>`。

## 通用
- `GET /health` → `{ ok: true }`
- `GET /ui` / `GET /app`：Web UI 入口
- `GET /web/*`：静态资源
- `POST /auth/login` {username,password} → `{token}`（认证开启时）

## 任务
- `GET /tasks`：任务列表
- `POST /tasks`：创建任务（body: profile, entries, skipTermAnalysis 等）
- `GET /tasks/:id/export`：导出任务
- `GET /tasks/:id/progress`：进度
- `POST /tasks/:id/run`：运行任务
- `POST /tasks/:id/pause|resume|cancel`：状态控制
- `DELETE /tasks/:id`：删除（pending 且无译文立即删除；否则导出并 pending_delete）
- `POST /tasks/:id/retry-failed`：重试失败条目（重置 failed→pending，保存旧译文版本）
- `POST /tasks/:id/retranslate-marked`：重译已标记（retranslate=1）条目
- `GET /tasks/:id/versions`（可选 `?managed=1`）：词条版本列表
- `POST /tasks/:id/versions/:versionId/select`：选择版本替换当前译文
- `POST /tasks/:id/versions/:idx/clear-selection`：清除版本选择

## 节点
- `GET /nodes`：节点列表（直接读 `nodes` 表）
- `POST /nodes/:id/enabled` {enabled}：启停
- `POST /nodes/:id`：更新节点配置

> 无 `/nodes/:id/health-check`、`/nodes/:id/stats` 端点；健康/熔断由调度器冷却期维护。

## 术语
- `GET /glossary`：术语列表（`glossary` 表）
- `POST /glossary/:term`：更新术语
- `DELETE /glossary/:term`：删除术语
- `POST /glossary/:term/translate`：单术语 Google 翻译
- `POST /glossary/:term/translate-single`：单术语翻译（指定）
- `POST /glossary/translate-all`：批量术语翻译
- `POST /glossary/:term/retranslate-affected`：重译受影响词条

## 代理池
- `GET /proxy`：状态与端点（含 thresholds、subscriptions 元数据、subscriptionUrls 兼容字段）
- `POST /proxy/enabled` {enabled}
- `POST /proxy/max-parallel` {maxParallel}
- `POST /proxy/max-active` {maxActive}
- `POST /proxy/import` {yaml, subscriptionUrl?}
- `POST /proxy/import-url` {url} → `{imported, updated, total, subscription}`
- `POST /proxy/remove-subscription` {url} → `{removedSubscription, affectedEndpoints, subscriptions}`（默认不删端点）
- `POST /proxy/refresh`：`{url?}` 刷新全部或单个 → `{imported, updated, removedSubscriptions, total}`
- `POST /proxy/refresh-subscription` {url} → 单订阅刷新结果
- `POST /proxy/settings` {refreshIntervalMs?, pingIntervalMs?, maxProxyRetries?, thresholds?, maxParallel?, maxActive?} → `{ok, settings}`
- `GET /proxy/settings` → 当前设置
- `POST /proxy/health`：健康检查（ping 降级/补齐/兜底） → `{endpoints}`
- `POST /proxy/delete-endpoint` {id}
- `POST /proxy/set-active` {id, active}
- `POST /proxy/pick`：选取代理 → `{endpoint}`

> 翻译失败类型不新增路由，通过 `ledger.error` 前缀（如 `node_error: timeout`）暴露。

## 账本/审计/日志
- `GET /ledger?taskId=`：账本查询
- `POST /ledger/:taskId/:idx/retranslate`：标记单条需重译
- `GET /audit`：审计日志（最近 100 条）
- `GET /audit/export`：导出
- `GET /logs`：日志

## WebSocket
- `GET /ws`：WebSocket 连接（实时推送 tasks/nodes/logs）

## 未实现/规划（旧文档提及但无路由）
- `/tasks/:id/incremental/preview`、`/tasks/:id/incremental/apply`
- `/nodes/:id/health-check`、`/nodes/:id/stats`
- `/terms/promote`（跨任务提升）

## 限制与约束
- 路由无 `/api` 前缀；客户端需按实际路径调用。
- 认证默认关闭；开启后 token 为内存随机串，重启失效。
- 代理池仅支持 Clash YAML 订阅导入与基础端点管理，无 per-IP 令牌桶/轮换策略配置/凭据管理。