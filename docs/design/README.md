# design/ · 设计层

按模块/专题的技术设计。每篇设计应引用具体代码路径；当前代码对应见
[../architecture/module-map.md](../architecture/module-map.md)。
注意：专题设计成文较早，其中旧路径按 traceability.md 的换算表理解
（`src/runtime/daemon/*-routes.ts` → `src/presentation/http/routes/*`；`web/app.js`、`web/js/*` → `web/src/*.ts`）。

| 文档 | 职责 |
|---|---|
| [04-node-management.md](04-node-management.md) | 节点管理（UI 可管理 + 测试流程） |
| [05-special-text.md](05-special-text.md) | 特殊文本处理 |
| [08-glossary.md](08-glossary.md) | 术语管理 |
| [10-logging-audit.md](10-logging-audit.md) | 日志与审计追溯 |
| [11-web-ui.md](11-web-ui.md) | Web UI + 认证 |
| [12-api.md](12-api.md) | API 契约 |
| [16-scheduler.md](16-scheduler.md) | 调度器核心逻辑 |
| [18-proxy-pool.md](18-proxy-pool.md) | 代理池与多 IP 调用 |
| [22-term-extraction.md](22-term-extraction.md) | 术语抽取流程与逻辑架构 |
| [23-translation-failure-proxy-subscription.md](23-translation-failure-proxy-subscription.md) | 翻译失败处理与代理池/订阅链接增强设计 |
| [24-ui-proxy-artifacts-v2.md](24-ui-proxy-artifacts-v2.md) | UI/代理/产物 v2 反馈处理 |
| [25-ui-placement-status-v3.md](25-ui-placement-status-v3.md) | UI 放置调整与全局状态统一 v3 |

## 模块明细

- [translation-domain](modules/translation-domain.md)
- [glossary-domain](modules/glossary-domain.md)
- [node-adapter](modules/node-adapter.md)
- [scheduler](modules/scheduler.md)
- [incremental-matcher](modules/incremental-matcher.md)
- [storage](modules/storage.md)
- [task-lifecycle](modules/task-lifecycle.md)
- [checkpoint](modules/checkpoint.md)
- [logging-audit](modules/logging-audit.md)
