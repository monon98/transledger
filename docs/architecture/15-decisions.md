# 15 · 决策与确认记录

## 已确认事项

1. ✅ 技术栈：TypeScript + Fastify + 原生 HTML/JS（前端 web/ 改为 TypeScript + Vite 构建）
2. ✅ 存储：SQLite (WAL) 主存储，保留 JSONL 导出；node:sqlite，Node ≥22.5
3. ✅ 本地模型节点默认关闭
4. ✅ 付费节点优先级放低（免费节点跑通后再开始）
5. ✅ 成人内容分类仅关键词（低成本）；基础词表选用 `google-profanity-words`，不作为可配置项管理
6. ✅ 简单认证：AUTH_ENABLED env-gated，默认关闭，单用户口令；生产必须显式开启
7. ✅ 节点管理：节点 CRUD 通过 API；NodeRegistry 为内存列表（无健康检查）
8. ✅ 任务三种创建场景 + 完成清理/强制导出

## 已确认事项（追加）

9. ✅ DuckDB/Parquet 离线分析：可以使用，作为 M5 可选能力（离线报表/术语聚合/质量趋势）。

## 开放问题

- （无）所有 M1–M5 所需方案已确认。

## 变更记录

- 2026-12-05：初版设计；按职责拆分文档。
- 2026-12-11：Web 前端迁移到 TypeScript（web/src/）+ Vite 构建（输出 dist-web/），daemon 静态根指向 dist-web；旧 web JS（app.js/utils.js/js/**/apm.js）删除。
- 2026-12-05：确认成人词表选用 google-profanity-words；认证方式用户名密码。
