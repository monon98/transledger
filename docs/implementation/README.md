# implementation/ · 实施层

实施与运维记录：测试、部署、历史规划。

| 文档 | 职责 |
|---|---|
| [13-test-cases.md](13-test-cases.md) | 测试用例设计（与 `tests/unit/`、`tests/integration/http/`、`tests/unit/web/` 对应） |
| [14-deployment.md](14-deployment.md) | 部署与守护进程 |
| [19-deployment.md](19-deployment.md) | 部署与运维 |

注记：14 号与 19 号同为部署主题（原目录索引标注 19 为副本，两文并存未合并）；
现行部署事实以代码为准：PM2 `ecosystem.config.cjs`、Dockerfile 多阶段构建、
入口产物 `dist/runtime/daemon/server.js`、前端产物 `dist-web/`
（见 [../architecture/system.md](../architecture/system.md)）。

| 文档 | 职责 |
|---|---|
| [plan.md](plan.md) | 总体任务规划（历史，已标注 superseded，仅作演进记录） |
