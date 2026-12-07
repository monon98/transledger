# 11 · Web UI 与认证

## 技术形态
- 前端为原生 HTML/JS（`web/index.html`、`web/app.js`），由 Fastify 提供 `/ui`、`/app`、`/web/*`；**非 React/Vite**，无构建链。
- 静态资源从 `web/` 目录读取。

- 任务列表/创建/启动/暂停/恢复/取消
- 节点管理：注册/启停/健康/配额/限流调参（UI 可管理）
- 进度可视化：总体/按文件/按节点
- 术语管理：查看/确认/拒绝/提升
- 日志查询：按任务/节点/级别过滤，实时 tail
- 审计轨迹：操作历史
- 增量匹配预览：未实现（规划）。
- 任务删除：强制导出已翻译文件
- **手动翻译结果审视界面**：用户手动标记每条译文是否需要重新翻译（支持批量标记）
- **术语表结果界面**：用户手动标记是否为术语；可选择术语标记是否需要重新翻译
- **调试模式**：debug 开关 + 每阶段卡点控制（继续/跳过/终止）

## 实时推送

WebSocket/SSE：任务进度、节点健康、日志流。

## 认证（env-gated，默认关闭）

- 默认 `AUTH_ENABLED` 未设置/非 `true` 时**认证关闭**，所有接口可匿名访问。
- 启用：`AUTH_ENABLED=true`，可选 `ADMIN_USER`（默认 admin）、`ADMIN_PASS`（默认 admin）。
- 登录：`POST /auth/login` {username,password} → `{token}`；后续请求 `Authorization: Bearer <token>`。
- 白名单路径（认证开启时仍可匿名）：`/health`、`/ui`、`/app`、`/auth/login`、`/ws`。
- **限制/安全**：默认关闭且默认密码 admin/admin；生产环境必须设置 `AUTH_ENABLED=true` 与强密码；token 为内存随机串，进程重启失效；无多用户/权限模型。
