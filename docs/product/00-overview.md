# 00 · 概述

> 产品现名：**TransLedger（译账台）**，作者 monon98。仓库根目录 README 为对外入口；过滤与门禁见 [30 号文档](../design/30-filtering-and-gates.md)，词条状态见 [34 号文档](../design/34-entry-state-management.md)。

## 设计目标

设计一款翻译文本程序，满足：

1. 模块解耦
2. 断点进度保存
3. 本地模型（预留，效果差）/ 付费（预留）/ 免费翻译节点接入
4. 翻译节点管理（UI 可管理）
5. 特殊文本限制与节点个性化（限流、批量翻译等）
6. 增量翻译（仅翻译新增/变更）
7. 专有术语/人名/地名过滤与公用术语生成
8. 多任务进度互不影响
9. 可视化管理界面 + 长期后台服务
10. 过程日志可记录追溯

## 非目标

- 不规定具体翻译质量算法（由节点与术语策略层扩展）。
- 不强制特定前端框架；给出契约与推荐实现。

## 关键术语

| 术语 | 定义 |
|---|---|
| Entry | 一条待翻译文本记录（id + source text + context） |
| Task | 一个翻译任务，绑定一组源文件、目标语言、术语策略、节点策略 |
| Node | 一个翻译节点（provider），实现 `TranslationNode` 端口 |
| Ledger | 追加式翻译结果账本（唯一真相源） |
| Queue | 待翻译队列 |
| Profile | 任务配置描述 |
| Checkpoint | 任务/条目级进度快照 |
| Glossary | 术语表（keep-english / fixed-rendering / candidate） |

## 设计原则

- 依赖单向向下：Presentation → Application → Domain → Infrastructure → Runtime。
- Domain 层无 IO 依赖；所有 IO 通过 Port 注入。
- 模块间通过接口与事件总线协作；禁止直接 import 内部实现。
- 配置驱动行为，无硬编码节点名。
- 预留扩展点：本地/付费/新免费节点、新存储、新匹配器、新术语抽取器。

## 实现现状（与代码对齐）
- 本地模型/付费节点：代码已在仓内（`src/infrastructure/nodes/local/`、`paid/`）但默认关闭（免费节点：google-free、google-internal、bing、bilibili、alibaba、lara、lingvanex、mymemory；local-llama/paid-api 默认关闭）。
- 前端：原生 HTML/JS + TypeScript（`web/index.html` + `web/src/main.ts`），由 Vite 构建到 `dist-web/`。
- 存储：`node:sqlite`（同步 API），Node ≥22.5。
- 术语聚类/规范化：✅ 已实现（DBSCAN + normalize）。
- 跨任务术语共享：❌ 未实现（仅单任务 glossary）。
- 增量匹配：基于 source hash 的 matcher（`src/application/incremental/matcher.ts`）。
- 重译：✅ 已实现（entry_versions + retranslate 端点）。
