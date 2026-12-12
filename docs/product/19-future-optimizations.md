# 未来优化点（Future Optimizations）

## 1. 重译与原版本对比（Retranslation Diff）

- **状态**：部分实现。`entry_versions` 表记录历史译文；`/tasks/:id/versions` 提供版本列表与选择；`retranslate-marked` 重译标记词条。无独立 `retranslate-diff` 端点/UI diff 视图。
- **剩余**：UI diff 视图、采纳/回滚。
- **优先级**：中（体验优化）。

## 2. 术语生成自动翻译（Term Auto-Translate）

- **状态**：部分实现。`config/default.json` 的 `termAutoTranslate` 开关；开启时对无译文术语直连 Google Translate 生成译文（最多 50 个候选）。
- **限制**：仅 Google 直连，无代理/重试；开关读取方式脆弱（globalThis/config 文件）。
- **优先级**：低（可选增强）。

## Round 4 待办事项（计划外，触发后建单）

以下条目来自 Round 4 规划讨论，暂不进入当前 DAG，满足触发条件后建单执行：

1. CI 门禁：GitHub Actions（或等价）push/PR 跑 eslint + 3×tsc + vitest + vite build，加 npm audit。
2. 覆盖率门禁：vitest coverage 报告 + 阈值（先基线测量再设阈值，避免一次性卡死）。
3. Playwright 浏览器冒烟：页面真实渲染与 WS 实时刷新路径（与 t7 构建冒烟互补）。
4. 依赖卫生：knip/depcheck 清理未用依赖，纳入 CI。

## 3. Web 前端显式 any 债务（Round 4 门禁 G4）

- **状态**：延后。Round 4 为移除 `@ts-nocheck` 与开启 `tsconfig.web strict:true`，web/src 中仍保留约 151 处显式 `any`（含 DOM/全局存根与事件处理参数）。
- **普查命令**：`grep -rn ': any\\|<any>\\|as any' web/src | wc -l`（当前 151）。
- **建议顺序**：先为 `globals.d.ts` 引入最小 DOM/事件类型声明，再逐文件替换事件回调与 API 返回的 `any`，最后移除 `state: any` 宽类型；每步跑 `tsc -p tsconfig.web.json` + vitest runtime-smoke。
- **优先级**：低（类型债务，不影响运行时）。

## 4. Playwright 浏览器冒烟（Round 5 决策记录）

- **状态**：延后（Round 5 t5）。t1 审计未显示低成本路径：无现成 Playwright 依赖/脚本，本地 CI 无浏览器；引入需新增 devDeps + 浏览器下载，成本高于收益。
- **触发条件**：后续 Round 若需要真实渲染/WS 实时刷新验证，再建单引入 `@playwright/test` 与 `web-build-smoke` 互补冒烟。
- **优先级**：低。
