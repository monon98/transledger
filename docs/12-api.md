# 12 · API 契约

## 任务

- `POST /api/tasks` 创建任务
- `GET /api/tasks` 列表
- `GET /api/tasks/:id` 详情/进度
- `POST /api/tasks/:id/start|pause|resume|cancel`
- `GET /api/tasks/:id/checkpoint`
- `POST /api/tasks/:id/incremental/preview`
- `POST /api/tasks/:id/incremental/apply`
- `DELETE /api/tasks/:id`（强制导出）

## 节点

- `GET /api/nodes` 列表
- `POST /api/nodes` 注册
- `PATCH /api/nodes/:id` 启停/调参
- `POST /api/nodes/:id/health-check`
- `GET /api/nodes/:id/stats`

## 术语

- `GET /api/tasks/:id/terms`
- `POST /api/tasks/:id/terms/confirm`
- `POST /api/tasks/:id/terms/reject`
- `POST /api/terms/promote`

## 日志/审计

- `GET /api/logs?taskId=&nodeId=&level=&from=&to=`
- `GET /api/audit?taskId=&actor=`
- `GET /api/tasks/:id/trace`

## 实时

- `WS /ws/tasks/:id/progress`
- `WS /ws/logs/tail`
