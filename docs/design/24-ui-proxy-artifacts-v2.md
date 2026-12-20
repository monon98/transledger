# 24 · TransLedger v2：翻译节点排序、产物管理、运行日志分批、代理池 UI 与自动需重译条件改进

> 本文档是 `translate-ui-proxy-artifacts-v2` 团队任务 t1 的需求与技术方案，作为后续实现（前端/后端/文档）的唯一依据。  
> 对应团队目标：翻译节点优先级排序；重译管理仅展示两个版本；术语管理/翻译审校/重译管理隐藏已删除或删除中任务；产物管理；任务/产物默认命名；运行日志手动刷新/分批/按日/保留期；代理池查看-编辑-保存与导航折叠；自动需重译条件改进。
>
> 命名说明（2026-12-19）：页面与动作名称已按现行 Web 文案统一（翻译节点、翻译审校、重译管理、产物管理、运行日志、审计日志、代理端点、设为需重译等）。F2、F3 等行为属 v2 历史验收口径，现行状态值与重译管理展示范围以 [34-entry-state-management.md](34-entry-state-management.md) 与现行实现为准。
> 现状注记（2026-12-20）：产物管理已升级为可搜索、按类型/任务/语言筛选、分页并记忆每页条数与类型偏好的工作台；保留期统一校验为 1–3650 天，到期时间按创建时间加当前保留期实时计算，列表/详情/下载和后台清理使用同一规则，共享文件仅在其他引用也被移除后才删除。现行页面行为见 [11-web-ui.md](11-web-ui.md)，接口契约见 [12-api.md](12-api.md)；下文 F4、§5.4、§7 等旧分页、保留期与清理表述作为 v2 历史方案保留，以现行文档和实现为准。

## 1. 目标与范围

### 1.1 目标
- 提升任务生命周期与产物可管理性：任务删除不再自动导出弹窗，改为仅提示；最终产物独立管理并可下载/删除/配置保留期。
- 提升可追溯性：运行日志手动刷新、按日期分批与筛选，默认保留 30 天可配置（现行控制台见 [10-logging-audit.md](10-logging-audit.md)）。
- 提升术语/代理体验：翻译节点按优先级排序；代理池默认查看、点击进入编辑、统一保存；增加导航/折叠。
- 降低误标记：改进自动需重译判断条件，避免 York 子串、CJK 长度、候选术语与噪声重复导致的误判。

### 1.2 范围
- 后端：SQLite schema、路由、自动需重译判定、日志查询、产物清理、保留期配置。
- 前端：`web/src/main.ts` 页面/交互。
- 文档：本文件及必要交叉引用。

### 1.3 非目标
- 不实现跨任务术语提升（见 docs/08）。
- 不改变翻译节点调度算法本身，仅排序展示与默认命名。
- 不新增认证/权限模型。

---

## 2. 功能需求

### F1 · 翻译节点管理按优先级排序
本条已统一收敛到 [33-node-management.md](33-node-management.md) §3/§6（翻译节点按 `priority DESC, id ASC` 排序、`priority` 可编辑，禁用的翻译节点与页面字段口径以 33 号 §6 现行实现为准）。

### F2 · 重译管理仅展示具有两个版本的词条（v2 历史口径）
- 重译管理页 (`#/retranslate`) 只展示 `entry_versions` 计数 >= 2 的 idx；不再展示仅 `retranslate=1` 但无历史版本的词条。
- API `GET /tasks/:id/retranslate-entries`（或现有等价接口）返回条件：`COUNT(entry_versions) >= 2`。
- 验收：首次翻译设为需重译但未产生第二版本的词条不出现在管理页；重译完成后产生第二版本的词条出现。

### F3 · 术语管理/翻译审校/重译管理不展示已删除或删除中的任务
- 任务列表与各管理页过滤 `status NOT IN ('pending_delete')` 且任务记录存在（未被物理删除）。
- `pending_delete` 任务在术语管理、翻译审校、重译管理中不可见；任务列表仍可见并显示状态。
- 验收：删除中的任务不出现在术语管理/翻译审校/重译管理的任务选择器与列表中。

### F4 · 产物管理页面
- 新增页面 `#/artifacts`（或 `#/products`），列出所有最终产物。
- 产物字段：id、taskId、taskName、fileName、sizeBytes、targetLang、createdAt、expiresAt、downloadUrl、deletedAt。
- 操作：下载（`GET /artifacts/:id/download`）、删除（`DELETE /artifacts/:id`）。
- 任务删除：不再自动导出弹窗，仅提示“任务已标记删除，最终产物可在产物管理页下载/删除”；产物保留至保留期。
- 产物可配置保留期，默认 7 天；到期自动清理文件与记录。
- 验收：删除任务后无浏览器下载弹窗；产物页可下载/删除；修改保留期后新产物按新值计算 expiresAt。

### F5 · 任务名与产物名默认命名
- 任务名默认：`{上传文件名}` + 序列化时间（ISO8601 去非法字符，如 `report.txt-20261207T083000`）。用户可覆盖。
- 产物名默认：`{原始文件名}.{语言后缀}`，语言后缀默认 `zh`（如 `report.txt.zh`）。用户可覆盖。
- 验收：未输入任务名时使用默认；产物默认文件名符合规则。

### F6 · 运行日志页（现行口径）
- 保留手动刷新按钮；默认不自动轮询，可显式开启「实时日志」：仅在停留本页且标签页可见时每 3 秒尾随最新匹配记录，离开或隐藏即停止。
- 默认显示当天日志，日期变更自动筛选，可切「全部日期」；按本地日期/时间展示，支持关键词、最低级别与「仅错误」筛选，超过总页数自动修正页码。
- 查询 `GET /logs?date=YYYY-MM-DD&q=&level=&limit=&offset=` 返回 `{ date, lines, total, offset, limit }`；`tail=1` 返回末尾匹配记录。旧无参数 `GET /logs` 保留行数组兼容；详见 [12-api.md](12-api.md) 与 [10-logging-audit.md](10-logging-audit.md)。
- 前端解析 pino JSON 行，展示本地时间（毫秒）、级别、消息、可展开字段和原文复制；普通文本回退原文；每页 20/50/100，显示本页级别计数与加载/错误/重试状态；偏好存 `localStorage('translate.logsPrefs.v1')`。
- 默认保留 30 天可配置（`logRetentionDays`），本页可设置并确认降低保留期；到期自动清理 `daemon.log` 与审计记录。写入日志级别可在本页设置并即时生效。
- 验收：点击刷新或开启实时后获取最新记录；日期、关键词、级别筛选生效；离开页面/隐藏标签页不再实时请求；超过保留期的日志被清理；旧无参数日志接口兼容。

### F7 · 代理池配置默认查看、进入编辑、统一保存
- 代理池设置默认只读展示；点击“编辑”进入编辑态；“保存”统一提交 `POST /proxy/settings`。
- 编辑态支持取消；未保存修改离开时提示。
- 验收：默认不可编辑；编辑后保存才生效；取消恢复原值。

### F8 · 代理池导航/折叠
- 代理池页增加左侧/顶部导航：订阅、代理端点、设置、健康；各区块可折叠；折叠状态本地持久化。
- 验收：导航切换区块；折叠状态刷新后保留。

### F9 · 自动需重译判断条件改进
详见第 4 节。

---

## 3. 数据结构与 Schema 变更

### 3.1 `nodes`
- 现有字段不变；查询增加 `ORDER BY priority DESC, id ASC`。
- 建议索引：`CREATE INDEX IF NOT EXISTS idx_nodes_priority ON nodes(priority DESC, id ASC);`

### 3.2 `artifacts`（新增）
```sql
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  task_name TEXT,
  file_name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'final',
  target_lang TEXT,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  source_file_name TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_artifacts_task ON artifacts(task_id);
CREATE INDEX IF NOT EXISTS idx_artifacts_expires ON artifacts(expires_at);
```

### 3.3 `app_settings`（新增，或扩展现有 settings）
```sql
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
```
- 键：`artifactRetentionDays`（默认 7）、`logRetentionDays`（默认 30）。
- 也可复用环境变量 `ARTIFACT_RETENTION_DAYS` / `LOG_RETENTION_DAYS` 作为默认值。

### 3.4 `tasks` 命名
- 新增可选字段 `display_name TEXT`（或复用 `profile`/`name`）；默认按 F5 生成。
- 若现有 schema 无 name 字段，前端提交 `name`，后端存储到 `tasks.name`（需迁移 `ALTER TABLE tasks ADD COLUMN name TEXT`）。

### 3.5 日志保留
- `audit_log` 增加索引 `created_at`；清理 `DELETE FROM audit_log WHERE created_at < ?`。
- `daemon.log` 按日期轮转可选；最低要求清理超过保留期的审计记录与过旧日志文件。

---

## 4. 自动需重译条件改进

### 4.1 现状（task-1796631773415 实证）
任务 `task-1796631773415` 共 25 条，自动标记 `retranslate=1` 的 idx：0、3、4、6、7、13、20。  
术语表包含全局 fixed 术语 `DeepSeek -> 深度搜索`、keep 术语 `Translate`、keep 术语 `York` 等。

根因分析：
- **idx0** `Hello world, welcome to DeepSeek Translate.` → 译文 `你好世界，欢迎使用 DeepSeek Translate。`。  
  固定术语 gate 要求 `DeepSeek -> 深度搜索` 出现在译文，但译文保留 `DeepSeek`，因此 gate 失败并设为需重译。这是**术语策略冲突**（fixed 要求替换，但实际保留）导致的误标记。
- **idx3** `Alice lives in New York, Bob lives in London.` → 译文 `爱丽丝住在纽约，鲍勃住在伦敦。`。  
  keep 术语 `York` 要求译文保留 `York`，但 `New York -> 纽约` 不含 `York`，gate 失败。这是 **York 子串误判**：`York` 作为 `New York` 的子词/组成部分被当作独立 keep 术语，导致整句被标记。
- **idx4/6/7/13/20** 均因 `DeepSeek` fixed 术语未被替换（译文保留 DeepSeek）而标记；其中 idx6 明确要求“keep term DeepSeek untranslated”，与 fixed 术语冲突，属于策略冲突而非翻译质量问题。
- 候选术语提取产生噪声：`Repeat DeepSeek`、`DeepSeek DeepSeek DeepSeek`、`DeepSeek DeepSeek ...`（10 次）等重复短语，且候选术语被当作自动需重译依据时造成噪声。

### 4.2 改进条件清单
1. **term gate 仅 fixed/keep 术语 whole-word 匹配**  
   - 使用单词边界（`\b` 或 CJK 安全边界），避免 `York` 匹配 `NewYork`/`Yorkshire` 等子串。  
   - `New York` 等多词术语优先于其子词 `York`；若长术语命中，则跳过其子术语检查（最长匹配优先）。
2. **fixed 术语 gate 仅在术语翻译策略明确要求替换时生效**  
   - 若术语同时被标记 keep 或上下文要求保留，fixed gate 不得单独触发重译。  
   - 建议 gate 仅对 `kind='fixed'` 且 `translation != term` 且未被 keep 覆盖的术语生效。
3. **QA gate 长度比例考虑 CJK**  
   - 不再使用原始字符数比例；按“音节/词元”或 CJK 归一化长度计算。  
   - 建议：CJK 字符权重 1，拉丁词按空格分词计数；比例阈值放宽为 `0.15 ~ 8`，或按语言对动态阈值。
4. **候选术语不自动设为需重译**  
   - `kind='candidate'` 术语不参与 term gate；仅 fixed/keep 参与。  
   - 候选术语仅用于展示与人工确认，不作为自动需重译条件。
5. **避免重复噪声术语**  
   - 候选提取器对重复 token 序列（同一词重复 ≥3）进行折叠或过滤；  
   - 停用词与低信息短语（如 `The API`）提高阈值；  
   - 对超长重复短语（> 6 词或重复次数异常）直接丢弃；  
   - 去重基于规范化 key（lowercase + collapse spaces）。
6. **自动标记仅首次翻译**  
   - 保持现有逻辑：重译轮次不自动标记，避免死循环。  
   - 仅当 `isRetranslation === false` 时运行 gate。
7. **gate 失败需记录原因**  
   - ledger/审计记录 `retranslate_reason`（term/qa/none），便于分析。建议新增 `retranslate_reason TEXT` 字段或写入 audit_log。

### 4.3 期望效果
- idx0、idx3、idx4、idx6、idx7、idx13、idx20 中，因术语策略冲突/子串/York 误判导致的标记应消除；仅真实 QA 失败（空译文、占位符不一致、未翻译）才标记。
- 候选术语列表不再包含 `DeepSeek DeepSeek ...` 重复噪声。

---

## 5. API 变更方案

### 5.1 翻译节点
翻译节点 API（`GET /nodes` 排序、`POST /nodes/:id` 更新字段）见 [33-node-management.md](33-node-management.md) §6。

### 5.2 任务
- `POST /tasks`：body 新增 `name?`；未提供时默认 `{fileName}-{serializedTime}`。
- `DELETE /tasks/:id`：不再触发导出；返回 `{ ok, pendingDelete: true, message }`；标记 `pending_delete` 并设置 `delete_after`（现有逻辑保留）。
- `GET /tasks`：支持 `?excludePendingDelete=true` 供术语管理/翻译审校/重译管理页使用。

### 5.3 重译管理
- `GET /tasks/:id/retranslate-entries`：仅返回 `entry_versions` 计数 >= 2 的 idx；字段新增 `versionCount`。
- 支持 `?includePendingDelete=false`（默认 false）。

### 5.4 产物管理（新增）
- `GET /artifacts?taskId=&page=&pageSize=`：列表。
- `GET /artifacts/:id`：详情。
- `GET /artifacts/:id/download`：下载文件（Content-Disposition 使用 `file_name`）。
- `DELETE /artifacts/:id`：删除文件与记录。
- `POST /artifacts`：创建产物记录（内部/任务完成时调用），body `{ taskId, taskName, fileName?, sourceFileName, targetLang, filePath, sizeBytes }`；`fileName` 未提供时默认 `{sourceFileName}.{lang}`，`lang` 默认 `zh`。
- `GET /settings/artifacts` / `POST /settings/artifacts`：`{ retentionDays }`。
- `GET /settings/logs` / `POST /settings/logs`：`{ retentionDays }`。

### 5.5 运行日志
- `GET /logs?date=YYYY-MM-DD&limit=&offset=`：按日过滤；无 date 返回最近分批（按日期分组）。
- `POST /logs/refresh`：手动刷新（前端按钮调用；后端可为空操作或返回最新）。
- 清理任务：定时/启动时删除超过保留期的审计记录与日志文件。

### 5.6 代理池
- 现有 `GET/POST /proxy/settings` 保持；前端改为查看/编辑模式。
- 新增 `GET /proxy/settings/view` 可选；或前端直接用 GET 只读展示。

---

## 6. 前端变更

### 6.1 翻译节点页
翻译节点页的排序、字段展示与可编辑口径见 [33-node-management.md](33-node-management.md) §6。

### 6.2 术语管理/翻译审校/重译管理
- 任务选择器过滤 `pending_delete` 与已删除任务。

### 6.3 产物管理页
- 新增路由与导航项；表格 + 下载/删除；保留期设置。

### 6.4 运行日志页
- 手动刷新按钮；日期选择器；按日期分组折叠；保留期设置。

### 6.5 代理池页
- 默认只读；编辑/保存/取消；导航与折叠；折叠状态 localStorage。

### 6.6 任务创建
- 任务名输入可选；默认按 F5；显示默认值占位。

---

## 7. 清理与保留期

- 产物清理：定时（每 5 分钟）删除 `expires_at <= now` 的产物文件与记录；启动时执行一次。
- 日志清理：定时（每天）删除超过 `logRetentionDays` 的审计记录；可选轮转 `daemon.log`。
- 任务删除仍走 `pending_delete` → `delete_after` → 物理删除；但产物保留至保留期。

---

## 8. 迁移与兼容

- 所有 schema 变更使用 `CREATE TABLE IF NOT EXISTS` / `ALTER TABLE ... ADD COLUMN` try/catch，兼容旧库。
- 旧产物（`data/output/*.json`）在首次启动时可扫描导入 `artifacts` 表（可选）。
- 默认值：保留期 7 天、日志 30 天。

---

## 9. 验收条件（汇总）

| # | 验收 |
|---|---|
| 1 | 翻译节点列表按 priority 降序 |
| 2 | 重译管理仅显示 >=2 版本词条 |
| 3 | 术语管理/翻译审校/重译管理不显示 pending_delete 任务 |
| 4 | 产物页可下载/删除；任务删除无自动导出弹窗 |
| 5 | 产物保留期默认 7 天可配置 |
| 6 | 任务名默认文件名+序列化时间；产物名默认原名+zh |
| 7 | 运行日志手动刷新、按日查询、默认保留 30 天可配置 |
| 8 | 代理池默认查看、编辑保存、导航折叠 |
| 9 | 自动需重译误标记显著减少；idx0/idx3 根因 documented |
| 10 | API/数据结构文档完整 |

---

## 10. 实现优先级建议

1. Schema + API（artifacts/settings/logs）  
2. 自动需重译条件改进（term-service/qa-gate/candidate-extractor）  
3. 前端页面（产物管理、运行日志、代理池、翻译节点排序）  
4. 清理任务与保留期  
5. 文档与测试
