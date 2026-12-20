# 25 UI placement status v3

> 历史放置方案（v3）。现行代理页已是统一设置区，见 [32 · 代理池](32-proxy-pool.md) §6；本文的自动刷新/间隔放置与禁用规则不再代表现状。

## 1. 目标
1. 日志保留期设置移至运行日志页。
2. 代理开关单独配置。
3. 刷新全部订阅按钮移至订阅链接池旁。
4. 健康检查移至备选池旁并基于备选池延迟、不足时从全池补充。
5. 自动刷新/间隔明确归属订阅链接池并说明。
6. 上游订阅改用生成ID匹配。
7. 翻译审校状态统一为全局状态集。

## 2. UI 放置
日志保留期配置区移至运行日志页。代理开关单独成行。刷新全部订阅按钮移至订阅链接池区块。自动刷新与间隔移至订阅链接池区块。健康检查按钮移至备选池区块。翻译审校状态过滤下拉改为全局状态集。

## 3. 健康检查
trimActive裁剪。Ping active端点。Refill从inactive全池补充。基于备选池延迟。

## 4. 上游订阅ID匹配
ProxySubscription新增id。upstreamSubscription存ID。addSubscriptionFn生成ID。removeSubscriptionFn按ID匹配。DB迁移增加id列。

## 5. 全局状态集
未翻译/翻译完成/需重译/待选择/无需翻译/保留原文/翻译失败。判定优先级：failed>retranslated>retranslate>done>untranslated。失败记录：failed布尔+error字符串。

## 6. API变更
web/index.html UI迁移。proxy-pool.ts订阅ID。storage.ts DB迁移。routes.ts ledger状态字段。web/src/state.ts 状态映射。

## 7. 验收条件
1. 日志保留期设置位于运行日志页。
2. 代理启用开关单独成行。
3. 刷新全部订阅按钮位于订阅链接池区块旁。
4. 健康检查按钮位于备选池区块旁。
5. 自动刷新/间隔位于订阅链接池区块。
6. 上游订阅使用生成ID匹配。
7. 翻译审校状态使用全局状态集。
8. tsc通过；node check通过。

## 8. 实施优先级
1. 后端：订阅ID生成与匹配。
2. 前端：UI放置调整。
3. 前端：翻译审校状态统一。
4. 文档同步。
5. 类型检查与测试验证。
