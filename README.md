# 翻译文本系统 (Translate System)

模块化、可恢复、多节点翻译引擎，支持断点进度、增量翻译、术语闸门、特殊文本处理、多任务隔离、可视化管理与审计追溯。

当前状态（2026-12-09 会话后）：大文件导入已异步化（分片进度、导入中禁开跑）；术语分析未完成禁止开译，
纯数字/编号自动标记无需翻译；代理池配置一次性下发（保存只写快照、开跑时应用）、订阅默认参数与
自动刷新单开关已定版；翻译派发为全局条数批派发（先选代理、再按优先级选翻译节点，失败换下一个节点、
全部失败才冷却；条数全局公用默认 5，节点页可改）；下载译文为 `{原文:译文}`；基于已有任务创建
完整继承词条状态（译文、重译标记、翻译节点/次数/耗时、历史版本）。详见
[docs/product/27-session-summary-2026-12-09.md](docs/audits/architecture-audit-archive.md)。

## 快速开始

```bash
pnpm install
pnpm build
node dist/presentation/cli/run.js --profile default
# 或启动 daemon
node dist/runtime/daemon/server.js   # http://localhost:3000/ui
```

## 目录

- `docs/` 分层文档（product/architecture/design/implementation/audits，见 docs/README.md）
- `src/domain` 纯逻辑（无 IO）
- `src/application` 应用服务（调度、术语、QA、增量、任务上下文、调试）
- `src/infrastructure` 存储、节点适配器、代理池、profile
- `src/runtime` worker、daemon
- `src/presentation` CLI
- `tests/` 单元/集成/性能测试
- `config/` 默认配置

## 测试

```bash
pnpm test          # vitest
pnpm tsc --noEmit  # 类型检查
```

## 部署

- PM2: `pm2 start ecosystem.config.cjs`
- Docker: `docker build -t translate . && docker run -p 3000:3000 -v translate-data:/app/data translate`（Node 22.21.1、非 root 用户运行，HEALTHCHECK 探针为就绪端点 `/readyz`，存活探针为 `/health`；要求 Node >=22.5，见 `.nvmrc`）

## 配置

环境变量：`PORT`, `DB_PATH`, `AUTH_ENABLED`, `ADMIN_USER`, `ADMIN_PASS`。详见 `config/default.json`。

## 文档索引

见 `docs/README.md`。
