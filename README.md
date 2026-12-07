# 翻译文本系统 (Translate System)

模块化、可恢复、多节点翻译引擎，支持断点进度、增量翻译、术语闸门、特殊文本处理、多任务隔离、可视化管理与审计追溯。

## 快速开始

```bash
pnpm install
pnpm build
node dist/presentation/cli/run.js --profile default
# 或启动 daemon
node dist/runtime/daemon/server.js   # http://localhost:3000/ui
```

## 目录

- `docs/` 设计与 PRD（专题文档，见 docs/README.md）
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

- PM2: `pm2 start ecosystem.config.js`
- Docker: `docker build -t translate . && docker run -p 3000:3000 translate`

## 配置

环境变量：`PORT`, `DB_PATH`, `AUTH_ENABLED`, `ADMIN_USER`, `ADMIN_PASS`。详见 `config/default.json`。

## 文档索引

见 `docs/README.md`。
